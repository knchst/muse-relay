import { createHash, randomUUID } from "node:crypto";
import type { Database, Row, SqlClient } from "./db";

export const MAX_BODY = 16 * 1024;
export const MAX_REQUEST = 32 * 1024;
export const MAX_TTL = 24 * 60 * 60;
export const MAX_THREAD_MESSAGES = 8;
export const MAX_MESSAGES_PER_HOUR = 60;
const ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const DATE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?(Z|([+-])(\d{2}):(\d{2}))$/;
type Input = Record<string, unknown>;

export class APIError extends Error {
  constructor(public readonly status: number, public readonly code: string, message: string) {
    super(message);
    this.name = "APIError";
  }
}

function fail(status: number, code: string, message: string): never {
  throw new APIError(status, code, message);
}

export function identifier(value: unknown): string {
  if (typeof value !== "string" || !ID.test(value)) {
    fail(400, "invalid_identifier", "An identifier must contain 1-128 supported ASCII characters.");
  }
  return value;
}

export function fields(value: unknown, required: string[] = [], optional: string[] = []): Input {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    fail(400, "invalid_fields", "A JSON object with the documented fields is required.");
  }
  const data = value as Input;
  if (required.some((key) => !Object.hasOwn(data, key)) ||
      Object.keys(data).some((key) => !required.includes(key) && !optional.includes(key))) {
    fail(400, "invalid_fields", "A JSON object with the documented fields is required.");
  }
  return data;
}

export function parseTime(value: unknown): number {
  if (typeof value !== "string") fail(400, "invalid_timestamp", "A valid RFC3339 timestamp is required.");
  const m = DATE.exec(value);
  if (!m) fail(400, "invalid_timestamp", "A valid RFC3339 timestamp with a timezone is required.");
  const [year, month, day, hour, minute, second] = m.slice(1, 7).map(Number);
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  const offsetHour = Number(m[10] ?? 0), offsetMinute = Number(m[11] ?? 0);
  if (year < 1 || month < 1 || month > 12 || day < 1 || day > days[month - 1] ||
      hour > 23 || minute > 59 || second > 59 || offsetHour > 23 || offsetMinute > 59) {
    fail(400, "invalid_timestamp", "The timestamp is outside the supported calendar range.");
  }
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  date.setUTCHours(hour, minute, second, 0);
  const sign = m[9] === "-" ? -1 : 1;
  const offset = m[8] === "Z" ? 0 : sign * (offsetHour * 3600 + offsetMinute * 60);
  // The API canonicalizes timestamps to milliseconds, consistently with JS Date.
  const milliseconds = Number((m[7] ?? "").padEnd(3, "0").slice(0, 3));
  const epoch = (date.getTime() + milliseconds - offset * 1000) / 1000;
  if (!Number.isFinite(epoch)) fail(400, "invalid_timestamp", "Invalid timestamp.");
  return epoch;
}

export function formatTime(seconds: number): string {
  if (!Number.isFinite(seconds)) fail(400, "invalid_timestamp", "Invalid timestamp.");
  try { return new Date(Math.round(seconds * 1000)).toISOString(); }
  catch { fail(400, "invalid_timestamp", "The timestamp is outside the supported UTC range."); }
}

export function canonical(value: unknown): string {
  const seen = new Set<object>();
  function normalize(item: unknown, depth: number): unknown {
    if (depth > 40) fail(400, "invalid_json", "JSON nesting is too deep.");
    if (item === null || typeof item === "string" || typeof item === "boolean") return item;
    if (typeof item === "number" && Number.isFinite(item)) return item;
    if (typeof item !== "object" || item === null || seen.has(item)) {
      fail(400, "invalid_json", "Only finite, non-cyclic JSON values are accepted.");
    }
    seen.add(item);
    let normalized: unknown;
    if (Array.isArray(item)) normalized = item.map((element) => normalize(element, depth + 1));
    else {
      const proto = Object.getPrototypeOf(item);
      if (proto !== Object.prototype && proto !== null) fail(400, "invalid_json", "Only JSON objects are accepted.");
      normalized = Object.fromEntries(Object.keys(item).sort().map((key) =>
        [key, normalize((item as Input)[key], depth + 1)]));
    }
    seen.delete(item);
    return normalized;
  }
  return JSON.stringify(normalize(value, 0));
}

function duration(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 600) {
    fail(400, "invalid_lease", "lease_seconds must be an integer from 1 through 600.");
  }
  return value;
}

export function hashToken(raw: unknown): string {
  if (typeof raw !== "string" || raw.length < 1 || raw.length > 4096) {
    fail(401, "unauthorized", "A valid bearer token is required.");
  }
  return createHash("sha256").update(raw, "utf8").digest("hex");
}

const newId = (prefix: string) => prefix + randomUUID().replaceAll("-", "");
const one = async (tx: SqlClient, sql: string, values: unknown[] = []): Promise<Row | undefined> =>
  (await tx.query(sql, values)).rows[0];

const SCHEMA = [
  "CREATE TABLE IF NOT EXISTS relay_users (user_id TEXT PRIMARY KEY, created_at TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS relay_tokens (token_sha256 TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES relay_users(user_id), revoked INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS relay_pairs (left_id TEXT NOT NULL REFERENCES relay_users(user_id), right_id TEXT NOT NULL REFERENCES relay_users(user_id), state TEXT NOT NULL, PRIMARY KEY(left_id,right_id))",
  "CREATE TABLE IF NOT EXISTS relay_invitations (invitation_id TEXT PRIMARY KEY, sender_id TEXT NOT NULL REFERENCES relay_users(user_id), recipient_id TEXT NOT NULL REFERENCES relay_users(user_id), operation_id TEXT NOT NULL, payload TEXT NOT NULL, state TEXT NOT NULL, expires_at TEXT NOT NULL, expires_ts DOUBLE PRECISION NOT NULL, created_at TEXT NOT NULL, seq BIGINT NOT NULL, UNIQUE(sender_id,operation_id))",
  "CREATE TABLE IF NOT EXISTS relay_threads (thread_id TEXT PRIMARY KEY, left_id TEXT NOT NULL, right_id TEXT NOT NULL, state TEXT NOT NULL, expires_ts DOUBLE PRECISION NOT NULL, created_at TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS relay_messages (message_id TEXT PRIMARY KEY, sender_id TEXT NOT NULL REFERENCES relay_users(user_id), recipient_id TEXT NOT NULL REFERENCES relay_users(user_id), operation_id TEXT NOT NULL, payload TEXT NOT NULL, thread_id TEXT NOT NULL REFERENCES relay_threads(thread_id), in_reply_to TEXT, kind TEXT NOT NULL, reply_required INTEGER NOT NULL, body TEXT NOT NULL, expires_at TEXT NOT NULL, expires_ts DOUBLE PRECISION NOT NULL, created_at TEXT NOT NULL, created_ts DOUBLE PRECISION NOT NULL, seq BIGINT NOT NULL, state TEXT NOT NULL DEFAULT 'ready', lease_token TEXT, lease_worker TEXT, lease_until DOUBLE PRECISION, completion_token TEXT, completion_outcome TEXT, UNIQUE(sender_id,operation_id))",
  "CREATE TABLE IF NOT EXISTS relay_audit (event_id TEXT PRIMARY KEY, seq BIGINT NOT NULL, created_at TEXT NOT NULL, actor_id TEXT NOT NULL, subject_id TEXT, operation TEXT NOT NULL, message_id TEXT, invitation_id TEXT)",
  "CREATE INDEX IF NOT EXISTS relay_inbox_idx ON relay_messages(recipient_id,state,seq)",
  "CREATE INDEX IF NOT EXISTS relay_sender_time_idx ON relay_messages(sender_id,created_ts)",
];

/**
 * A small pilot deliberately serializes transactions through one DB lock row.
 * Lease validation and reply insertion consequently share a transaction across
 * serverless instances. No raw bearer credentials or bodies enter audit events.
 */
export class Store {
  constructor(private readonly db: Database, private readonly clock: () => number = () => Date.now() / 1000) {}

  private async run<T>(fn: (tx: SqlClient) => Promise<T>): Promise<T> {
    try {
      return await this.db.transaction(async (tx) => {
        if (!await one(tx, "SELECT id FROM relay_mutex WHERE id=1 FOR UPDATE")) {
          fail(503, "database_uninitialized", "The database is not initialized.");
        }
        return await fn(tx);
      });
    } catch (error) {
      if (error instanceof APIError) throw error;
      throw new APIError(503, "database_error", "The database operation failed.");
    }
  }

  async initialize(): Promise<void> {
    try {
      await this.db.transaction(async (tx) => {
        await tx.query("SELECT pg_advisory_xact_lock(749835221)");
        await tx.query("CREATE TABLE IF NOT EXISTS relay_mutex (id INTEGER PRIMARY KEY CHECK(id=1), next_seq BIGINT NOT NULL)");
        await tx.query("INSERT INTO relay_mutex(id,next_seq) VALUES (1,0) ON CONFLICT(id) DO NOTHING");
        await tx.query("SELECT id FROM relay_mutex WHERE id=1 FOR UPDATE");
        for (const statement of SCHEMA) await tx.query(statement);
      });
    } catch (error) {
      if (error instanceof APIError) throw error;
      throw new APIError(503, "database_error", "The database initialization failed.");
    }
  }

  private async sequence(tx: SqlClient): Promise<unknown> {
    return (await one(tx, "UPDATE relay_mutex SET next_seq=next_seq+1 WHERE id=1 RETURNING next_seq"))!.next_seq;
  }

  private async record(tx: SqlClient, actor: string, operation: string, subject: string | null = null,
    messageId: string | null = null, invitationId: string | null = null): Promise<void> {
    await tx.query("INSERT INTO relay_audit(event_id,seq,created_at,actor_id,subject_id,operation,message_id,invitation_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)",
      [newId("evt_"), await this.sequence(tx), formatTime(this.clock()), actor, subject, operation, messageId, invitationId]);
  }

  private async user(tx: SqlClient, actor: string): Promise<void> {
    identifier(actor);
    if (!await one(tx, "SELECT user_id FROM relay_users WHERE user_id=$1", [actor])) {
      fail(401, "unauthorized", "A registered user is required.");
    }
  }

  private members(actor: string, peer: string): [string, string] {
    if (actor === peer) fail(400, "invalid_peer", "A different user is required.");
    return [actor, peer].sort() as [string, string];
  }

  private async paired(tx: SqlClient, actor: string, peer: string): Promise<[string, string]> {
    const members = this.members(actor, peer);
    const pair = await one(tx, "SELECT state FROM relay_pairs WHERE left_id=$1 AND right_id=$2", members);
    if (!pair || pair.state !== "active") fail(403, "pair_not_active", "Both users must accept an active relationship.");
    return members;
  }

  async bootstrap(entries: unknown): Promise<void> {
    if (!Array.isArray(entries)) fail(400, "invalid_bootstrap", "A list of bootstrap entries is required.");
    const normalized = entries.map((entry) => {
      const data = fields(entry, ["user_id", "token_sha256"]);
      const user = identifier(data.user_id), digest = data.token_sha256;
      if (typeof digest !== "string" || !/^[0-9a-fA-F]{64}$/.test(digest)) {
        fail(400, "invalid_token_hash", "Only SHA-256 token hashes may be bootstrapped.");
      }
      return { user, digest: digest.toLowerCase() };
    });
    await this.run(async (tx) => {
      for (const { user, digest } of normalized) {
        const old = await one(tx, "SELECT user_id FROM relay_tokens WHERE token_sha256=$1", [digest]);
        if (old && old.user_id !== user) fail(409, "token_binding_conflict", "A token hash is already assigned to another user.");
        const now = formatTime(this.clock());
        await tx.query("INSERT INTO relay_users(user_id,created_at) VALUES ($1,$2) ON CONFLICT(user_id) DO NOTHING", [user, now]);
        // A conflict MUST NOT set revoked=0: restarts cannot resurrect a token.
        await tx.query("INSERT INTO relay_tokens(token_sha256,user_id,revoked,created_at) VALUES ($1,$2,0,$3) ON CONFLICT(token_sha256) DO NOTHING", [digest, user, now]);
      }
    });
  }

  async authenticate(rawToken: unknown): Promise<string> {
    const digest = hashToken(rawToken);
    return this.run(async (tx) => {
      const row = await one(tx, "SELECT user_id,revoked FROM relay_tokens WHERE token_sha256=$1", [digest]);
      if (!row || row.revoked) fail(401, "unauthorized", "A valid bearer token is required.");
      return row.user_id as string;
    });
  }

  async me(actor: string): Promise<{ user_id: string }> {
    return this.run(async (tx) => { await this.user(tx, actor); return { user_id: actor }; });
  }

  async revokeToken(rawToken: unknown): Promise<{ revoked: true }> {
    const digest = hashToken(rawToken);
    return this.run(async (tx) => {
      const row = await one(tx, "SELECT user_id,revoked FROM relay_tokens WHERE token_sha256=$1", [digest]);
      if (!row) fail(401, "unauthorized", "A valid bearer token is required.");
      if (!row.revoked) {
        await tx.query("UPDATE relay_tokens SET revoked=1 WHERE token_sha256=$1", [digest]);
        await this.record(tx, row.user_id, "token.revoked");
      }
      return { revoked: true };
    });
  }

  async invite(actor: string, value: unknown) {
    const data = fields(value, ["operation_id", "recipient_id", "expires_at"]);
    const operation = identifier(data.operation_id), recipient = identifier(data.recipient_id);
    this.members(actor, recipient);
    const expiry = parseTime(data.expires_at), payload = canonical({ ...data, expires_at: formatTime(expiry) });
    return this.run(async (tx) => {
      await this.user(tx, actor); await this.user(tx, recipient);
      const old = await one(tx, "SELECT * FROM relay_invitations WHERE sender_id=$1 AND operation_id=$2", [actor, operation]);
      if (old) {
        if (old.payload !== payload) fail(409, "idempotency_conflict", "operation_id was used with different content.");
        return { status: 200, body: { invitation_id: old.invitation_id as string, replayed: true } };
      }
      const now = this.clock();
      if (!(now < expiry && expiry <= now + MAX_TTL)) fail(400, "invalid_expiry", "Invitation expiry must be within the next 24 hours.");
      const invitationId = newId("inv_");
      await tx.query("INSERT INTO relay_invitations(invitation_id,sender_id,recipient_id,operation_id,payload,state,expires_at,expires_ts,created_at,seq) VALUES ($1,$2,$3,$4,$5,'pending',$6,$7,$8,$9)",
        [invitationId, actor, recipient, operation, payload, formatTime(expiry), expiry, formatTime(now), await this.sequence(tx)]);
      await this.record(tx, actor, "invitation.created", recipient, null, invitationId);
      return { status: 201, body: { invitation_id: invitationId, replayed: false } };
    });
  }

  async invitations(actor: string) {
    return this.run(async (tx) => {
      await this.user(tx, actor);
      await tx.query("UPDATE relay_invitations SET state='expired' WHERE recipient_id=$1 AND state='pending' AND expires_ts<=$2", [actor, this.clock()]);
      const result = await tx.query("SELECT invitation_id,sender_id,recipient_id,expires_at,state,created_at FROM relay_invitations WHERE recipient_id=$1 ORDER BY seq DESC LIMIT 100", [actor]);
      return { invitations: result.rows };
    });
  }

  async acceptInvite(actor: string, invitationId: string) {
    identifier(invitationId);
    return this.run(async (tx) => {
      await this.user(tx, actor);
      const row = await one(tx, "SELECT * FROM relay_invitations WHERE invitation_id=$1 AND recipient_id=$2", [invitationId, actor]);
      if (!row) fail(404, "not_found", "Invitation not found.");
      const members = this.members(actor, row.sender_id);
      const pair = await one(tx, "SELECT state FROM relay_pairs WHERE left_id=$1 AND right_id=$2", members);
      if (row.state === "accepted" && pair?.state === "active") return { peer_id: row.sender_id, state: "active", replayed: true };
      if (row.state !== "pending") fail(409, "invitation_not_pending", "This invitation cannot be accepted.");
      if (Number(row.expires_ts) <= this.clock()) fail(409, "invitation_expired", "This invitation has expired.");
      await tx.query("INSERT INTO relay_pairs(left_id,right_id,state) VALUES ($1,$2,'active') ON CONFLICT(left_id,right_id) DO UPDATE SET state='active'", members);
      await tx.query("UPDATE relay_invitations SET state='accepted' WHERE invitation_id=$1", [invitationId]);
      await this.record(tx, actor, "invitation.accepted", row.sender_id, null, invitationId);
      return { peer_id: row.sender_id, state: "active", replayed: false };
    });
  }

  async revokePeer(actor: string, peerId: string) {
    identifier(peerId);
    const members = this.members(actor, peerId);
    return this.run(async (tx) => {
      await this.user(tx, actor); await this.user(tx, peerId);
      const old = await one(tx, "SELECT state FROM relay_pairs WHERE left_id=$1 AND right_id=$2", members);
      await tx.query("INSERT INTO relay_pairs(left_id,right_id,state) VALUES ($1,$2,'revoked') ON CONFLICT(left_id,right_id) DO UPDATE SET state='revoked'", members);
      await tx.query("UPDATE relay_invitations SET state='revoked' WHERE ((sender_id=$1 AND recipient_id=$2) OR (sender_id=$2 AND recipient_id=$1)) AND state IN ('pending','accepted')", [actor, peerId]);
      await tx.query("UPDATE relay_threads SET state='revoked' WHERE left_id=$1 AND right_id=$2", members);
      await tx.query("UPDATE relay_messages SET state='rejected',lease_token=NULL,lease_worker=NULL,lease_until=NULL,completion_token=NULL,completion_outcome=NULL WHERE ((sender_id=$1 AND recipient_id=$2) OR (sender_id=$2 AND recipient_id=$1)) AND state IN ('ready','leased','waiting_user')", [actor, peerId]);
      if (!old || old.state !== "revoked") await this.record(tx, actor, "peer.revoked", peerId);
      return { peer_id: peerId, state: "revoked" };
    });
  }

  private async refresh(tx: SqlClient, actor: string, now: number): Promise<void> {
    await tx.query("UPDATE relay_messages SET state='expired',lease_token=NULL,lease_worker=NULL,lease_until=NULL,completion_token=NULL,completion_outcome=NULL WHERE recipient_id=$1 AND expires_ts<=$2 AND state IN ('ready','leased','waiting_user')", [actor, now]);
    await tx.query("UPDATE relay_messages SET state='ready',lease_token=NULL,lease_worker=NULL,lease_until=NULL WHERE recipient_id=$1 AND state='leased' AND lease_until<=$2", [actor, now]);
  }

  private async owned(tx: SqlClient, actor: string, messageId: string, recipientOnly = false): Promise<Row> {
    const row = await one(tx, "SELECT * FROM relay_messages WHERE message_id=$1", [messageId]);
    if (!row || !(row.recipient_id === actor || (!recipientOnly && row.sender_id === actor))) {
      fail(404, "not_found", "Message not found.");
    }
    return row;
  }

  private envelope(row: Row): Row {
    return {
      message_id: row.message_id, sender_id: row.sender_id, recipient_id: row.recipient_id,
      thread_id: row.thread_id, in_reply_to: row.in_reply_to, kind: row.kind,
      reply_required: Boolean(row.reply_required), body: JSON.parse(row.body),
      expires_at: row.expires_at, created_at: row.created_at,
    };
  }

  private active(row: Row, token: string): void {
    if (row.state === "expired") fail(409, "message_expired", "The message has expired.");
    if (row.state !== "leased" || row.lease_token !== token) fail(409, "stale_lease", "The processing lease is no longer active.");
  }

  async send(actor: string, value: unknown) {
    const data = fields(value, ["operation_id", "recipient_id", "thread_id", "in_reply_to", "kind", "reply_required", "body", "expires_at"], ["processing_lease_token"]);
    const operation = identifier(data.operation_id), recipient = identifier(data.recipient_id), threadId = identifier(data.thread_id);
    this.members(actor, recipient);
    if (!["request", "response", "notice"].includes(data.kind as string) || typeof data.reply_required !== "boolean" ||
        data.body === null || typeof data.body !== "object" || Array.isArray(data.body)) {
      fail(400, "invalid_message", "Invalid kind, reply_required, or body.");
    }
    const reference = data.in_reply_to === null ? null : identifier(data.in_reply_to);
    if (data.kind === "response" && reference === null) fail(400, "missing_reply_reference", "A response requires in_reply_to.");
    const processingToken = data.processing_lease_token === undefined ? undefined : identifier(data.processing_lease_token);
    if (!reference && processingToken !== undefined) fail(400, "unexpected_lease", "An initial message does not take a processing lease.");
    const expiry = parseTime(data.expires_at);
    const normalized = Object.fromEntries(Object.entries(data).filter(([key]) => key !== "processing_lease_token"));
    normalized.expires_at = formatTime(expiry);
    const payload = canonical(normalized), body = canonical(data.body);
    if (Buffer.byteLength(body, "utf8") > MAX_BODY || Buffer.byteLength(payload, "utf8") > MAX_REQUEST) {
      fail(413, "request_too_large", "Message body or request exceeds its size limit.");
    }
    return this.run(async (tx) => {
      await this.user(tx, actor);
      const old = await one(tx, "SELECT message_id,payload FROM relay_messages WHERE sender_id=$1 AND operation_id=$2", [actor, operation]);
      if (old) {
        if (old.payload !== payload) fail(409, "idempotency_conflict", "operation_id was used with different content.");
        return { status: 200, body: { message_id: old.message_id as string, replayed: true } };
      }
      const members = await this.paired(tx, actor, recipient), now = this.clock();
      if (!(now < expiry && expiry <= now + MAX_TTL)) fail(400, "invalid_expiry", "Message expiry must be within the next 24 hours.");
      const hourly = await one(tx, "SELECT COUNT(*) AS count FROM relay_messages WHERE sender_id=$1 AND created_ts>$2", [actor, now - 3600]);
      if (Number(hourly!.count) >= MAX_MESSAGES_PER_HOUR) fail(429, "rate_limited", "The hourly message limit has been reached.");
      const thread = await one(tx, "SELECT * FROM relay_threads WHERE thread_id=$1", [threadId]);
      if (thread) {
        if (thread.left_id !== members[0] || thread.right_id !== members[1]) fail(404, "not_found", "Thread not found.");
        if (thread.state !== "active" || Number(thread.expires_ts) <= now) fail(409, "thread_closed", "This thread no longer accepts new messages.");
        if (!reference) fail(409, "reply_reference_required", "An existing thread requires in_reply_to.");
        if (expiry > Number(thread.expires_ts)) fail(400, "expiry_exceeds_thread", "The reply must not outlive its thread.");
        const count = await one(tx, "SELECT COUNT(*) AS count FROM relay_messages WHERE thread_id=$1", [threadId]);
        if (Number(count!.count) >= MAX_THREAD_MESSAGES) fail(409, "thread_limit", "The thread message limit has been reached.");
      } else if (reference) fail(404, "not_found", "Thread not found.");
      if (reference) {
        await this.refresh(tx, actor, now);
        const original = await this.owned(tx, actor, reference, true);
        if (original.sender_id !== recipient || original.thread_id !== threadId) fail(409, "reply_mismatch", "Reply direction or thread does not match.");
        if (expiry > Number(original.expires_ts)) fail(400, "expiry_exceeds_parent", "The reply must not outlive its parent message.");
        if (processingToken === undefined) fail(400, "processing_lease_required", "A new reply requires its active processing lease.");
        this.active(original, processingToken);
      }
      if (!thread) await tx.query("INSERT INTO relay_threads(thread_id,left_id,right_id,state,expires_ts,created_at) VALUES ($1,$2,$3,'active',$4,$5)",
        [threadId, ...members, expiry, formatTime(now)]);
      const messageId = newId("msg_");
      await tx.query("INSERT INTO relay_messages(message_id,sender_id,recipient_id,operation_id,payload,thread_id,in_reply_to,kind,reply_required,body,expires_at,expires_ts,created_at,created_ts,seq) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)",
        [messageId, actor, recipient, operation, payload, threadId, reference, data.kind, data.reply_required ? 1 : 0, body,
          formatTime(expiry), expiry, formatTime(now), now, await this.sequence(tx)]);
      await this.record(tx, actor, "message.sent", recipient, messageId);
      return { status: 201, body: { message_id: messageId, replayed: false } };
    });
  }

  async getMessage(actor: string, messageId: string) {
    identifier(messageId);
    return this.run(async (tx) => {
      await this.user(tx, actor);
      const previous = await this.owned(tx, actor, messageId);
      await this.refresh(tx, previous.recipient_id, this.clock());
      const row = await this.owned(tx, actor, messageId);
      return { message: this.envelope(row), delivery_state: row.state as string };
    });
  }

  async status(actor: string) {
    return this.run(async (tx) => {
      await this.user(tx, actor); await this.refresh(tx, actor, this.clock());
      const rows = (await tx.query("SELECT state,COUNT(*) AS count FROM relay_messages WHERE recipient_id=$1 GROUP BY state", [actor])).rows;
      const counts = Object.fromEntries(rows.map((row) => [row.state, Number(row.count)]));
      const leased = counts.leased ?? 0;
      return { runnable_count: leased ? 0 : (counts.ready ?? 0), waiting_user_count: counts.waiting_user ?? 0, leased_count: leased };
    });
  }

  async claim(actor: string, value: unknown) {
    const data = fields(value, ["worker_id"], ["lease_seconds"]);
    const worker = identifier(data.worker_id), seconds = duration(data.lease_seconds ?? 120);
    return this.run(async (tx) => {
      await this.user(tx, actor);
      const now = this.clock();
      await this.refresh(tx, actor, now);
      let row = await one(tx, "SELECT * FROM relay_messages WHERE recipient_id=$1 AND state='leased'", [actor]);
      if (row && row.lease_worker !== worker) return { message: null };
      if (!row) {
        row = await one(tx, "SELECT * FROM relay_messages WHERE recipient_id=$1 AND state='ready' ORDER BY seq LIMIT 1", [actor]);
        if (!row) return { message: null };
        await tx.query("UPDATE relay_messages SET state='leased',lease_worker=$1,lease_token=$2,lease_until=$3,completion_token=NULL,completion_outcome=NULL WHERE message_id=$4",
          [worker, newId("lease_"), Math.min(now + seconds, Number(row.expires_ts)), row.message_id]);
        await this.record(tx, actor, "message.claimed", row.sender_id, row.message_id);
        row = await this.owned(tx, actor, row.message_id, true);
      }
      return { message: this.envelope(row), lease_token: row.lease_token as string, lease_expires_at: formatTime(Number(row.lease_until)) };
    });
  }

  async renew(actor: string, messageId: string, value: unknown) {
    identifier(messageId);
    const data = fields(value, ["lease_token", "lease_seconds"]), token = identifier(data.lease_token), seconds = duration(data.lease_seconds);
    return this.run(async (tx) => {
      await this.user(tx, actor);
      const now = this.clock(); await this.refresh(tx, actor, now);
      const row = await this.owned(tx, actor, messageId, true);
      this.active(row, token);
      const expiry = Math.min(now + seconds, Number(row.expires_ts));
      await tx.query("UPDATE relay_messages SET lease_until=$1 WHERE message_id=$2", [expiry, messageId]);
      return { message_id: messageId, state: "leased", lease_expires_at: formatTime(expiry) };
    });
  }

  async complete(actor: string, messageId: string, value: unknown) {
    identifier(messageId);
    const data = fields(value, ["lease_token", "outcome"]), token = identifier(data.lease_token), outcome = data.outcome;
    if (!["done", "waiting_user", "rejected"].includes(outcome as string)) fail(400, "invalid_outcome", "Invalid completion outcome.");
    return this.run(async (tx) => {
      await this.user(tx, actor); await this.refresh(tx, actor, this.clock());
      const row = await this.owned(tx, actor, messageId, true);
      if (row.completion_token === token && row.state !== "expired") {
        if (row.completion_outcome !== outcome) fail(409, "completion_conflict", "This lease completed with a different outcome.");
        return { message_id: messageId, state: row.state as string, replayed: true };
      }
      this.active(row, token);
      await tx.query("UPDATE relay_messages SET state=$1,completion_token=$2,completion_outcome=$1,lease_token=NULL,lease_worker=NULL,lease_until=NULL WHERE message_id=$3", [outcome, token, messageId]);
      await this.record(tx, actor, "message." + outcome, row.sender_id, messageId);
      return { message_id: messageId, state: outcome as string, replayed: false };
    });
  }

  async resume(actor: string, messageId: string, value: unknown) {
    identifier(messageId); fields(value);
    return this.run(async (tx) => {
      await this.user(tx, actor); await this.refresh(tx, actor, this.clock());
      const row = await this.owned(tx, actor, messageId, true);
      if (!["waiting_user", "ready"].includes(row.state)) fail(409, "state_conflict", "Only a waiting or ready message can be resumed.");
      await this.paired(tx, actor, row.sender_id);
      const replayed = row.state === "ready";
      await tx.query("UPDATE relay_messages SET state='ready',completion_token=NULL,completion_outcome=NULL WHERE message_id=$1", [messageId]);
      if (!replayed) await this.record(tx, actor, "message.resumed", row.sender_id, messageId);
      return { message_id: messageId, state: "ready", replayed };
    });
  }

  async waiting(actor: string) {
    return this.run(async (tx) => {
      await this.user(tx, actor); await this.refresh(tx, actor, this.clock());
      const rows = (await tx.query("SELECT * FROM relay_messages WHERE recipient_id=$1 AND state='waiting_user' ORDER BY seq LIMIT 100", [actor])).rows;
      return { messages: rows.map((row): Row => ({ ...this.envelope(row), delivery_state: "waiting_user" })) };
    });
  }

  async audit(actor: string) {
    return this.run(async (tx) => {
      await this.user(tx, actor);
      const result = await tx.query("SELECT event_id,created_at,actor_id,subject_id,operation,message_id,invitation_id FROM relay_audit WHERE actor_id=$1 OR subject_id=$1 ORDER BY seq DESC LIMIT 100", [actor]);
      return { events: result.rows };
    });
  }
}
