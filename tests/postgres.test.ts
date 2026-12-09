import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import test, { type TestContext } from 'node:test';
import { Pool } from 'pg';
import { createPgDatabase } from '../src/lib/db';
import { APIError, Store } from '../src/lib/store';

const testUrl = process.env.RELAY_TEST_POSTGRES_URL;
const pgOptions = {
  skip: testUrl === undefined ? 'PostgreSQL not run: RELAY_TEST_POSTGRES_URL is unset' : false,
  timeout: 30_000,
};

function validatedTestUrl(value: string): string {
  try {
    const url = new URL(value);
    const allowedQuery = new Set(['sslmode', 'application_name']);
    assert.equal(url.protocol, 'postgresql:');
    assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname));
    assert.equal(url.pathname, '/relay_test');
    assert.equal(url.hash, '');
    for (const key of url.searchParams.keys()) assert.ok(allowedQuery.has(key));
    return url.toString();
  } catch {
    throw new Error(
      'RELAY_TEST_POSTGRES_URL must use a loopback host and the dedicated relay_test database; connection-target overrides are forbidden.',
    );
  }
}

function object(value: unknown): Record<string, unknown> {
  assert.ok(value !== null && typeof value === 'object' && !Array.isArray(value));
  return value as Record<string, unknown>;
}

function text(value: Record<string, unknown>, key: string): string {
  assert.equal(typeof value[key], 'string');
  return value[key] as string;
}

function instant(seconds: number): string {
  return new Date(seconds * 1000).toISOString();
}

async function errorStatus(status: number, action: () => Promise<unknown>): Promise<void> {
  await assert.rejects(action, (error: unknown) => error instanceof APIError && error.status === status);
}

async function fixture(t: TestContext) {
  // Only this named test URL is read. DATABASE_URL / POSTGRES_URL are ignored.
  const url = validatedTestUrl(testUrl!);
  const schema = 'relay_test_' + randomUUID().replaceAll('-', '');
  assert.match(schema, /^relay_test_[0-9a-f]{32}$/);
  const admin = new Pool({
    connectionString: url,
    max: 1,
    connectionTimeoutMillis: 5_000,
    idleTimeoutMillis: 1_000,
    allowExitOnIdle: true,
  });
  const databases: ReturnType<typeof createPgDatabase>[] = [];
  let schemaCreated = false;
  t.after(async () => {
    const closed = await Promise.allSettled(databases.map((db) => db.close()));
    try {
      if (schemaCreated) {
        // The identifier is generated above and never comes from user input.
        assert.match(schema, /^relay_test_[0-9a-f]{32}$/);
        await admin.query('DROP SCHEMA "' + schema + '" CASCADE');
      }
    } finally {
      await admin.end();
    }
    assert.ok(closed.every((result) => result.status === 'fulfilled'), 'A test database connection failed to close');
  });
  try {
    await admin.query('CREATE SCHEMA "' + schema + '"');
    schemaCreated = true;
  } catch {
    throw new Error('The local relay_test PostgreSQL database is unavailable or cannot create an isolated schema.');
  }
  let now = Date.now() / 1000;
  function newStore() {
    const db = createPgDatabase(url, { schema });
    databases.push(db);
    return new Store(db, () => now);
  }
  const store = newStore();
  await store.initialize();
  const tokens = {
    alice: 'rlp_' + randomBytes(32).toString('base64url'),
    bob: 'rlp_' + randomBytes(32).toString('base64url'),
  };
  const bootstrap = Object.entries(tokens).map(([user_id, token]) => ({
    user_id,
    token_sha256: createHash('sha256').update(token).digest('hex'),
  }));
  await store.bootstrap(bootstrap);
  return {
    store, tokens, bootstrap, newStore,
    now: () => now,
    advance: (seconds: number) => { now += seconds; },
  };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

async function pair(f: Fixture): Promise<string> {
  const result = await f.store.invite('alice', {
    operation_id: 'invite-one',
    recipient_id: 'bob',
    expires_at: instant(f.now() + 1800),
  });
  assert.equal(result.status, 201);
  const id = text(object(result.body), 'invitation_id');
  assert.equal(object(await f.store.acceptInvite('bob', id)).state, 'active');
  return id;
}

function message(f: Fixture, changes: Record<string, unknown> = {}) {
  return {
    operation_id: 'request-one',
    recipient_id: 'bob',
    thread_id: 'pg-thread-one',
    in_reply_to: null,
    kind: 'request',
    reply_required: true,
    body: { synthetic: true, candidate_slots: ['slot-a', 'slot-b'] },
    expires_at: instant(f.now() + 1800),
    ...changes,
  };
}

test('PostgreSQL target guard accepts only the dedicated loopback test database', () => {
  const valid = 'postgresql://test_user:test_password@127.0.0.1:5432/relay_test?sslmode=disable';
  assert.equal(new URL(validatedTestUrl(valid)).hostname, '127.0.0.1');
  for (const invalid of [
    '',
    'postgresql://test_user:test_password@db.example.invalid/relay_test',
    'postgresql://test_user:test_password@127.0.0.1/production',
    'postgresql://test_user:test_password@127.0.0.1/relay_test?host=remote.invalid',
    'postgresql://test_user:test_password@127.0.0.1/relay_test?database=production',
    'postgresql://test_user:test_password@127.0.0.1/relay_test?options=-csearch_path=public',
  ]) assert.throws(() => validatedTestUrl(invalid), /dedicated relay_test/);
});

test('PostgreSQL serializes concurrent claims across separate connection pools', pgOptions, async (t) => {
  const f = await fixture(t);
  await pair(f);
  await f.store.send('alice', message(f));
  await f.store.send('alice', message(f, { operation_id: 'request-two', thread_id: 'pg-thread-two' }));
  const workers = [f.newStore(), f.newStore()];
  const results = await Promise.all(workers.map(async (store, index) => ({
    worker: 'pg-worker-' + index,
    claim: object(await store.claim('bob', { worker_id: 'pg-worker-' + index, lease_seconds: 120 })),
  })));
  const successful = results.filter((result) => result.claim.message !== null);
  assert.equal(successful.length, 1);
  const winner = successful[0]!;
  assert.deepEqual(
    await f.store.claim('bob', { worker_id: winner.worker, lease_seconds: 120 }),
    winner.claim,
  );
  const status = object(await f.store.status('bob'));
  assert.equal(status.leased_count, 1);
  assert.equal(status.runnable_count, 0);
});

test('PostgreSQL fences stale replies and recovers an already committed send idempotently', pgOptions, async (t) => {
  const f = await fixture(t);
  await pair(f);
  const original = text(object((await f.store.send('alice', message(f))).body), 'message_id');
  const old = object(await f.store.claim('bob', { worker_id: 'old', lease_seconds: 1 }));
  f.advance(2);
  const current = object(await f.store.claim('bob', { worker_id: 'current', lease_seconds: 120 }));
  const reply = message(f, {
    operation_id: 'reply-persisted-before-send',
    recipient_id: 'alice',
    kind: 'response',
    reply_required: false,
    in_reply_to: original,
    processing_lease_token: text(old, 'lease_token'),
    body: { synthetic: true, selected_slot: 'slot-b' },
    expires_at: text(object(old.message), 'expires_at'),
  });
  await errorStatus(409, () => f.store.send('bob', reply));
  const currentReply = { ...reply, processing_lease_token: text(current, 'lease_token') };
  const sent = await f.store.send('bob', currentReply);
  assert.equal(sent.status, 201);
  await f.store.complete('bob', original, { lease_token: text(current, 'lease_token'), outcome: 'done' });
  const reopened = f.newStore();
  f.advance(2000);
  const retry = await reopened.send('bob', { ...currentReply, processing_lease_token: text(old, 'lease_token') });
  assert.equal(retry.status, 200);
  assert.equal(object(retry.body).message_id, object(sent.body).message_id);
  assert.equal(object(retry.body).replayed, true);
  await errorStatus(409, () => reopened.send('bob', { ...currentReply, body: { changed: true } }));
  assert.equal(object(await reopened.getMessage('alice', original)).delivery_state, 'done');
});

test('PostgreSQL persists pairing and token revocations across new Store instances', pgOptions, async (t) => {
  const f = await fixture(t);
  await errorStatus(403, () => f.store.send('alice', message(f)));
  const invitation = await pair(f);
  assert.equal(await f.store.authenticate(f.tokens.alice), 'alice');
  await f.store.revokePeer('alice', 'bob');
  const reopened = f.newStore();
  await errorStatus(403, () => reopened.send('alice', message(f)));
  await errorStatus(409, () => reopened.acceptInvite('bob', invitation));
  await reopened.revokeToken(f.tokens.alice);
  await reopened.bootstrap(f.bootstrap);
  await errorStatus(401, () => reopened.authenticate(f.tokens.alice));
  assert.equal(await reopened.authenticate(f.tokens.bob), 'bob');
});
