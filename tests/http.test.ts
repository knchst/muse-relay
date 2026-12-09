import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { handleRequest, MAX_BODY_BYTES } from "../src/lib/http";
import { openApiDocument } from "../src/lib/openapi";
import { createFixture } from "./helpers";

type User = "alice" | "bob" | "charlie";

async function fixture(t: TestContext) {
  const f = await createFixture();
  t.after(async () => f.close());
  async function call(method: "GET" | "POST", path: string, user: User = "alice", data?: unknown) {
    const headers = { Authorization: `Bearer ${f.tokens[user]}`, ...(method === "POST" ? { "Content-Type": "application/json" } : {}) };
    const request = new Request(`https://relay.example.test${path}`, { method, headers, ...(method === "POST" ? { body: JSON.stringify(data ?? {}) } : {}) });
    return handleRequest(request, () => f.store);
  }
  async function pair() {
    const created = await call("POST", "/v1/pairing/invitations", "alice", f.invite());
    assert.equal(created.status, 201);
    const id = (await created.json()).invitation_id;
    const accepted = await call("POST", `/v1/pairing/invitations/${id}/accept`, "bob", {});
    assert.equal(accepted.status, 200);
    return id as string;
  }
  async function send() {
    const response = await call("POST", "/v1/messages", "alice", f.message());
    assert.equal(response.status, 201, await response.clone().text());
    return (await response.json()).message_id as string;
  }
  async function claim(worker = "worker-b", seconds = 120) {
    const response = await call("POST", "/v1/inbox/claim", "bob", { worker_id: worker, lease_seconds: seconds });
    assert.equal(response.status, 200);
    return response.json();
  }
  function reply(messageId: string, lease: string, expiresAt: string) {
    return f.message({ operation_id: "reply-1", recipient_id: "alice", in_reply_to: messageId, kind: "response",
      reply_required: false, body: { selected_slot: "slot-b" }, processing_lease_token: lease, expires_at: expiresAt });
  }
  return { ...f, call, pair, send, claim, reply };
}

test("HTTP authenticates one Bearer header and never exposes another inbox", async t => {
  const f = await fixture(t);
  assert.equal((await handleRequest(new Request("https://relay.example.test/v1/me"), () => f.store)).status, 401);
  const duplicates = new Headers();
  duplicates.append("Authorization", `Bearer ${f.tokens.alice}`);
  duplicates.append("Authorization", `Bearer ${f.tokens.bob}`);
  assert.equal((await handleRequest(new Request("https://relay.example.test/v1/me", { headers: duplicates }), () => f.store)).status, 401);
  const me = await f.call("GET", "/v1/me");
  assert.equal(me.status, 200);
  assert.deepEqual(await me.json(), { user_id: "alice" });
  assert.equal(me.headers.get("cache-control"), "no-store");
  await f.pair();
  const id = await f.send();
  assert.equal((await f.call("GET", `/v1/messages/${id}`, "charlie")).status, 404);
  assert.equal((await f.call("GET", "/v1/inbox/status", "charlie")).status, 200);
});

test("HTTP rejects extra fields and coercion without echoing input", async t => {
  const f = await fixture(t);
  const marker = "SYNTHETIC-PRIVATE-VALUE";
  const response = await f.call("POST", "/v1/messages", "alice", f.message({ sender_id: marker }));
  assert.equal(response.status, 422);
  assert.ok(!(await response.text()).includes(marker));
  assert.equal((await f.call("POST", "/v1/inbox/claim", "bob", { worker_id: "worker", lease_seconds: "300" })).status, 422);
  assert.equal((await f.call("POST", "/v1/messages", "alice", f.message({ reply_required: "true" }))).status, 422);
  assert.equal((await f.call("POST", "/v1/messages", "alice", f.message({ expires_at: "2026-02-31T19:00:00Z" }))).status, 422);
});

test("HTTP enforces actual streamed bytes without Content-Length", async () => {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(new Uint8Array(MAX_BODY_BYTES)); controller.enqueue(new Uint8Array(1)); controller.close(); },
  });
  const request = new Request("https://relay.example.test/v1/messages", {
    method: "POST", headers: { Authorization: `Bearer ${"a".repeat(40)}`, "Content-Type": "application/json" },
    body: stream, duplex: "half",
  } as RequestInit & { duplex: "half" });
  let initialized = false;
  const response = await handleRequest(request, () => { initialized = true; throw new Error("not reached"); });
  assert.equal(response.status, 413);
  assert.equal(initialized, false);
});

test("HTTP accepts timestamps without fractional seconds and rejects trailing line breaks", async t => {
  const f = await fixture(t);
  const expires = f.invite().expires_at.replace(".000Z", "Z");
  const created = await f.call("POST", "/v1/pairing/invitations", "alice", f.invite({ expires_at: expires }));
  assert.equal(created.status, 201, await created.clone().text());
  for (const changes of [
    { operation_id: "operation\n" },
    { recipient_id: "bob\r" },
    { expires_at: expires + "\n" },
  ]) {
    const rejected = await f.call("POST", "/v1/pairing/invitations", "alice", f.invite(changes));
    assert.equal(rejected.status, 422);
  }
});

test("HTTP rejects malformed JSON, invalid UTF-8, non-finite numbers and non-JSON content", async () => {
  for (const body of ["{", '{"body":{"x":1e999}}', new Uint8Array([0xff])]) {
    const request = new Request("https://relay.example.test/v1/messages", { method: "POST", headers: { Authorization: `Bearer ${"a".repeat(40)}`, "Content-Type": "application/json" }, body });
    const response = await handleRequest(request, () => { throw new Error("not reached"); });
    assert.equal(response.status, 400);
  }
  const request = new Request("https://relay.example.test/v1/messages", { method: "POST", headers: { Authorization: `Bearer ${"a".repeat(40)}`, "Content-Type": "text/plain" }, body: "{}" });
  assert.equal((await handleRequest(request, () => { throw new Error("not reached"); })).status, 415);
});

test("HTTP pairing requires recipient acceptance and revocation stops new sends", async t => {
  const f = await fixture(t);
  assert.equal((await f.call("POST", "/v1/messages", "alice", f.message())).status, 403);
  const created = await f.call("POST", "/v1/pairing/invitations", "alice", f.invite());
  const id = (await created.json()).invitation_id;
  assert.equal((await f.call("POST", `/v1/pairing/invitations/${id}/accept`, "alice", {})).status, 404);
  const invitations = await (await f.call("GET", "/v1/pairing/invitations", "bob")).json();
  assert.ok(invitations.invitations.some((entry: { invitation_id: string }) => entry.invitation_id === id));
  assert.equal((await f.call("POST", `/v1/pairing/invitations/${id}/accept`, "bob", {})).status, 200);
  await f.send();
  assert.equal((await f.call("POST", "/v1/relationships/bob/revoke", "alice", {})).status, 200);
  assert.equal((await f.call("POST", "/v1/messages", "alice", f.message({ operation_id: "after-revoke", thread_id: "new-thread" }))).status, 403);
});

test("HTTP request reply completion and idempotent retry use the same message", async t => {
  const f = await fixture(t);
  await f.pair();
  const original = await f.send();
  const claimed = await f.claim();
  const reply = f.reply(original, claimed.lease_token, claimed.message.expires_at);
  const sent = await f.call("POST", "/v1/messages", "bob", reply);
  assert.equal(sent.status, 201, await sent.clone().text());
  const replyId = (await sent.json()).message_id;
  assert.equal((await f.call("POST", `/v1/inbox/${original}/complete`, "bob", { lease_token: claimed.lease_token, outcome: "done" })).status, 200);
  const retried = await f.call("POST", "/v1/messages", "bob", reply);
  assert.equal(retried.status, 200);
  assert.deepEqual(await retried.json(), { message_id: replyId, replayed: true });
  assert.equal((await (await f.call("GET", "/v1/inbox/status", "alice")).json()).runnable_count, 1);
  assert.equal((await (await f.call("GET", `/v1/messages/${original}`, "alice")).json()).delivery_state, "done");
  assert.equal((await f.call("POST", "/v1/messages", "bob", { ...reply, body: { changed: true } })).status, 409);
});

test("HTTP fences a stale worker's new reply", async t => {
  const f = await fixture(t);
  await f.pair();
  const original = await f.send();
  const old = await f.claim("old", 2);
  f.advance(3);
  const current = await f.claim("new", 300);
  const reply = f.reply(original, old.lease_token, old.message.expires_at);
  assert.equal((await f.call("POST", "/v1/messages", "bob", reply)).status, 409);
  const withoutLease: Record<string, unknown> = { ...reply };
  delete withoutLease.processing_lease_token;
  assert.equal((await f.call("POST", "/v1/messages", "bob", withoutLease)).status, 400);
  assert.equal((await f.call("POST", "/v1/messages", "bob", { ...reply, processing_lease_token: current.lease_token })).status, 201);
});

test("HTTP parks waiting items and resumes only for the recipient", async t => {
  const f = await fixture(t);
  await f.pair();
  const original = await f.send();
  const claimed = await f.claim();
  const completion = { lease_token: claimed.lease_token, outcome: "waiting_user" };
  assert.equal((await f.call("POST", `/v1/inbox/${original}/complete`, "bob", completion)).status, 200);
  assert.equal((await (await f.call("GET", "/v1/inbox/status", "bob")).json()).runnable_count, 0);
  assert.equal((await f.claim("next")).message, null);
  const waiting = await (await f.call("GET", "/v1/inbox/waiting", "bob")).json();
  assert.equal(waiting.messages[0].message_id, original);
  assert.equal((await f.call("POST", `/v1/inbox/${original}/resume`, "alice", {})).status, 404);
  assert.equal((await f.call("POST", `/v1/inbox/${original}/resume`, "bob", {})).status, 200);
  assert.ok((await f.claim("resumed")).message);
  assert.equal((await f.call("POST", `/v1/inbox/${original}/complete`, "bob", completion)).status, 409);
});

test("HTTP token revocation survives bootstrap and audit omits private content", async t => {
  const f = await fixture(t);
  await f.pair();
  const marker = "PRIVATE-BODY-MARKER";
  await f.call("POST", "/v1/messages", "alice", f.message({ body: { private: marker } }));
  const audit = await (await f.call("GET", "/v1/audit", "alice")).text();
  assert.ok(!audit.includes(marker));
  assert.ok(!audit.includes(f.tokens.alice));
  assert.equal((await f.call("POST", "/v1/me/revoke-token", "bob", {})).status, 200);
  await f.store.bootstrap(f.bootstrap);
  assert.equal((await f.call("GET", "/v1/me", "bob")).status, 401);
});

test("HTTP sanitizes deployment and database errors", async () => {
  const request = () => new Request("https://relay.example.test/v1/me", { headers: { Authorization: `Bearer ${"a".repeat(40)}` } });
  const config = await handleRequest(request(), () => { throw Object.assign(new Error("SECRET-DSN"), { code: "configuration_missing" }); });
  assert.equal(config.status, 503);
  assert.equal((await config.json()).error.code, "service_not_configured");
  const db = await handleRequest(request(), () => { throw new Error("postgresql://private:password@db/private"); });
  assert.equal(db.status, 503);
  assert.ok(!(await db.text()).includes("password"));
});

test("OpenAPI exposes input schemas, owner auth, truthful write descriptions and no implicit public URL", () => {
  const spec = openApiDocument() as any;
  assert.equal(spec.openapi, "3.1.0");
  assert.equal(spec.servers, undefined);
  assert.equal(spec.components.securitySchemes.BearerAuth.scheme, "bearer");
  const send = spec.paths["/v1/messages"].post;
  assert.equal(send.operationId, "send_message");
  assert.equal(send["x-relay-action-type"], "write");
  assert.ok(send.description.includes("external send"));
  assert.deepEqual(send.security, [{ BearerAuth: [] }]);
  assert.equal(spec.components.schemas.SendInput.additionalProperties, false);
  assert.ok(spec.components.schemas.SendInput.required.includes("operation_id"));
  for (const route of ["/v1/inbox/claim", "/v1/inbox/{message_id}/complete", "/v1/inbox/{message_id}/resume"]) assert.equal(spec.paths[route].post["x-relay-action-type"], "write");
  const explicit = openApiDocument("https://relay.example.test/") as any;
  assert.deepEqual(explicit.servers, [{ url: "https://relay.example.test" }]);
  for (const url of ["http://relay.example.test", "https://private:secret@relay.example.test", "https://relay.example.test/?token=private"]) assert.throws(() => openApiDocument(url));
});
