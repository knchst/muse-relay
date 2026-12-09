import { PGlite } from "@electric-sql/pglite";
import type { Database, Row, SqlClient } from "../src/lib/db";
import { formatTime, hashToken, Store } from "../src/lib/store";

/** In-process PostgreSQL engine. No external server or real account is used. */
export async function createTestDatabase(): Promise<Database> {
  const pg = new PGlite();
  function adapt(client: Pick<PGlite, "query">): SqlClient {
    return {
      async query<T extends Row = Row>(sql: string, values: unknown[] = []) {
        const result = await client.query<T>(sql, values);
        return { rows: result.rows, rowCount: result.affectedRows };
      },
    };
  }
  return {
    ...adapt(pg),
    async transaction<T>(fn: (tx: SqlClient) => Promise<T>): Promise<T> {
      return pg.transaction(async (tx) => fn(adapt(tx)));
    },
    async close() { await pg.close(); },
  };
}

export async function createFixture() {
  const db = await createTestDatabase();
  let time = 1_800_000_000;
  const now = () => time;
  const store = new Store(db, now);
  await store.initialize();
  const tokens = {
    alice: "test-only-alice-token-0123456789abcdef",
    bob: "test-only-bob-token-0123456789abcdef",
    charlie: "test-only-charlie-token-0123456789abcdef",
  };
  const bootstrap = Object.entries(tokens).map(([user_id, token]) => ({ user_id, token_sha256: hashToken(token) }));
  await store.bootstrap(bootstrap);
  function message(changes: Record<string, unknown> = {}) {
    return {
      operation_id: "op-1", recipient_id: "bob", thread_id: "thread-1",
      in_reply_to: null, kind: "request", reply_required: true,
      body: { candidate_slots: ["slot-a", "slot-b"], data_is_dummy: true },
      expires_at: formatTime(now() + 600), ...changes,
    };
  }
  function invite(changes: Record<string, unknown> = {}) {
    return { operation_id: "invite-1", recipient_id: "bob", expires_at: formatTime(now() + 3600), ...changes };
  }
  async function pair(sender = "alice", recipient = "bob", operation = "invite-1") {
    const result = await store.invite(sender, invite({ operation_id: operation, recipient_id: recipient }));
    await store.acceptInvite(recipient, result.body.invitation_id);
    return result.body.invitation_id;
  }
  return {
    db, store, tokens, bootstrap, now, message, invite, pair,
    setTime(value: number) { time = value; },
    advance(seconds: number) { time += seconds; },
    async close() { await db.close?.(); },
  };
}
