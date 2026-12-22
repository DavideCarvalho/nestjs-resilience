import { type Clock, systemClock } from '../clock';
import {
  type CircuitState,
  computeAdmit,
  computeRecord,
  INITIAL_CIRCUIT_STATE,
} from './state-machine';
import type { ResilienceStore } from './store';
import { SuccessFastPath } from './success-fast-path';
import type { Admission, BreakerConfig, CircuitSnapshot, CircuitStatus } from './types';

/**
 * Parameter placeholder dialect.
 * - `numbered`: Postgres-style `$1, $2, …` (TypeORM, Prisma).
 * - `positional`: `?` (MikroORM and most other drivers).
 */
export type SqlPlaceholderStyle = 'numbered' | 'positional';

/** DDL — idempotent, safe to run on every startup. Placeholder-free, so identical across dialects. */
export const CIRCUITS_DDL = `
CREATE TABLE IF NOT EXISTS resilience_circuits (
  key        TEXT PRIMARY KEY,
  status     TEXT    NOT NULL DEFAULT 'closed',
  failures   INTEGER NOT NULL DEFAULT 0,
  open_until BIGINT  NOT NULL DEFAULT 0,
  probes     INTEGER NOT NULL DEFAULT 0
);`;

interface SqlStatements {
  insertInitial: string;
  selectForUpdate: string;
  selectPlain: string;
  updateState: string;
  closeIfDirty: string;
  recordFailure: CompiledSql;
  settleProbeOk: CompiledSql;
  settleProbeFailed: CompiledSql;
  takeProbe: CompiledSql;
}

/** A statement whose values may repeat, with the parameter order its dialect needs. */
interface CompiledSql {
  text: string;
  bind(...values: unknown[]): unknown[];
}

/** Compile `{1}`, `{2}`, … into `$1`, `$2`, … or into `?` with the values repeated in order. */
function compile(style: SqlPlaceholderStyle, template: string): CompiledSql {
  if (style === 'numbered') {
    return { text: template.replace(/\{(\d+)\}/g, '$$$1'), bind: (...values) => values };
  }
  const order: number[] = [];
  const text = template.replace(/\{(\d+)\}/g, (_, n: string) => {
    order.push(Number(n) - 1);
    return '?';
  });
  return { text, bind: (...values) => order.map((i) => values[i]) };
}

/**
 * Settle a probe: give its slot back and leave the circuit `closed` or `open`. Parameters: key,
 * open_until. A missing row starts from a fresh circuit, like the locked cycle.
 */
function settleProbe(status: 'closed' | 'open', failures: string): string {
  return `
INSERT INTO resilience_circuits (key, status, failures, open_until, probes)
VALUES ({1}, '${status}', 0, CAST({2} AS BIGINT), 0)
ON CONFLICT (key) DO UPDATE
SET status = '${status}', failures = ${failures}, open_until = CAST({2} AS BIGINT),
    probes = CASE WHEN resilience_circuits.probes > 0 THEN resilience_circuits.probes - 1 ELSE 0 END;`;
}

/** Build the statement set for a dialect. Single source of truth for the breaker's SQL. */
function statements(style: SqlPlaceholderStyle): SqlStatements {
  const p = style === 'numbered' ? (n: number) => `$${n}` : () => '?';
  return {
    // Ensure the row exists (no-op if already present).
    insertInitial: `
INSERT INTO resilience_circuits (key, status, failures, open_until, probes)
VALUES (${p(1)}, 'closed', 0, 0, 0)
ON CONFLICT (key) DO NOTHING;`,
    // Pessimistic lock — must run inside the same transaction as insertInitial.
    selectForUpdate: `
SELECT status, failures, open_until, probes
FROM resilience_circuits
WHERE key = ${p(1)}
FOR UPDATE;`,
    // Non-locking read for snapshot().
    selectPlain: `
SELECT status, failures, open_until, probes
FROM resilience_circuits
WHERE key = ${p(1)};`,
    // Persist the new state. Parameters: status, failures, open_until, probes, key.
    updateState: `
UPDATE resilience_circuits
SET status = ${p(1)}, failures = ${p(2)}, open_until = ${p(3)}, probes = ${p(4)}
WHERE key = ${p(5)};`,
    // Close after a success, matching no row when the circuit is already clean (or absent), so the
    // steady closed state is never rewritten. `probes` is left untouched, as in computeRecord.
    closeIfDirty: `
UPDATE resilience_circuits
SET status = 'closed', failures = 0, open_until = 0
WHERE key = ${p(1)} AND (status <> 'closed' OR failures <> 0 OR open_until <> 0);`,
    // computeRecord for a non-probe failure, as one atomic statement. Parameters: key, the status and
    // open_until of a fresh circuit after this failure, the threshold, open_until if this one opens it.
    recordFailure: compile(
      style,
      `
INSERT INTO resilience_circuits AS c (key, status, failures, open_until, probes)
VALUES ({1}, {2}, 1, CAST({3} AS BIGINT), 0)
ON CONFLICT (key) DO UPDATE
SET status = CASE WHEN c.status = 'half-open' OR c.failures + 1 >= CAST({4} AS INTEGER)
      THEN 'open' ELSE c.status END,
    open_until = CASE WHEN c.status = 'half-open' OR c.failures + 1 >= CAST({4} AS INTEGER)
      THEN CAST({5} AS BIGINT) ELSE c.open_until END,
    failures = CASE WHEN c.status = 'half-open' THEN c.failures ELSE c.failures + 1 END
RETURNING status;`,
    ),
    settleProbeOk: compile(style, settleProbe('closed', '0')),
    settleProbeFailed: compile(style, settleProbe('open', 'resilience_circuits.failures')),
    // Take a half-open probe slot, opening the half-open window if the cooldown is over. Matches no row
    // when there is none to take. Parameters: key, now, halfOpenMax.
    takeProbe: compile(
      style,
      `
UPDATE resilience_circuits
SET status = 'half-open', probes = CASE WHEN status = 'open' THEN 1 ELSE probes + 1 END
WHERE key = {1} AND (
  (status = 'open' AND open_until <= CAST({2} AS BIGINT) AND CAST({3} AS INTEGER) > 0)
  OR (status = 'half-open' AND probes < CAST({3} AS INTEGER))
)
RETURNING status;`,
    ),
  };
}

/** Map a raw SQL row (or undefined) to a CircuitState. */
function rowToState(row: Record<string, unknown> | undefined): CircuitState {
  if (!row) return { ...INITIAL_CIRCUIT_STATE };
  return {
    status: row.status as CircuitStatus,
    failures: Number(row.failures),
    openUntil: Number(row.open_until),
    probes: Number(row.probes),
  };
}

function sameState(a: CircuitState, b: CircuitState): boolean {
  return (
    a.status === b.status &&
    a.failures === b.failures &&
    a.openUntil === b.openUntil &&
    a.probes === b.probes
  );
}

const INT4_MAX = 2_147_483_647;

/** The integer `n` for which `count >= n` means `count >= limit`, within the column's range. */
function toInt4(limit: number, ifNaN: number): number {
  return Number.isNaN(limit) ? ifNaN : Math.max(0, Math.min(Math.ceil(limit), INT4_MAX));
}

/** Parameterized statement runner, scoped to a single transaction. */
export interface SqlTx {
  /** Execute a write (INSERT/UPDATE); the result is discarded. */
  run(sql: string, params: unknown[]): Promise<void>;
  /** Execute a read and return the rows. */
  all(sql: string, params: unknown[]): Promise<unknown[]>;
}

/**
 * Minimal per-ORM contract. An adapter supplies only the dialect plus how to run a transaction,
 * a non-transactional read, and a DDL statement — everything else (the load→compute→persist
 * orchestration and the SQL itself) lives in {@link SqlResilienceStore}.
 */
export interface SqlDriver {
  readonly placeholders: SqlPlaceholderStyle;
  /** Run `body` inside one atomic transaction (the breaker relies on `FOR UPDATE` locking within it). */
  transaction<R>(body: (tx: SqlTx) => Promise<R>): Promise<R>;
  /** Non-transactional read, used by `snapshot()` and the lock-free `admit()` path. */
  read(sql: string, params: unknown[]): Promise<unknown[]>;
  /**
   * Non-transactional single-statement write. Optional: without it the statement runs in its own
   * {@link SqlDriver.transaction}.
   */
  run?(sql: string, params: unknown[]): Promise<void>;
  /**
   * Non-transactional single-statement write with a `RETURNING` clause, answering the returned rows.
   * It must reach the primary, never a read replica. Optional: without it, failures, probe grants and
   * probe outcomes use a locked {@link SqlDriver.transaction}.
   */
  returning?(sql: string, params: unknown[]): Promise<unknown[]>;
  /** Run a DDL statement (no parameters). */
  exec(sql: string): Promise<void>;
}

export interface SqlResilienceStoreOptions {
  clock?: Clock;
  /**
   * Skip the `UPDATE` for a success when this store's latest `admit` for the key read a clean circuit
   * (closed, no failures) and this store has not recorded a failure for it since, so a healthy call
   * is one statement. `admit` still reads the database on every call, and failures and probe outcomes
   * are always written. A skipped success does not close a circuit another instance opened while the
   * call was in flight. Keeps one small entry in memory per key, with no eviction: with very many
   * distinct keys, set `false`. Default `true`.
   */
  successFastPath?: boolean;
}

/**
 * SQL-backed {@link ResilienceStore} shared by every relational adapter. Each adapter package is
 * reduced to a tiny {@link SqlDriver}; this class owns the atomic load→compute→persist cycle and
 * the dialect-aware statements, so breaker semantics live in exactly one place.
 */
export class SqlResilienceStore implements ResilienceStore {
  private readonly stmts: SqlStatements;
  private readonly clock: Clock;
  private readonly fastPath: SuccessFastPath | undefined;

  constructor(
    private readonly driver: SqlDriver,
    opts: SqlResilienceStoreOptions = {},
  ) {
    this.stmts = statements(driver.placeholders);
    this.clock = opts.clock ?? systemClock;
    this.fastPath = (opts.successFastPath ?? true) ? new SuccessFastPath() : undefined;
  }

  ensureSchema(): Promise<void> {
    return this.driver.exec(CIRCUITS_DDL);
  }

  /**
   * A closed circuit, an open one still cooling down, or a half-open one with every probe slot taken
   * admits without changing state, so those are answered from a plain read. Only a transition
   * (open → half-open, or granting a probe) writes, with one conditional UPDATE that re-checks the
   * row it locks, which keeps half-open probe admission exclusive. A caller that loses the race reads
   * again; if the row asks for a transition once more, it decides under the row lock.
   */
  async admit(key: string, cfg: BreakerConfig): Promise<Admission> {
    const now = this.clock.now();
    const settled = await this.admitFromRead(key, cfg, now);
    if (settled) return settled;
    if (this.driver.returning) {
      const { takeProbe } = this.stmts;
      // A probe is granted while `probes < max`, so `max` rounds up; `open_until` is an integer.
      const params = takeProbe.bind(key, Math.floor(now), toInt4(cfg.halfOpenMax ?? 1, 0));
      const taken = await this.driver.returning(takeProbe.text, params);
      if (taken.length > 0) return { allow: true, probe: true, status: 'half-open' };
      const again = await this.admitFromRead(key, cfg, now);
      if (again) return again;
    }
    return this.driver.transaction(async (tx): Promise<Admission> => {
      await tx.run(this.stmts.insertInitial, [key]);
      const locked = await tx.all(this.stmts.selectForUpdate, [key]);
      const next = computeAdmit(
        rowToState(locked[0] as Record<string, unknown> | undefined),
        cfg,
        now,
      );
      await tx.run(this.stmts.updateState, [
        next.state.status,
        next.state.failures,
        next.state.openUntil,
        next.state.probes,
        key,
      ]);
      return next.admission;
    });
  }

  /**
   * A non-probe success always lands on closed with no failures whatever the previous state, so it is
   * a single conditional UPDATE that writes nothing when the circuit is already clean. Failures and
   * probe outcomes are one atomic upsert each, computed by the database from the row it locks. A
   * driver without `returning` does both through the locked load→compute→persist cycle.
   */
  async record(
    key: string,
    cfg: BreakerConfig,
    ok: boolean,
    probe: boolean,
  ): Promise<CircuitStatus> {
    if (ok && !probe) {
      if (this.fastPath?.canSkipSuccess(key)) return 'closed';
      await this.runOne(this.stmts.closeIfDirty, [key]);
      return 'closed';
    }
    if (!ok) this.fastPath?.failing(key);
    if (this.driver.returning) {
      const now = this.clock.now();
      if (probe) {
        const settle = ok ? this.stmts.settleProbeOk : this.stmts.settleProbeFailed;
        await this.runOne(settle.text, settle.bind(key, ok ? 0 : now + cfg.cooldownMs));
        return ok ? 'closed' : 'open';
      }
      const { recordFailure } = this.stmts;
      const fresh = computeRecord(INITIAL_CIRCUIT_STATE, cfg, false, false, now).state;
      const params = recordFailure.bind(
        key,
        fresh.status,
        fresh.openUntil,
        toInt4(cfg.threshold, INT4_MAX),
        now + cfg.cooldownMs,
      );
      const rows = await this.driver.returning(recordFailure.text, params);
      return (rows[0] as { status: CircuitStatus }).status;
    }
    return this.driver.transaction(async (tx): Promise<CircuitStatus> => {
      await tx.run(this.stmts.insertInitial, [key]);
      const rows = await tx.all(this.stmts.selectForUpdate, [key]);
      const { state, status } = computeRecord(
        rowToState(rows[0] as Record<string, unknown> | undefined),
        cfg,
        ok,
        probe,
        this.clock.now(),
      );
      await tx.run(this.stmts.updateState, [
        state.status,
        state.failures,
        state.openUntil,
        state.probes,
        key,
      ]);
      return status;
    });
  }

  /** Admit from a plain read, or `undefined` when admitting would change the row. */
  private async admitFromRead(
    key: string,
    cfg: BreakerConfig,
    now: number,
  ): Promise<Admission | undefined> {
    const learn = this.fastPath?.startRead(key);
    const rows = await this.driver.read(this.stmts.selectPlain, [key]);
    const prev = rowToState(rows[0] as Record<string, unknown> | undefined);
    learn?.(prev.status === 'closed' && prev.failures === 0 && prev.openUntil === 0);
    const { state, admission } = computeAdmit(prev, cfg, now);
    return sameState(prev, state) ? admission : undefined;
  }

  private runOne(sql: string, params: unknown[]): Promise<void> {
    if (this.driver.run) return this.driver.run(sql, params);
    return this.driver.transaction((tx) => tx.run(sql, params));
  }

  async snapshot(key: string): Promise<CircuitSnapshot> {
    const rows = await this.driver.read(this.stmts.selectPlain, [key]);
    const s = rowToState(rows[0] as Record<string, unknown> | undefined);
    return {
      status: s.status,
      failures: s.failures,
      ...(s.openUntil ? { openUntil: s.openUntil } : {}),
    };
  }
}
