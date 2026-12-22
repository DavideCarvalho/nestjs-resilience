import type {
  Admission,
  BreakerConfig,
  CircuitSnapshot,
  CircuitState,
  CircuitStatus,
  Clock,
  ResilienceStore,
} from '@dudousxd/nestjs-resilience';
import {
  computeAdmit,
  computeRecord,
  INITIAL_CIRCUIT_STATE,
  systemClock,
} from '@dudousxd/nestjs-resilience';
import { eq, sql } from 'drizzle-orm';
import type { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import { circuits, type resilienceSchema } from './schema';

export interface DrizzleResilienceStoreOptions {
  clock?: Clock;
}

type DB = BetterSQLite3Database<typeof resilienceSchema>;

function sameState(a: CircuitState, b: CircuitState): boolean {
  return (
    a.status === b.status &&
    a.failures === b.failures &&
    a.openUntil === b.openUntil &&
    a.probes === b.probes
  );
}

/** Built once per store: Drizzle otherwise rebuilds the SQL and re-prepares it on every call. */
function prepareStatements(db: DB) {
  return {
    load: db
      .select()
      .from(circuits)
      .where(eq(circuits.key, sql.placeholder('key')))
      .prepare(),
    persist: db
      .insert(circuits)
      .values({
        key: sql.placeholder('key'),
        status: sql.placeholder('status'),
        failures: sql.placeholder('failures'),
        openUntil: sql.placeholder('openUntil'),
        probes: sql.placeholder('probes'),
      })
      .onConflictDoUpdate({
        target: circuits.key,
        set: {
          status: sql`excluded.status`,
          failures: sql`excluded.failures`,
          openUntil: sql`excluded.open_until`,
          probes: sql`excluded.probes`,
        },
      })
      .prepare(),
  };
}

export class DrizzleResilienceStore implements ResilienceStore {
  private readonly clock: Clock;
  private prepared: ReturnType<typeof prepareStatements> | undefined;

  constructor(
    private readonly db: DB,
    opts: DrizzleResilienceStoreOptions = {},
  ) {
    this.clock = opts.clock ?? systemClock;
  }

  /** Prepared on first use, so the store can be built before its table exists. */
  private get statements() {
    this.prepared ??= prepareStatements(this.db);
    return this.prepared;
  }

  private load(key: string): CircuitState {
    const row = this.statements.load.get({ key });
    if (!row) return { ...INITIAL_CIRCUIT_STATE };
    return {
      status: row.status as CircuitStatus,
      failures: row.failures,
      openUntil: row.openUntil,
      probes: row.probes,
    };
  }

  private persist(key: string, s: CircuitState): void {
    this.statements.persist.run({ key, ...s });
  }

  /**
   * Answered from a plain read whenever admitting changes nothing (closed, still cooling down, or
   * every probe slot taken), so a healthy circuit is never written. A transition is decided again
   * inside a write transaction.
   */
  async admit(key: string, cfg: BreakerConfig): Promise<Admission> {
    const prev = this.load(key);
    const read = computeAdmit(prev, cfg, this.clock.now());
    if (sameState(prev, read.state)) return read.admission;
    // better-sqlite3 is synchronous: this transaction runs to completion atomically.
    return this.db.transaction((): Admission => {
      const { state, admission } = computeAdmit(this.load(key), cfg, this.clock.now());
      this.persist(key, state);
      return admission;
    });
  }

  async record(
    key: string,
    cfg: BreakerConfig,
    ok: boolean,
    probe: boolean,
  ): Promise<CircuitStatus> {
    if (ok && !probe) {
      // A success on a circuit that is already clean changes nothing: skip the write.
      const { status, failures, openUntil } = this.load(key);
      if (status === 'closed' && failures === 0 && openUntil === 0) return 'closed';
    }
    return this.db.transaction((): CircuitStatus => {
      const { state, status } = computeRecord(this.load(key), cfg, ok, probe, this.clock.now());
      this.persist(key, state);
      return status;
    });
  }

  async snapshot(key: string): Promise<CircuitSnapshot> {
    const s = this.load(key);
    return {
      status: s.status,
      failures: s.failures,
      ...(s.openUntil ? { openUntil: s.openUntil } : {}),
    };
  }
}
