# @dudousxd/nestjs-resilience-store-redis

## 1.0.0

### Major Changes

- 188d6db: Refresh dependencies to their latest versions and promote every package still at 0.x to 1.0.0.

## 0.3.0

### Minor Changes

- d72498d: Cut the Redis commands per circuit-breaker call. The `cbAdmit` and `cbRecord` scripts now read the circuit hash with one `HMGET` instead of up to three `HGET`s, and a new `successFastPath` option (default `true`) skips the `record` script for a success when the store's latest `admit` saw a clean closed circuit. A healthy call goes from 8 commands to 2 (4 with `successFastPath: false`). Failures and half-open probe outcomes are always recorded, and `admit` still reads Redis on every call.

## 0.2.3

### Patch Changes

- 7863c0d: Deprecated: use NestJS's own [`@nestjs/resilience`](https://docs.nestjs.com/reliability/resilience). This is the last release; it carries only the deprecation notice and the migration guide. The distributed circuit-breaker state (the store packages) has no official equivalent: the official breaker keeps its state in each process.

## 0.2.2

### Patch Changes

- aad0fb6: Keep healthy circuits off the lock. The SQL store now answers `admit` from a plain read unless the decision changes the circuit (open to half-open, or granting a probe), and records a non-probe success as one conditional `UPDATE` that writes nothing when the circuit is already closed with no failures; failures and probe outcomes still run under `SELECT … FOR UPDATE`. A wrapped call on a closed circuit drops from two locking transactions (ten round trips) to two plain statements. `SqlDriver` gains an optional `run()` for that non-transactional write (falls back to a one-statement transaction when absent). The Redis record script skips its `HSET` when the circuit is already clean. `delay()` on both clocks removes its abort listener when the delay elapses, so `retry` no longer leaves one listener per attempt on the caller's signal.

## 0.2.1

### Patch Changes

- 6c6b859: Ship TanStack Intent agent skills (SKILL.md) inside the package.

## 0.2.0

### Minor Changes

- 248d896: Initial release: a distributed Redis-backed ResilienceStore for @dudousxd/nestjs-resilience. Circuit-breaker state (status, failure count, open-until, in-flight probes) is shared fleet-wide in a Redis hash, with `admit` and `record` implemented as atomic Lua scripts (exactly-one half-open probe, no lost updates). Validated against the core ResilienceStore contract suite over real Redis via testcontainers.
