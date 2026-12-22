import { describe, expect, it, vi } from 'vitest';
import { RedisResilienceStore } from './redis.store';

// Minimal fake: only the methods snapshot() and defineCommand touch.
function fakeRedis(hmgetReply: (string | null)[]) {
  return {
    defineCommand: vi.fn(),
    cbAdmit: vi.fn(),
    cbRecord: vi.fn(),
    hmget: vi.fn(async (..._args: unknown[]) => hmgetReply),
  };
}

describe('RedisResilienceStore.snapshot', () => {
  it('returns the closed default for a never-seen key (no openUntil field)', async () => {
    const redis = fakeRedis([null, null, null]);
    const store = new RedisResilienceStore(redis as never, {
      keyPrefix: 'p:',
      successFastPath: true,
    });
    const snap = await store.snapshot('k');
    expect(snap).toEqual({ status: 'closed', failures: 0 });
    expect(snap.openUntil).toBeUndefined();
    // applied the prefix
    expect(redis.hmget).toHaveBeenCalledWith('p:k', 'status', 'failures', 'openUntil');
  });

  it('parses an open snapshot with failures and openUntil', async () => {
    const redis = fakeRedis(['open', '3', '5000']);
    const store = new RedisResilienceStore(redis as never, { successFastPath: true });
    expect(await store.snapshot('k')).toEqual({ status: 'open', failures: 3, openUntil: 5000 });
  });

  it('omits openUntil when it is 0', async () => {
    const redis = fakeRedis(['closed', '0', '0']);
    const store = new RedisResilienceStore(redis as never, { successFastPath: true });
    expect(await store.snapshot('k')).toEqual({ status: 'closed', failures: 0 });
  });
});

describe('RedisResilienceStore success fast path', () => {
  const cfg = { threshold: 3, cooldownMs: 1000 };

  type Hash = [status: string | null, failures: string | null, openUntil: string | null, null];
  const clean: Hash = [null, null, null, null];
  const dirty: Hash = ['closed', '1', '0', null];

  /** Answer the i-th `admit` read, in whatever order the test needs. */
  function reply(redis: ReturnType<typeof deferredRedis>, i: number, value: Hash): void {
    const resolve = redis.reads[i];
    if (!resolve) throw new Error(`HMGET call ${i} was not made`);
    resolve(value);
  }

  function deferredRedis() {
    const reads: Array<(reply: Hash) => void> = [];
    return {
      reads,
      defineCommand: vi.fn(),
      cbAdmit: vi.fn(),
      cbRecord: vi.fn(async () => 'closed'),
      hmget: vi.fn(() => new Promise<Hash>((resolve) => reads.push(resolve))),
    };
  }

  it('skips the record round-trip for a success after a clean admit', async () => {
    const redis = deferredRedis();
    const store = new RedisResilienceStore(redis as never, { successFastPath: true });
    const p = store.admit('k', cfg);
    reply(redis, 0, clean);
    await p;
    expect(await store.record('k', cfg, true, false)).toBe('closed');
    expect(redis.cbRecord).not.toHaveBeenCalled();
  });

  it('always sends failures, probe outcomes, and successes after a dirty admit', async () => {
    const redis = deferredRedis();
    const store = new RedisResilienceStore(redis as never, { successFastPath: true });
    const p = store.admit('k', cfg);
    reply(redis, 0, clean);
    await p;
    await store.record('k', cfg, false, false);
    await store.record('k', cfg, true, true);
    // the failure cleared the local clean mark, so this success goes to Redis too
    await store.record('k', cfg, true, false);
    expect(redis.cbRecord).toHaveBeenCalledTimes(3);
    const later = store.admit('k', cfg);
    reply(redis, 1, dirty);
    await later;
    await store.record('k', cfg, true, false);
    expect(redis.cbRecord).toHaveBeenCalledTimes(4);
  });

  it('an admit in flight when a failure is sent cannot mark the circuit clean', async () => {
    const redis = deferredRedis();
    const store = new RedisResilienceStore(redis as never, { successFastPath: true });
    const stale = store.admit('k', cfg); // read by Redis before the failure below lands
    await store.record('k', cfg, false, false);
    reply(redis, 0, clean);
    await stale;
    await store.record('k', cfg, true, false);
    expect(redis.cbRecord).toHaveBeenCalledTimes(2);
  });

  it('an older admit reply does not overwrite a newer one', async () => {
    const redis = deferredRedis();
    const store = new RedisResilienceStore(redis as never, { successFastPath: true });
    const older = store.admit('k', cfg);
    const newer = store.admit('k', cfg);
    reply(redis, 1, dirty);
    await newer;
    reply(redis, 0, clean);
    await older;
    await store.record('k', cfg, true, false);
    expect(redis.cbRecord).toHaveBeenCalledTimes(1);
  });

  it('sends every outcome when successFastPath is false', async () => {
    const redis = deferredRedis();
    const store = new RedisResilienceStore(redis as never, { successFastPath: false });
    const p = store.admit('k', cfg);
    reply(redis, 0, clean);
    await p;
    await store.record('k', cfg, true, false);
    expect(redis.cbRecord).toHaveBeenCalledTimes(1);
  });

  it('sends every outcome by default: the fast path is opt-in', async () => {
    const redis = deferredRedis();
    const store = new RedisResilienceStore(redis as never);
    const p = store.admit('k', cfg);
    reply(redis, 0, [1, 0, 'closed', 1]);
    await p;
    await store.record('k', cfg, true, false);
    expect(redis.cbRecord).toHaveBeenCalledTimes(1);
  });
});

describe('RedisResilienceStore admit', () => {
  const cfg = { threshold: 3, cooldownMs: 1000 };
  const client = (hash: (string | null)[], extra = {}) => ({
    ...fakeRedis(hash),
    defineCommand: vi.fn(),
    cbAdmit: vi.fn(async () => [1, 1, 'half-open', 0]),
    ...extra,
  });
  const clock = { now: () => 5000 } as never;

  it('answers from one read unless admitting changes the circuit', async () => {
    const closed = client([null, null, null, null]);
    const cooling = client(['open', '3', '5001', '0']);
    const full = client(['half-open', '3', '4000', '1']);
    const admit = (redis: unknown) =>
      new RedisResilienceStore(redis as never, { clock }).admit('k', cfg);
    expect(await admit(closed)).toEqual({ allow: true, probe: false, status: 'closed' });
    expect(await admit(cooling)).toEqual({ allow: false, probe: false, status: 'open' });
    expect(await admit(full)).toEqual({ allow: false, probe: false, status: 'half-open' });
    for (const redis of [closed, cooling, full]) expect(redis.cbAdmit).not.toHaveBeenCalled();

    const cooled = client(['open', '3', '5000', '0']);
    expect(await admit(cooled)).toEqual({ allow: true, probe: true, status: 'half-open' });
    expect(cooled.cbAdmit).toHaveBeenCalledTimes(1);
  });

  it('always runs the script on a cluster that reads from replicas', async () => {
    const make = (options: object) =>
      client([null, null, null, null], { isCluster: true, options });
    const [replicas, primary] = [make({ scaleReads: 'slave' }), make({ scaleReads: 'master' })];
    for (const redis of [replicas, primary]) {
      await new RedisResilienceStore(redis as never, { clock }).admit('k', cfg);
    }
    expect(replicas.hmget).not.toHaveBeenCalled();
    expect(replicas.cbAdmit).toHaveBeenCalledTimes(1);
    expect(primary.cbAdmit).not.toHaveBeenCalled();
  });
});
