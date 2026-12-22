# @dudousxd/nestjs-resilience-store-mikro-orm

## 1.0.1

### Patch Changes

- ffcdbbc: Fewer database statements per circuit breaker call, with the same guarantees. On Postgres (TypeORM, MikroORM, Prisma) a recorded failure is one atomic statement instead of a five-statement transaction, and a half-open probe takes 3 statements instead of 11. The Drizzle store no longer writes to SQLite on healthy or rejected calls, and prepares its statements once. On Redis a healthy call or a rejected one takes 1 command instead of 2. A custom `SqlDriver` keeps today's statements until it implements the new optional `returning()`.

## 1.0.0

### Major Changes

- 188d6db: Refresh dependencies to their latest versions and promote every package still at 0.x to 1.0.0.

## 0.2.2

### Patch Changes

- 7863c0d: Deprecated: use NestJS's own [`@nestjs/resilience`](https://docs.nestjs.com/reliability/resilience). This is the last release; it carries only the deprecation notice and the migration guide. The distributed circuit-breaker state (the store packages) has no official equivalent: the official breaker keeps its state in each process.

## 0.2.1

### Patch Changes

- aad0fb6: Keep healthy circuits off the lock. The SQL store now answers `admit` from a plain read unless the decision changes the circuit (open to half-open, or granting a probe), and records a non-probe success as one conditional `UPDATE` that writes nothing when the circuit is already closed with no failures; failures and probe outcomes still run under `SELECT … FOR UPDATE`. A wrapped call on a closed circuit drops from two locking transactions (ten round trips) to two plain statements. `SqlDriver` gains an optional `run()` for that non-transactional write (falls back to a one-statement transaction when absent). The Redis record script skips its `HSET` when the circuit is already clean. `delay()` on both clocks removes its abort listener when the delay elapses, so `retry` no longer leaves one listener per attempt on the caller's signal.

## 0.2.0

### Minor Changes

- 897f0a9: Initial release: a MikroORM (Postgres) ResilienceStore for @dudousxd/nestjs-resilience. Mutations run inside a single MikroORM transaction with atomic SELECT FOR UPDATE, reuses core's shared state machine, contract-validated over real Postgres via testcontainers.
