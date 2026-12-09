import { Pool, type PoolClient } from "pg";
import { attachDatabasePool } from "@vercel/functions";

export type Row = Record<string, any>;
export interface SqlClient {
  query<T extends Row = Row>(sql: string, values?: unknown[]): Promise<{ rows: T[]; rowCount?: number | null }>;
}
export interface Database extends SqlClient {
  transaction<T>(fn: (tx: SqlClient) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

/** A pool per warm function instance; durable state always lives in Postgres. */
export function createPgDatabase(connectionString: string, options: { schema?: string } = {}): Database {
  if (options.schema && !/^[a-z][a-z0-9_]{0,62}$/.test(options.schema)) {
    throw new Error("Invalid database schema identifier.");
  }
  const pool = new Pool({
    connectionString,
    max: 3,
    connectionTimeoutMillis: 5_000,
    idleTimeoutMillis: 5_000,
    statement_timeout: 15_000,
    query_timeout: 20_000,
    allowExitOnIdle: true,
    // Used only by isolated tests. Production uses the DB's default schema.
    ...(options.schema ? { options: `-c search_path=${options.schema}` } : {}),
  });
  // Do not log database errors: driver messages can contain connection details.
  pool.on("error", () => undefined);
  if (process.env.VERCEL) attachDatabasePool(pool);

  function clientAdapter(client: PoolClient): SqlClient {
    return { query: async <T extends Row = Row>(sql: string, values: unknown[] = []) => {
      const result = await client.query<T>(sql, values);
      return { rows: result.rows, rowCount: result.rowCount };
    } };
  }
  return {
    async query<T extends Row = Row>(sql: string, values: unknown[] = []) {
      const result = await pool.query<T>(sql, values);
      return { rows: result.rows, rowCount: result.rowCount };
    },
    async transaction<T>(fn: (tx: SqlClient) => Promise<T>): Promise<T> {
      const client = await pool.connect();
      let discard = false;
      try {
        await client.query("BEGIN");
        await client.query("SET LOCAL lock_timeout = '5s'");
        await client.query("SET LOCAL idle_in_transaction_session_timeout = '20s'");
        const result = await fn(clientAdapter(client));
        await client.query("COMMIT");
        return result;
      } catch (error) {
        try { await client.query("ROLLBACK"); }
        catch { discard = true; }
        throw error;
      } finally {
        client.release(discard);
      }
    },
    close: () => pool.end(),
  };
}
