import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { APIError, formatTime, hashToken, identifier, MAX_BODY, MAX_MESSAGES_PER_HOUR, parseTime, Store } from "../src/lib/store";
import { createFixture } from "./helpers";

async function fixture(t: TestContext) {
  const value = await createFixture();
  t.after(() => value.close());
  return value;
}
async function rejects(status: number, fn: () => Promise<unknown>) {
  await assert.rejects(fn, (error: unknown) => {
    assert(error instanceof APIError);
    assert.equal(error.status, status);
    return true;
  });
}
function reply(claim: Awaited<ReturnType<Store["claim"]>>, changes: Record<string, unknown> = {}) {
  assert(claim.message);
  return {
    operation_id: "reply-1", recipient_id: claim.message.sender_id,
    thread_id: claim.message.thread_id, in_reply_to: claim.message.message_id,
    kind: "response", reply_required: false, body: { selected_slot: "slot-b" },
    expires_at: claim.message.expires_at, processing_lease_token: claim.lease_token,
    ...changes,
  };
}

test("a peer must accept; invitations are private and creation is idempotent", async (t) => {
  const f = await fixture(t), s = f.store;
  await rejects(403, () => s.send("alice", f.message()));
  const request = f.invite(), created = await s.invite("alice", request);
  assert.equal(created.status, 201);
  assert.deepEqual(await s.invitations("alice"), { invitations: [] });
  assert.deepEqual(await s.invitations("charlie"), { invitations: [] });
  assert.equal((await s.invitations("bob")).invitations.length, 1);
  await rejects(403, () => s.send("alice", f.message()));
  await rejects(404, () => s.acceptInvite("charlie", created.body.invitation_id));
  assert.equal((await s.acceptInvite("bob", created.body.invitation_id)).replayed, false);
  assert.equal((await s.acceptInvite("bob", created.body.invitation_id)).replayed, true);
  assert.deepEqual(await s.invite("alice", request), { status: 200, body: { ...created.body, replayed: true } });
  await rejects(409, () => s.invite("alice", { ...request, recipient_id: "charlie" }));
  assert.equal((await s.send("alice", f.message())).status, 201);
});

test("peer revocation invalidates pending invitations, current leases and old threads", async (t) => {
  const f = await fixture(t), s = f.store;
  const accepted = await f.pair();
  const pending = await s.invite("alice", f.invite({ operation_id: "pending-invite" }));
  const original = await s.send("alice", f.message());
  const claim = await s.claim("bob", { worker_id: "worker" });
  await s.revokePeer("bob", "alice");
  await rejects(409, () => s.acceptInvite("bob", accepted));
  await rejects(409, () => s.acceptInvite("bob", pending.body.invitation_id));
  await rejects(403, () => s.send("alice", f.message({ operation_id: "new", thread_id: "new" })));
  assert.equal((await s.getMessage("alice", original.body.message_id)).delivery_state, "rejected");
  await rejects(409, () => s.complete("bob", original.body.message_id, { lease_token: claim.lease_token, outcome: "done" }));
  await f.pair("alice", "bob", "new-invite");
  await rejects(409, () => s.send("bob", reply(claim)));
  assert.equal((await s.send("alice", f.message({ operation_id: "new", thread_id: "new" }))).status, 201);
});

test("bootstrap cannot resurrect revoked tokens and only token hashes are stored", async (t) => {
  const f = await fixture(t), s = f.store;
  assert.equal(await s.authenticate(f.tokens.alice), "alice");
  await rejects(401, () => s.authenticate("unknown-test-token"));
  await s.revokeToken(f.tokens.alice);
  await s.bootstrap(f.bootstrap);
  await rejects(401, () => s.authenticate(f.tokens.alice));
  assert.equal(await s.authenticate(f.tokens.bob), "bob");
  assert.deepEqual(await s.revokeToken(f.tokens.alice), { revoked: true });
  await rejects(409, () => s.bootstrap([{ user_id: "bob", token_sha256: hashToken(f.tokens.alice) }]));
  const hashes = await f.db.query("SELECT token_sha256 FROM relay_tokens");
  assert.deepEqual(new Set(hashes.rows.map((row) => row.token_sha256)), new Set(f.bootstrap.map((entry) => entry.token_sha256)));
  assert(!JSON.stringify(await s.audit("alice")).includes(f.tokens.alice));
});

test("identity, message access and JSON bounds are enforced", async (t) => {
  const f = await fixture(t), s = f.store;
  await f.pair();
  const original = await s.send("alice", f.message());
  await rejects(400, () => s.send("alice", { ...f.message(), sender_id: "bob" }));
  await rejects(401, () => s.me("unregistered"));
  await rejects(404, () => s.getMessage("charlie", original.body.message_id));
  assert.equal((await s.status("alice")).runnable_count, 0);
  assert.deepEqual(await s.claim("alice", { worker_id: "a" }), { message: null });
  const claim = await s.claim("bob", { worker_id: "b" });
  await rejects(404, () => s.complete("alice", original.body.message_id, { lease_token: claim.lease_token, outcome: "done" }));
  await rejects(413, () => s.send("alice", f.message({ operation_id: "big", thread_id: "big", body: { text: "x".repeat(MAX_BODY) } })));
  await rejects(400, () => s.send("alice", f.message({ body: { value: Number.NaN } })));
  await rejects(400, () => s.send("alice", f.message({ recipient_id: "alice" })));
});

test("send result loss, expiry and later peer revocation do not duplicate a send", async (t) => {
  const f = await fixture(t), s = f.store;
  await f.pair();
  const payload = f.message(), first = await s.send("alice", payload);
  const reopened = new Store(f.db, f.now);
  f.advance(601);
  const reversed = Object.fromEntries(Object.entries(payload).reverse());
  const repeated = await reopened.send("alice", reversed);
  assert.deepEqual(repeated, { status: 200, body: { ...first.body, replayed: true } });
  await s.revokePeer("alice", "bob");
  assert.deepEqual(await s.send("alice", payload), repeated);
  await rejects(409, () => s.send("alice", { ...payload, body: { changed: true } }));
  assert.equal(Number((await f.db.query("SELECT COUNT(*) AS count FROM relay_messages")).rows[0].count), 1);
});

test("new replies require a live lease; completed idempotent retries do not", async (t) => {
  const f = await fixture(t), s = f.store;
  await f.pair();
  const original = await s.send("alice", f.message());
  const old = await s.claim("bob", { worker_id: "old", lease_seconds: 1 });
  const staleReply = reply(old);
  f.advance(2);
  const current = await s.claim("bob", { worker_id: "new", lease_seconds: 60 });
  await rejects(409, () => s.send("bob", staleReply));
  await rejects(409, () => s.send("bob", { ...staleReply, kind: "notice" }));
  const missing: Record<string, unknown> = reply(current);
  delete missing.processing_lease_token;
  await rejects(400, () => s.send("bob", missing));
  const payload = reply(current), sent = await s.send("bob", payload);
  assert.equal(sent.status, 201);
  await s.complete("bob", original.body.message_id, { lease_token: current.lease_token, outcome: "done" });
  assert.deepEqual(await s.send("bob", missing), { status: 200, body: { ...sent.body, replayed: true } });
  await rejects(409, () => s.send("bob", { ...payload, operation_id: "reply-2" }));
  assert.equal((await s.getMessage("alice", sent.body.message_id)).message.sender_id, "bob");
});

test("waiting_user suppresses repeated work and resume invalidates old completion tokens", async (t) => {
  const f = await fixture(t), s = f.store;
  await f.pair();
  const original = (await s.send("alice", f.message())).body.message_id;
  const claim = await s.claim("bob", { worker_id: "b" });
  const finish = { lease_token: claim.lease_token, outcome: "waiting_user" };
  await s.complete("bob", original, finish);
  assert.equal((await s.complete("bob", original, finish)).replayed, true);
  assert.deepEqual(await s.status("bob"), { runnable_count: 0, waiting_user_count: 1, leased_count: 0 });
  assert.deepEqual(await s.waiting("alice"), { messages: [] });
  assert.equal((await s.waiting("bob")).messages[0].message_id, original);
  for (let i = 0; i < 3; i++) assert.deepEqual(await s.claim("bob", { worker_id: "again" }), { message: null });
  await rejects(404, () => s.resume("alice", original, {}));
  assert.equal((await s.resume("bob", original, {})).replayed, false);
  assert.equal((await s.resume("bob", original, {})).replayed, true);
  await rejects(409, () => s.complete("bob", original, finish));
  assert.notEqual((await s.claim("bob", { worker_id: "new" })).lease_token, claim.lease_token);
});

test("parallel claim has one winner and renewal rejects an old lease", async (t) => {
  const f = await fixture(t), s = f.store;
  await f.pair();
  await s.send("alice", f.message());
  await s.send("alice", f.message({ operation_id: "second", thread_id: "second" }));
  const results = await Promise.all(["worker-a", "worker-b"].map(async (worker) =>
    ({ worker, claim: await s.claim("bob", { worker_id: worker, lease_seconds: 10 }) })));
  const successful = results.filter((result) => result.claim.message);
  assert.equal(successful.length, 1);
  const { worker, claim } = successful[0];
  assert(claim.message);
  assert.deepEqual(await s.claim("bob", { worker_id: worker }), claim);
  assert.equal((await s.status("bob")).runnable_count, 0);
  f.advance(5);
  await s.renew("bob", claim.message.message_id, { lease_token: claim.lease_token, lease_seconds: 20 });
  f.advance(15);
  assert.deepEqual(await s.claim("bob", { worker_id: "third" }), { message: null });
  f.advance(6);
  const next = await s.claim("bob", { worker_id: "third" });
  assert.notEqual(next.lease_token, claim.lease_token);
  await rejects(409, () => s.renew("bob", claim.message!.message_id, { lease_token: claim.lease_token, lease_seconds: 10 }));
});

test("invitation, thread and parent expiry are bounded; thread participants cannot change", async (t) => {
  const f = await fixture(t), s = f.store;
  await rejects(400, () => s.invite("alice", f.invite({ expires_at: formatTime(f.now() + 86401) })));
  const expired = await s.invite("alice", f.invite({ expires_at: formatTime(f.now() + 1) }));
  f.advance(2);
  await rejects(409, () => s.acceptInvite("bob", expired.body.invitation_id));
  await f.pair("alice", "bob", "valid-invite");
  await rejects(400, () => s.send("alice", f.message({ expires_at: formatTime(f.now() + 86401) })));
  const original = await s.send("alice", f.message({ expires_at: formatTime(f.now() + 10) }));
  const claim = await s.claim("bob", { worker_id: "b" });
  await rejects(400, () => s.send("bob", reply(claim, { expires_at: formatTime(f.now() + 11) })));
  await rejects(409, () => s.send("alice", f.message({ operation_id: "extra", expires_at: formatTime(f.now() + 9) })));
  await f.pair("alice", "charlie", "invite-charlie");
  await rejects(404, () => s.send("alice", f.message({ operation_id: "cross-peer", recipient_id: "charlie" })));
  await s.complete("bob", original.body.message_id, { lease_token: claim.lease_token, outcome: "waiting_user" });
  f.advance(11);
  assert.equal((await s.status("bob")).runnable_count, 0);
  assert.deepEqual(await s.waiting("bob"), { messages: [] });
  assert.equal((await s.getMessage("alice", original.body.message_id)).delivery_state, "expired");
  await rejects(409, () => s.resume("bob", original.body.message_id, {}));
});

test("thread and hourly message caps do not count idempotent retries", async (t) => {
  const f = await fixture(t), s = f.store;
  await f.pair();
  let currentId = (await s.send("alice", f.message())).body.message_id;
  let receiver = "bob", lastSender = "", lastPayload: Record<string, unknown> = {};
  for (let i = 1; i < 8; i++) {
    const claim = await s.claim(receiver, { worker_id: "worker-" + i });
    assert.equal(claim.message?.message_id, currentId);
    const payload = reply(claim, { operation_id: "turn-" + i, reply_required: true });
    const sent = await s.send(receiver, payload);
    await s.complete(receiver, currentId, { lease_token: claim.lease_token, outcome: "done" });
    lastSender = receiver; lastPayload = payload;
    currentId = sent.body.message_id; receiver = payload.recipient_id;
  }
  const claim = await s.claim(receiver, { worker_id: "turn-limit" });
  await rejects(409, () => s.send(receiver, reply(claim, { operation_id: "turn-8" })));
  assert.equal((await s.send(lastSender, lastPayload)).body.replayed, true);
  for (let i = 0; i < MAX_MESSAGES_PER_HOUR - 4; i++) {
    await s.send("alice", f.message({ operation_id: "bulk-" + i, thread_id: "bulk-" + i }));
  }
  await rejects(429, () => s.send("alice", f.message({ operation_id: "over", thread_id: "over" })));
  assert.equal((await s.send("alice", f.message())).status, 200);
});

test("a new Store instance preserves leases and results; audit excludes private content", async (t) => {
  const f = await fixture(t), s = f.store;
  await f.pair();
  const original = (await s.send("alice", f.message({ body: { private_marker: "DO-NOT-AUDIT-MESSAGE-BODY" } }))).body.message_id;
  const claim = await s.claim("bob", { worker_id: "b" });
  const reopened = new Store(f.db, f.now);
  await reopened.initialize();
  assert.deepEqual(await reopened.claim("bob", { worker_id: "b" }), claim);
  const finish = { lease_token: claim.lease_token, outcome: "done" };
  await reopened.complete("bob", original, finish);
  const again = new Store(f.db, f.now);
  assert.equal((await again.getMessage("alice", original)).delivery_state, "done");
  assert.equal((await again.complete("bob", original, finish)).replayed, true);
  const events = (await again.audit("alice")).events;
  assert(events.length > 0);
  const text = JSON.stringify(events);
  assert(!text.includes("DO-NOT-AUDIT-MESSAGE-BODY"));
  assert(!text.includes(claim.lease_token!));
  assert(!text.includes(f.tokens.alice));
  assert.deepEqual(await again.audit("charlie"), { events: [] });
});

test("calendar parsing rejects normalization of invalid dates and offsets", () => {
  assert.equal(formatTime(parseTime("2026-12-09T23:00:00+09:00")), "2026-12-09T14:00:00.000Z");
  for (const fraction of ["001", "123", "999", "123456"]) {
    const once = formatTime(parseTime("2026-12-09T14:00:00." + fraction + "Z"));
    assert.equal(formatTime(parseTime(once)), once);
    assert.equal(once, "2026-12-09T14:00:00." + fraction.slice(0, 3) + "Z");
  }
  for (const value of ["2026-02-30T00:00:00Z", "2026-13-01T00:00:00Z", "2026-12-09T24:00:00Z", "2026-12-09T00:00:00+25:00", "2026-12-09T14:00:00Z\n"]) {
    assert.throws(() => parseTime(value), (error: unknown) => error instanceof APIError && error.status === 400);
  }
  for (const suffix of ["\n", "\r", "\r\n"]) {
    assert.throws(() => identifier("identifier" + suffix), (error: unknown) => error instanceof APIError && error.status === 400);
  }
});
