import { FakeClock } from '@dudousxd/nestjs-resilience';
import { runResilienceStoreContract } from '@dudousxd/nestjs-resilience/testing';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { describe, expect, it } from 'vitest';
import { DrizzleResilienceStore } from './drizzle.store';
import { CIRCUITS_DDL, resilienceSchema } from './schema';

// Fresh in-memory SQLite per makeStore call → each contract case is isolated.
runResilienceStoreContract('DrizzleResilienceStore', (clock) => {
  const sqlite = new Database(':memory:');
  sqlite.exec(CIRCUITS_DDL);
  const db = drizzle(sqlite, { schema: resilienceSchema });
  return new DrizzleResilienceStore(db, { clock });
});

describe('DrizzleResilienceStore.snapshot', () => {
  it('returns the closed default for a never-seen key', async () => {
    const sqlite = new Database(':memory:');
    sqlite.exec(CIRCUITS_DDL);
    const db = drizzle(sqlite, { schema: resilienceSchema });
    const store = new DrizzleResilienceStore(db);
    expect(await store.snapshot('nope')).toEqual({ status: 'closed', failures: 0 });
  });
});

describe('DrizzleResilienceStore writes', () => {
  const cfg = { threshold: 3, cooldownMs: 1000 };
  const open = () => {
    const sqlite = new Database(':memory:');
    const writes = () => sqlite.prepare('SELECT total_changes() AS n').get() as { n: number };
    return { sqlite, writes, db: drizzle(sqlite, { schema: resilienceSchema }) };
  };

  it('can be built before its table exists', async () => {
    const { sqlite, db } = open();
    const store = new DrizzleResilienceStore(db);
    sqlite.exec(CIRCUITS_DDL);
    expect((await store.admit('k', cfg)).allow).toBe(true);
  });

  it('writes nothing for healthy calls or while the circuit is open', async () => {
    const { sqlite, writes, db } = open();
    sqlite.exec(CIRCUITS_DDL);
    const store = new DrizzleResilienceStore(db, { clock: new FakeClock() });
    for (let i = 0; i < 5; i++) {
      const a = await store.admit('k', cfg);
      expect(await store.record('k', cfg, true, a.probe)).toBe('closed');
    }
    expect(writes().n).toBe(0);
    for (let i = 0; i < 3; i++) await store.record('k', cfg, false, false);
    expect(writes().n).toBe(3);
    for (let i = 0; i < 5; i++) expect((await store.admit('k', cfg)).allow).toBe(false);
    expect(writes().n).toBe(3);
    expect(await store.record('k', cfg, true, false)).toBe('closed');
    expect(writes().n).toBe(4);
  });
});
