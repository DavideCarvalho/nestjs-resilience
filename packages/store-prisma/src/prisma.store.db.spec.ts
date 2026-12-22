import { FakeClock } from '@dudousxd/nestjs-resilience';
import { runResilienceStoreContract } from '@dudousxd/nestjs-resilience/testing';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PrismaLike } from './prisma.store';
import { PrismaResilienceStore } from './prisma.store';

const skip = !!process.env.SKIP_TESTCONTAINERS;
const suite = skip ? describe.skip : describe;

suite('PrismaResilienceStore (real Postgres)', () => {
  let pg: StartedPostgreSqlContainer;
  let prisma: PrismaLike & { $disconnect(): Promise<void> };
  let n = 0;

  beforeAll(async () => {
    pg = await new PostgreSqlContainer('postgres:16-alpine').start();
    const mod = (await import('../node_modules/.prisma/resilience-client/index.js')) as unknown as {
      PrismaClient: new (opts: unknown) => PrismaLike & { $disconnect(): Promise<void> };
    };
    prisma = new mod.PrismaClient({ datasources: { db: { url: pg.getConnectionUri() } } });
    // Create the table once — idempotent, avoids race with per-store ensureSchema calls.
    await new PrismaResilienceStore(prisma).ensureSchema();
  }, 240_000);

  afterAll(async () => {
    await prisma?.$disconnect();
    await pg?.stop();
  });

  // Unique table-key namespace per makeStore call: the contract reuses key 'k'. We isolate by
  // prefixing the key inside a wrapper store so each case sees a clean circuit on the shared table.
  runResilienceStoreContract('PrismaResilienceStore', (clock) => {
    const prefix = `t${++n}:`;
    const store = new PrismaResilienceStore(prisma, { clock });
    return new Proxy(store, {
      get(target, p) {
        const orig = (target as unknown as Record<string, unknown>)[p as string];
        if (typeof orig === 'function' && (p === 'admit' || p === 'record' || p === 'snapshot')) {
          return (key: string, ...rest: unknown[]) =>
            (orig as (...a: unknown[]) => unknown).call(target, prefix + key, ...rest);
        }
        return orig;
      },
    }) as PrismaResilienceStore;
  });

  it('counts every concurrent failure and grants exactly halfOpenMax probes', async () => {
    const clock = new FakeClock();
    clock.advance(1_700_000_000_000);
    const store = new PrismaResilienceStore(prisma, { clock });
    const cfg = { threshold: 41, cooldownMs: 1000, halfOpenMax: 2 };
    const fail = () => store.record('burst', cfg, false, false);
    await Promise.all(Array.from({ length: 40 }, fail));
    expect(await store.snapshot('burst')).toEqual({ status: 'closed', failures: 40 });
    expect(await fail()).toBe('open');
    clock.advance(1000);
    const admissions = await Promise.all(
      Array.from({ length: 30 }, () => store.admit('burst', cfg)),
    );
    expect(admissions.filter((a) => a.probe)).toHaveLength(2);
    expect(admissions.filter((a) => a.allow)).toHaveLength(2);
    expect(await store.record('burst', cfg, false, true)).toBe('open');
    expect(await store.snapshot('burst')).toMatchObject({ status: 'open', failures: 41 });
    expect(await store.record('burst', cfg, true, true)).toBe('closed');
    expect(await store.snapshot('burst')).toEqual({ status: 'closed', failures: 0 });
  });
});
