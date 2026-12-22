import { describe, expect, it } from 'vitest';
import { FakeClock } from '../clock';
import { type SqlDriver, SqlResilienceStore, type SqlTx } from './sql';
import { runResilienceStoreContract } from './store-contract';
import type { BreakerConfig } from './types';

interface Row {
  status: string;
  failures: number;
  open_until: number;
  probes: number;
}

/**
 * In-memory stand-in for a relational driver that understands exactly the breaker's statements.
 * Transactions are serialised (modelling the row lock), every statement yields to the event loop so
 * concurrent callers interleave, and each round trip, transaction and row write is counted.
 */
class FakeSqlDriver implements SqlDriver {
  readonly placeholders = 'numbered' as const;
  readonly rows = new Map<string, Row>();
  transactions = 0;
  roundTrips = 0;
  rowWrites = 0;
  private lock: Promise<void> = Promise.resolve();
  run?: (sql: string, params: unknown[]) => Promise<void>;
  returning?: (sql: string, params: unknown[]) => Promise<unknown[]>;

  constructor(withRun = true, withReturning = false) {
    if (withReturning) this.returning = (sql, params) => this.execute(sql, params);
    if (withRun) {
      this.run = async (sql, params) => {
        await this.execute(sql, params);
      };
    }
  }

  async transaction<R>(body: (tx: SqlTx) => Promise<R>): Promise<R> {
    const prev = this.lock;
    let release!: () => void;
    this.lock = new Promise((r) => {
      release = r;
    });
    await prev;
    this.transactions += 1;
    try {
      return await body({
        run: async (sql, params) => {
          await this.execute(sql, params);
        },
        all: (sql, params) => this.execute(sql, params),
      });
    } finally {
      release();
    }
  }

  read(sql: string, params: unknown[]): Promise<unknown[]> {
    return this.execute(sql, params);
  }

  async exec(): Promise<void> {}

  private async execute(sql: string, params: unknown[]): Promise<unknown[]> {
    await new Promise((r) => setImmediate(r));
    this.roundTrips += 1;
    const text = sql.trim();
    if (text.includes('DO UPDATE') || text.includes('RETURNING')) return this.atomic(text, params);
    if (text.startsWith('INSERT')) {
      const key = params[0] as string;
      if (!this.rows.has(key)) {
        this.rows.set(key, { status: 'closed', failures: 0, open_until: 0, probes: 0 });
        this.rowWrites += 1;
      }
      return [];
    }
    if (text.startsWith('SELECT')) {
      const row = this.rows.get(params[0] as string);
      return row ? [{ ...row }] : [];
    }
    if (text.includes("status = 'closed'")) {
      const row = this.rows.get(params[0] as string);
      if (row && (row.status !== 'closed' || row.failures !== 0 || row.open_until !== 0)) {
        Object.assign(row, { status: 'closed', failures: 0, open_until: 0 });
        this.rowWrites += 1;
      }
      return [];
    }
    const [status, failures, open_until, probes, key] = params as [
      string,
      number,
      number,
      number,
      string,
    ];
    const row = this.rows.get(key);
    if (row) {
      Object.assign(row, { status, failures, open_until, probes });
      this.rowWrites += 1;
    }
    return [];
  }

  /** The single-statement writes: each one runs to completion, like a statement on a locked row. */
  private atomic(text: string, params: unknown[]): unknown[] {
    const key = params[0] as string;
    const row = this.rows.get(key);
    if (text.startsWith('UPDATE')) {
      const [, now, max] = params as [string, number, number];
      if (row?.status === 'open' && row.open_until <= now && max > 0) row.probes = 1;
      else if (row?.status === 'half-open' && row.probes < max) row.probes += 1;
      else return [];
      row.status = 'half-open';
    } else if (text.includes('RETURNING')) {
      const [, status, open_until, threshold, openUntil] = params as [
        string,
        string,
        number,
        number,
        number,
      ];
      if (!row) this.rows.set(key, { status, failures: 1, open_until, probes: 0 });
      else {
        const halfOpen = row.status === 'half-open';
        if (!halfOpen) row.failures += 1;
        if (halfOpen || row.failures >= threshold) {
          Object.assign(row, { status: 'open', open_until: openUntil });
        }
      }
    } else {
      const status = text.includes("SET status = 'closed'") ? 'closed' : 'open';
      const failures = status === 'closed' ? 0 : (row?.failures ?? 0);
      const probes = Math.max(0, (row?.probes ?? 0) - 1);
      this.rows.set(key, { status, failures, open_until: params[1] as number, probes });
    }
    this.rowWrites += 1;
    return [{ status: this.rows.get(key)?.status }];
  }

  reset(): void {
    this.transactions = 0;
    this.roundTrips = 0;
    this.rowWrites = 0;
  }
}

const cfg: BreakerConfig = { threshold: 3, cooldownMs: 1000 };

runResilienceStoreContract(
  'SqlResilienceStore',
  (clock) => new SqlResilienceStore(new FakeSqlDriver(), { clock }),
);

runResilienceStoreContract(
  'SqlResilienceStore (driver without run)',
  (clock) => new SqlResilienceStore(new FakeSqlDriver(false), { clock }),
);

runResilienceStoreContract(
  'SqlResilienceStore (driver with returning)',
  (clock) => new SqlResilienceStore(new FakeSqlDriver(true, true), { clock }),
);

runResilienceStoreContract(
  'SqlResilienceStore (successFastPath off)',
  (clock) =>
    new SqlResilienceStore(new FakeSqlDriver(true, true), { clock, successFastPath: false }),
);

describe('SqlResilienceStore success fast path', () => {
  const fleet = () => {
    const driver = new FakeSqlDriver(true, true);
    const make = () => new SqlResilienceStore(driver, { clock: new FakeClock() });
    return { driver, a: make(), b: make() };
  };

  it('a success after a local failure is written and resets the count', async () => {
    const { a } = fleet();
    await a.admit('k', cfg);
    await a.record('k', cfg, false, false);
    await a.record('k', cfg, true, false);
    expect(await a.snapshot('k')).toEqual({ status: 'closed', failures: 0 });
  });

  it('a read in flight when a failure is sent cannot mark the circuit clean', async () => {
    const { a } = fleet();
    const stale = a.admit('k', cfg);
    const failure = a.record('k', cfg, false, false);
    await Promise.all([stale, failure]);
    await a.record('k', cfg, true, false);
    expect(await a.snapshot('k')).toEqual({ status: 'closed', failures: 0 });
  });

  it('a success in flight does not close a circuit another instance opened', async () => {
    const { a, b } = fleet();
    await a.admit('k', cfg);
    for (let i = 0; i < 3; i++) await b.record('k', cfg, false, false);
    expect(await a.record('k', cfg, true, false)).toBe('closed');
    expect((await a.snapshot('k')).status).toBe('open');
    expect((await a.admit('k', cfg)).allow).toBe(false);
  });

  it('a success that follows an admit which saw failures resets them', async () => {
    const { a, b } = fleet();
    await b.record('k', cfg, false, false);
    await a.admit('k', cfg);
    await a.record('k', cfg, true, false);
    expect((await b.snapshot('k')).failures).toBe(0);
  });
});

describe('SqlResilienceStore with a driver that has returning()', () => {
  const setup = () => {
    const clock = new FakeClock();
    const driver = new FakeSqlDriver(true, true);
    return { clock, driver, store: new SqlResilienceStore(driver, { clock }) };
  };

  it('records a failure with one statement and no transaction', async () => {
    const { driver, store } = setup();
    expect(await store.record('k', cfg, false, false)).toBe('closed');
    expect(await store.record('k', cfg, false, false)).toBe('closed');
    expect(await store.record('k', cfg, false, false)).toBe('open');
    expect(driver.transactions).toBe(0);
    expect(driver.roundTrips).toBe(3);
  });

  it('grants and settles a probe without a transaction', async () => {
    const { clock, driver, store } = setup();
    for (let i = 0; i < 3; i++) await store.record('k', cfg, false, false);
    clock.advance(1000);
    driver.reset();
    expect(await store.admit('k', cfg)).toEqual({ allow: true, probe: true, status: 'half-open' });
    expect(await store.record('k', cfg, false, true)).toBe('open');
    expect(driver.transactions).toBe(0);
    expect(driver.roundTrips).toBe(3);
    expect(driver.rows.get('k')).toEqual({
      status: 'open',
      failures: 3,
      open_until: 2000,
      probes: 0,
    });
  });

  it('a caller that loses the race for the probe is rejected from a second read', async () => {
    const { clock, driver, store } = setup();
    for (let i = 0; i < 3; i++) await store.record('k', cfg, false, false);
    clock.advance(1000);
    driver.reset();
    const [a, b] = await Promise.all([store.admit('k', cfg), store.admit('k', cfg)]);
    expect([a.probe, b.probe].sort()).toEqual([false, true]);
    expect([a, b].find((x) => !x.probe)).toEqual({
      allow: false,
      probe: false,
      status: 'half-open',
    });
    expect(driver.transactions).toBe(0);
  });

  it('honours limits a database integer cannot hold', async () => {
    const { store } = setup();
    const never = { threshold: Number.POSITIVE_INFINITY, cooldownMs: 1000 };
    for (let i = 0; i < 5; i++) expect(await store.record('k', never, false, false)).toBe('closed');
    const fraction = { threshold: 5.5, cooldownMs: 1000 };
    expect(await store.record('k', fraction, false, false)).toBe('open');
  });

  it('with halfOpenMax 0 no probe is ever granted', async () => {
    const { clock, store } = setup();
    const none = { ...cfg, halfOpenMax: 0 };
    for (let i = 0; i < 3; i++) await store.record('k', none, false, false);
    clock.advance(1000);
    expect(await store.admit('k', none)).toEqual({
      allow: false,
      probe: false,
      status: 'half-open',
    });
  });
});

describe('SqlResilienceStore round trips', () => {
  it('a successful call on a closed circuit takes no transaction and writes nothing', async () => {
    const driver = new FakeSqlDriver();
    const store = new SqlResilienceStore(driver, { clock: new FakeClock() });
    for (let i = 0; i < 5; i++) {
      const a = await store.admit('k', cfg);
      expect(a).toEqual({ allow: true, probe: false, status: 'closed' });
      expect(await store.record('k', cfg, true, a.probe)).toBe('closed');
    }
    expect(driver.transactions).toBe(0);
    expect(driver.roundTrips).toBe(5);
    expect(driver.rowWrites).toBe(0);
  });

  it('falls back to a one-statement transaction when the driver has no run()', async () => {
    const driver = new FakeSqlDriver(false);
    const store = new SqlResilienceStore(driver, {
      clock: new FakeClock(),
      successFastPath: false,
    });
    await store.admit('k', cfg);
    await store.record('k', cfg, true, false);
    expect(driver.transactions).toBe(1);
    expect(driver.roundTrips).toBe(2);
    expect(driver.rowWrites).toBe(0);
  });

  it('a success after failures writes the reset once', async () => {
    const driver = new FakeSqlDriver();
    const store = new SqlResilienceStore(driver, { clock: new FakeClock() });
    await store.record('k', cfg, false, false);
    driver.reset();
    await store.record('k', cfg, true, false);
    await store.record('k', cfg, true, false);
    expect(driver.transactions).toBe(0);
    expect(driver.rowWrites).toBe(1);
    expect(driver.rows.get('k')).toMatchObject({ status: 'closed', failures: 0 });
  });

  it('short-circuits an open circuit from a plain read', async () => {
    const driver = new FakeSqlDriver();
    const store = new SqlResilienceStore(driver, { clock: new FakeClock() });
    for (let i = 0; i < 3; i++) await store.record('k', cfg, false, false);
    driver.reset();
    expect((await store.admit('k', cfg)).allow).toBe(false);
    expect(driver.transactions).toBe(0);
    expect(driver.roundTrips).toBe(1);
  });

  it('records a failure and grants a probe under the row lock', async () => {
    const clock = new FakeClock();
    const driver = new FakeSqlDriver();
    const store = new SqlResilienceStore(driver, { clock });
    await store.record('k', cfg, false, false);
    expect(driver.transactions).toBe(1);
    for (let i = 0; i < 2; i++) await store.record('k', cfg, false, false);
    clock.advance(1000);
    driver.reset();
    expect(await store.admit('k', cfg)).toEqual({ allow: true, probe: true, status: 'half-open' });
    expect(driver.transactions).toBe(1);
  });
});
