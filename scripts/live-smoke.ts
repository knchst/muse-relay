import { createHash, randomBytes, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, readFile, realpath, rename, rmdir, unlink } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

type Actor = "a" | "b";
type Json = Record<string, unknown>;
type Account = { user_id: string; token: string };
type State = {
  version: 1;
  run_id: string;
  prepared_at: string;
  phase: "prepared" | "running" | "cleanup";
  accounts: Record<Actor, Account>;
  ids: ReturnType<typeof idsFor>;
  base_url?: string;
  expires_at?: string;
  outbox: Record<string, Json>;
  cleanup: { relationship_revoked: boolean; a_revoked: boolean; b_revoked: boolean };
};
type Reply = { status: number; body: Json; bearer_challenge: boolean };

class SmokeError extends Error {
  constructor(readonly step: string, readonly reason: string, readonly status?: number) {
    super("Live smoke failed.");
  }
}

function ensure(value: unknown, step: string, reason: string): asserts value {
  if (!value) throw new SmokeError(step, reason);
}

function report(value: Json): void {
  process.stdout.write(JSON.stringify(value) + "\n");
}

function failure(error: unknown): Json {
  // Never serialize arbitrary exceptions: request or filesystem errors can hold secrets.
  return error instanceof SmokeError
    ? { step: error.step, reason: error.reason, ...(error.status === undefined ? {} : { http_status: error.status }) }
    : { step: "local_operation", reason: "operation_failed" };
}

function object(value: unknown, step: string): Json {
  ensure(value !== null && typeof value === "object" && !Array.isArray(value), step, "invalid_json_object");
  return value as Json;
}

function responseId(value: unknown, prefix: "msg_" | "inv_" | "lease_", step: string): string {
  ensure(typeof value === "string" && new RegExp("^" + prefix + "[0-9a-f]{32}$").test(value), step, "invalid_response_identifier");
  return value;
}

function idsFor(runId: string) {
  return {
    thread: "thread_smoke_" + runId,
    invitation: "invite_" + runId,
    request: "request_" + runId,
    reply: "reply_" + runId,
    worker_initial: "worker_initial_" + runId,
    worker_waiting_probe: "worker_waiting_" + runId,
    worker_resumed: "worker_resumed_" + runId,
    worker_receipt: "worker_receipt_" + runId,
  };
}

function inside(root: string, target: string): boolean {
  const part = relative(root, target);
  return part === "" || (part !== ".." && !part.startsWith(".." + sep) && !isAbsolute(part));
}

async function stateLocation(input: string, preparing: boolean): Promise<string> {
  ensure(isAbsolute(input), "state_path", "absolute_external_path_required");
  const target = resolve(input);
  ensure(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(basename(target)), "state_path", "invalid_filename");
  const repository = dirname(dirname(await realpath(process.argv[1]!)));
  // prepare creates precisely one new directory; it never changes an existing directory's mode.
  const parent = preparing
    ? join(await realpath(dirname(dirname(target))), basename(dirname(target)))
    : await realpath(dirname(target));
  ensure(!inside(repository, parent), "state_path", "state_must_be_outside_repository");
  return join(parent, basename(target));
}

async function syncDirectory(directory: string): Promise<void> {
  const handle = await open(directory, constants.O_RDONLY);
  try { await handle.sync(); } finally { await handle.close(); }
}

async function persist(path: string, state: State): Promise<void> {
  const temporary = path + ".tmp-" + randomUUID();
  try {
    const handle = await open(temporary, "wx", 0o600);
    try {
      await handle.writeFile(JSON.stringify(state) + "\n", "utf8");
      await handle.sync();
    } finally { await handle.close(); }
    await rename(temporary, path);
    await syncDirectory(dirname(path));
  } finally {
    await unlink(temporary).catch(() => undefined);
  }
}

async function prepare(input: string): Promise<void> {
  const path = await stateLocation(input, true);
  const directory = dirname(path);
  await mkdir(directory, { mode: 0o700 }); // Exclusive: EEXIST is an error.
  try {
    const runId = randomUUID().replaceAll("-", "");
    const state: State = {
      version: 1, run_id: runId, prepared_at: new Date().toISOString(), phase: "prepared",
      accounts: {
        a: { user_id: "smoke_" + runId + "_a", token: "mrl_smoke_" + randomBytes(32).toString("base64url") },
        b: { user_id: "smoke_" + runId + "_b", token: "mrl_smoke_" + randomBytes(32).toString("base64url") },
      },
      ids: idsFor(runId), outbox: {},
      cleanup: { relationship_revoked: false, a_revoked: false, b_revoked: false },
    };
    const handle = await open(path, "wx", 0o600);
    try {
      await handle.writeFile(JSON.stringify(state) + "\n", "utf8");
      await handle.sync();
    } finally { await handle.close(); }
    await syncDirectory(directory);
    const bootstrap = Object.values(state.accounts).map(({ user_id, token }) => ({
      user_id, token_sha256: createHash("sha256").update(token, "utf8").digest("hex"),
    }));
    report({ event: "prepared", state_path: path, bootstrap });
  } catch (error) {
    // This invocation created the directory. Never recursively remove unrelated files.
    await unlink(path).catch(() => undefined);
    await rmdir(directory).catch(() => undefined);
    throw error;
  }
}

async function readState(path: string): Promise<State> {
  const [directory, file] = await Promise.all([lstat(dirname(path)), lstat(path)]);
  ensure(directory.isDirectory() && (directory.mode & 0o777) === 0o700, "state", "directory_must_be_0700");
  ensure(file.isFile() && (file.mode & 0o777) === 0o600 && file.size <= 128 * 1024, "state", "file_must_be_private_regular_state");
  if (process.getuid) {
    ensure(directory.uid === process.getuid() && file.uid === process.getuid(), "state", "state_owner_mismatch");
  }
  const parsed = object(JSON.parse(await readFile(path, "utf8")), "state");
  ensure(parsed.version === 1 && typeof parsed.run_id === "string" && /^[0-9a-f]{32}$/.test(parsed.run_id), "state", "invalid_version_or_run_id");
  ensure(["prepared", "running", "cleanup"].includes(parsed.phase as string), "state", "invalid_phase");
  const accounts = object(parsed.accounts, "state");
  for (const actor of ["a", "b"] as const) {
    const account = object(accounts[actor], "state");
    ensure(account.user_id === "smoke_" + parsed.run_id + "_" + actor, "state", "non_synthetic_account");
    ensure(typeof account.token === "string" && /^mrl_smoke_[A-Za-z0-9_-]{43}$/.test(account.token), "state", "invalid_smoke_token");
  }
  ensure((accounts.a as Account).token !== (accounts.b as Account).token, "state", "shared_token");
  const expectedIds = idsFor(parsed.run_id);
  const ids = object(parsed.ids, "state");
  ensure(Object.entries(expectedIds).every(([key, value]) => ids[key] === value), "state", "invalid_fixture_identifiers");
  object(parsed.outbox, "state");
  const cleanup = object(parsed.cleanup, "state");
  ensure(["relationship_revoked", "a_revoked", "b_revoked"].every((key) => typeof cleanup[key] === "boolean"), "state", "invalid_cleanup_state");
  return parsed as unknown as State;
}

function httpsOrigin(input: string): string {
  let url: URL;
  try { url = new URL(input); } catch { throw new SmokeError("base_url", "https_origin_required"); }
  ensure(url.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash && url.pathname === "/", "base_url", "https_origin_required");
  return url.origin;
}

function caller(base: string, state: State) {
  return async function api(actor: Actor, step: string, method: "GET" | "POST", path: string,
    payload: Json | undefined, expected: number[]): Promise<Reply> {
    let response: Response;
    try {
      response = await fetch(base + path, {
        method, redirect: "error", signal: AbortSignal.timeout(15_000),
        headers: {
          Authorization: "Bearer " + state.accounts[actor].token,
          Accept: "application/json",
          ...(method === "POST" ? { "Content-Type": "application/json" } : {}),
        },
        ...(method === "POST" ? { body: JSON.stringify(payload ?? {}) } : {}),
      });
    } catch { throw new SmokeError(step, "request_failed_or_timed_out"); }
    if (!expected.includes(response.status)) {
      await response.body?.cancel().catch(() => undefined);
      throw new SmokeError(step, "unexpected_http_status", response.status);
    }
    if (response.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
      await response.body?.cancel().catch(() => undefined);
      throw new SmokeError(step, "json_api_response_required", response.status);
    }
    let body: Json;
    try {
      const raw = await response.text();
      ensure(raw.length <= 64 * 1024, step, "response_too_large");
      body = object(JSON.parse(raw), step);
    } catch (error) {
      if (error instanceof SmokeError) throw error;
      throw new SmokeError(step, "invalid_json_response", response.status);
    }
    return { status: response.status, body, bearer_challenge: response.headers.get("www-authenticate") === "Bearer" };
  };
}

type Api = ReturnType<typeof caller>;

async function smoke(api: Api, path: string, state: State): Promise<void> {
  const a = state.accounts.a.user_id, b = state.accounts.b.user_id;
  for (const actor of ["a", "b"] as const) {
    const reply = await api(actor, "identity_" + actor, "GET", "/v1/me", undefined, [200]);
    ensure(reply.body.user_id === state.accounts[actor].user_id, "identity_" + actor, "wrong_account");
  }
  report({ event: "check", step: "two_synthetic_accounts", ok: true });
  state.expires_at = new Date(Date.now() + 10 * 60 * 1000).toISOString();
  state.outbox.invitation = { operation_id: state.ids.invitation, recipient_id: b, expires_at: state.expires_at };
  await persist(path, state);
  const invitation = await api("a", "invite", "POST", "/v1/pairing/invitations", state.outbox.invitation, [201]);
  const invitationId = responseId(invitation.body.invitation_id, "inv_", "invite");
  const accepted = await api("b", "accept_invite", "POST", "/v1/pairing/invitations/" + invitationId + "/accept", {}, [200]);
  ensure(accepted.body.state === "active", "accept_invite", "relationship_not_active");
  report({ event: "check", step: "pairing", ok: true });

  state.outbox.request = {
    operation_id: state.ids.request, recipient_id: b, thread_id: state.ids.thread,
    in_reply_to: null, kind: "request", reply_required: true,
    body: { synthetic: true, candidate_slots: ["slot-a", "slot-b"] }, expires_at: state.expires_at,
  };
  await persist(path, state);
  const request = await api("a", "send_request", "POST", "/v1/messages", state.outbox.request, [201]);
  const requestId = responseId(request.body.message_id, "msg_", "send_request");
  const first = await api("b", "claim_initial", "POST", "/v1/inbox/claim", { worker_id: state.ids.worker_initial, lease_seconds: 300 }, [200]);
  const incoming = object(first.body.message, "claim_initial");
  ensure(incoming.message_id === requestId && incoming.sender_id === a && incoming.recipient_id === b && incoming.thread_id === state.ids.thread, "claim_initial", "wrong_message");
  const oldLease = responseId(first.body.lease_token, "lease_", "claim_initial");
  const waiting = await api("b", "complete_waiting", "POST", "/v1/inbox/" + requestId + "/complete", { lease_token: oldLease, outcome: "waiting_user" }, [200]);
  ensure(waiting.body.state === "waiting_user", "complete_waiting", "wrong_state");
  const waitingStatus = await api("b", "waiting_status", "GET", "/v1/inbox/status", undefined, [200]);
  ensure(waitingStatus.body.waiting_user_count === 1 && waitingStatus.body.runnable_count === 0 && waitingStatus.body.leased_count === 0, "waiting_status", "waiting_message_is_runnable");
  const empty = await api("b", "claim_while_waiting", "POST", "/v1/inbox/claim", { worker_id: state.ids.worker_waiting_probe, lease_seconds: 300 }, [200]);
  ensure(empty.body.message === null, "claim_while_waiting", "waiting_message_was_claimed");
  report({ event: "check", step: "waiting_user", ok: true, message_id: requestId });

  const resumed = await api("b", "resume", "POST", "/v1/inbox/" + requestId + "/resume", {}, [200]);
  ensure(resumed.body.state === "ready", "resume", "wrong_state");
  const second = await api("b", "claim_resumed", "POST", "/v1/inbox/claim", { worker_id: state.ids.worker_resumed, lease_seconds: 300 }, [200]);
  ensure(object(second.body.message, "claim_resumed").message_id === requestId, "claim_resumed", "wrong_message");
  const freshLease = responseId(second.body.lease_token, "lease_", "claim_resumed");
  ensure(freshLease !== oldLease, "claim_resumed", "lease_was_reused");
  ensure(typeof incoming.expires_at === "string", "claim_initial", "missing_message_expiry");
  state.outbox.reply_stale_probe = {
    operation_id: state.ids.reply, recipient_id: a, thread_id: state.ids.thread,
    in_reply_to: requestId, kind: "response", reply_required: false,
    body: { synthetic: true, selected_slot: "slot-b" }, expires_at: incoming.expires_at,
    processing_lease_token: oldLease,
  };
  await persist(path, state);
  const stale = await api("b", "reject_stale_reply", "POST", "/v1/messages", state.outbox.reply_stale_probe, [409]);
  ensure(object(stale.body.error, "reject_stale_reply").code === "stale_lease", "reject_stale_reply", "wrong_rejection_reason");
  report({ event: "check", step: "resume_and_stale_lease", ok: true });

  state.outbox.reply = { ...state.outbox.reply_stale_probe, processing_lease_token: freshLease };
  await persist(path, state);
  const sent = await api("b", "send_reply", "POST", "/v1/messages", state.outbox.reply, [201]);
  const replyId = responseId(sent.body.message_id, "msg_", "send_reply");
  const completed = await api("b", "complete_request", "POST", "/v1/inbox/" + requestId + "/complete", { lease_token: freshLease, outcome: "done" }, [200]);
  ensure(completed.body.state === "done", "complete_request", "wrong_state");
  // Exact previously persisted payload: no new operation, timestamp or lease is introduced.
  const replay = await api("b", "replay_reply", "POST", "/v1/messages", state.outbox.reply, [200]);
  ensure(replay.body.message_id === replyId && replay.body.replayed === true, "replay_reply", "idempotency_failed");
  const receiverStatus = await api("a", "reply_count", "GET", "/v1/inbox/status", undefined, [200]);
  ensure(receiverStatus.body.runnable_count === 1 && receiverStatus.body.leased_count === 0 && receiverStatus.body.waiting_user_count === 0, "reply_count", "duplicate_or_missing_reply");
  report({ event: "check", step: "reply_and_idempotent_replay", ok: true, message_id: replyId });

  const receipt = await api("a", "claim_reply", "POST", "/v1/inbox/claim", { worker_id: state.ids.worker_receipt, lease_seconds: 300 }, [200]);
  const delivered = object(receipt.body.message, "claim_reply");
  ensure(delivered.message_id === replyId && delivered.sender_id === b && delivered.recipient_id === a && delivered.in_reply_to === requestId && delivered.reply_required === false, "claim_reply", "wrong_reply");
  const deliveredBody = object(delivered.body, "claim_reply");
  ensure(deliveredBody.synthetic === true && deliveredBody.selected_slot === "slot-b", "claim_reply", "wrong_reply_body");
  const receiptLease = responseId(receipt.body.lease_token, "lease_", "claim_reply");
  const receiptDone = await api("a", "complete_reply", "POST", "/v1/inbox/" + replyId + "/complete", { lease_token: receiptLease, outcome: "done" }, [200]);
  ensure(receiptDone.body.state === "done", "complete_reply", "wrong_state");
  for (const actor of ["a", "b"] as const) {
    const status = await api(actor, "drained_" + actor, "GET", "/v1/inbox/status", undefined, [200]);
    ensure(status.body.runnable_count === 0 && status.body.leased_count === 0 && status.body.waiting_user_count === 0, "drained_" + actor, "mailbox_not_drained");
  }
  report({ event: "check", step: "both_mailboxes_drained", ok: true });
}

async function cleanup(api: Api, path: string, state: State): Promise<boolean> {
  state.phase = "cleanup";
  await persist(path, state).catch(() => report({ event: "cleanup_warning", reason: "state_write_failed" }));
  if (!state.cleanup.relationship_revoked) {
    for (const actor of ["a", "b"] as const) {
      const peer = state.accounts[actor === "a" ? "b" : "a"].user_id;
      try {
        const revoked = await api(actor, "revoke_relationship_" + actor, "POST", "/v1/relationships/" + peer + "/revoke", {}, [200]);
        ensure(revoked.body.state === "revoked", "revoke_relationship_" + actor, "wrong_state");
        state.cleanup.relationship_revoked = true;
        await persist(path, state);
        break;
      } catch (error) { report({ event: "cleanup_attempt_failed", ...failure(error) }); }
    }
  }
  // Always attempt both accounts, including when the main flow or relationship cleanup failed.
  for (const actor of ["a", "b"] as const) {
    try {
      await api(actor, "revoke_token_" + actor, "POST", "/v1/me/revoke-token", {}, [200, 401]);
    } catch (error) { report({ event: "cleanup_attempt_failed", ...failure(error) }); }
    // A lost revoke response can still be resolved by the authenticated identity check.
    try {
      const proof = await api(actor, "prove_token_revoked_" + actor, "GET", "/v1/me", undefined, [401]);
      ensure(proof.bearer_challenge && object(proof.body.error, "prove_token_revoked_" + actor).code === "unauthorized", "prove_token_revoked_" + actor, "application_401_required");
      state.cleanup[actor === "a" ? "a_revoked" : "b_revoked"] = true;
      await persist(path, state);
      report({ event: "check", step: "token_" + actor + "_revoked", ok: true });
    } catch (error) { report({ event: "cleanup_attempt_failed", ...failure(error) }); }
  }
  const proven = state.cleanup.relationship_revoked && state.cleanup.a_revoked && state.cleanup.b_revoked;
  if (proven) {
    await unlink(path);
    await syncDirectory(dirname(path)).catch(() => report({ event: "cleanup_warning", reason: "directory_sync_failed_after_deletion" }));
    // Leave unrelated files intact if an operator added any to the private directory.
    await rmdir(dirname(path)).catch(() => undefined);
    report({ event: "cleanup", ok: true, raw_state_deleted: true });
  } else {
    report({ event: "cleanup", ok: false, raw_state_deleted: false, reason: "revocation_not_fully_proven" });
  }
  return proven;
}

async function run(baseInput: string, stateInput: string): Promise<void> {
  const base = httpsOrigin(baseInput);
  const path = await stateLocation(stateInput, false);
  const state = await readState(path);
  ensure(state.base_url === undefined || state.base_url === base, "base_url", "state_is_bound_to_another_origin");
  const cleanupOnly = state.phase !== "prepared";
  state.base_url = base;
  const api = caller(base, state);
  let mainError: unknown;
  let cleaned = false;
  try {
    if (cleanupOnly) report({ event: "cleanup_only", reason: "previous_run_already_started" });
    else {
      state.phase = "running";
      await persist(path, state);
      await smoke(api, path, state);
    }
  } catch (error) {
    mainError = error;
    report({ event: "smoke_failed", ...failure(error) });
  } finally {
    try { cleaned = await cleanup(api, path, state); }
    catch (error) { report({ event: "cleanup_failed", ...failure(error), raw_state_deleted: false }); }
  }
  report({ event: "result", flow_ok: !cleanupOnly && mainError === undefined, cleanup_ok: cleaned, cleanup_only: cleanupOnly });
  if (mainError !== undefined || !cleaned) process.exitCode = 1;
}

async function main(): Promise<void> {
  const [command, ...args] = process.argv.slice(2);
  if (command === "prepare" && args.length === 1) return prepare(args[0]!);
  if (command === "run" && args.length === 2) return run(args[0]!, args[1]!);
  throw new SmokeError("usage", "use_prepare_absolute_state_path_or_run_https_origin_absolute_state_path");
}

main().catch((error: unknown) => {
  report({ event: "command_failed", ...failure(error) });
  process.exitCode = 1;
});
