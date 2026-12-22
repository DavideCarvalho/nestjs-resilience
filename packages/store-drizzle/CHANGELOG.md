# @dudousxd/nestjs-resilience-store-drizzle

## 1.0.1

### Patch Changes

- ffcdbbc: Fewer database statements per circuit breaker call, with the same guarantees. On Postgres (TypeORM, MikroORM, Prisma) a recorded failure is one atomic statement instead of a five-statement transaction, and a half-open probe takes 3 statements instead of 11. The Drizzle store no longer writes to SQLite on healthy or rejected calls, and prepares its statements once. On Redis a healthy call or a rejected one takes 1 command instead of 2. A custom `SqlDriver` keeps today's statements until it implements the new optional `returning()`.

## 1.0.0

### Major Changes

- 188d6db: Refresh dependencies to their latest versions and promote every package still at 0.x to 1.0.0.

## 0.2.1

### Patch Changes

- 7863c0d: Deprecated: use NestJS's own [`@nestjs/resilience`](https://docs.nestjs.com/reliability/resilience). This is the last release; it carries only the deprecation notice and the migration guide. The distributed circuit-breaker state (the store packages) has no official equivalent: the official breaker keeps its state in each process.

## 0.2.0

### Minor Changes

- 1e7b629: Initial release: a Drizzle (SQLite / better-sqlite3) ResilienceStore for @dudousxd/nestjs-resilience. Circuit state persists in a single `resilience_circuits` table; each admit/record runs in a synchronous transaction reusing core's shared state machine. Validated against the core ResilienceStore contract suite.
