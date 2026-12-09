import { createPgDatabase } from "./db";
import { APIError, Store } from "./store";

export class ConfigurationError extends Error {
  readonly code = "configuration_missing";
  constructor() {
    super("The relay database or account configuration is not ready.");
    this.name = "ConfigurationError";
  }
}

let storePromise: Promise<Store> | undefined;

/** Never read secrets during a build; initialization is deferred to a real request. */
export async function getStore(): Promise<Store> {
  if (storePromise) return storePromise;
  const url = process.env.DATABASE_URL || process.env.POSTGRES_URL;
  if (!url) throw new ConfigurationError();
  try {
    const parsed = new URL(url);
    if (!["postgres:", "postgresql:"].includes(parsed.protocol)) throw new Error();
  } catch { throw new ConfigurationError(); }
  let bootstrap: unknown;
  try {
    bootstrap = process.env.RELAY_BOOTSTRAP_JSON ? JSON.parse(process.env.RELAY_BOOTSTRAP_JSON) : [];
    if (!Array.isArray(bootstrap)) throw new Error();
  } catch { throw new ConfigurationError(); }

  storePromise = (async () => {
    const db = createPgDatabase(url);
    try {
      const store = new Store(db);
      await store.initialize();
      try { await store.bootstrap(bootstrap); }
      catch (error) {
        if (error instanceof APIError && error.status < 500) throw new ConfigurationError();
        throw error;
      }
      return store;
    } catch (error) {
      await db.close().catch(() => undefined);
      throw error;
    }
  })();
  try { return await storePromise; }
  catch (error) { storePromise = undefined; throw error; }
}
