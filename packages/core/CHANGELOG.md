# @dudousxd/nestjs-resilience

## 1.0.1

### Patch Changes

- ffcdbbc: Fewer database statements per circuit breaker call, with the same guarantees. On Postgres (TypeORM, MikroORM, Prisma) a recorded failure is one atomic statement instead of a five-statement transaction, and a half-open probe takes 3 statements instead of 11. The Drizzle store no longer writes to SQLite on healthy or rejected calls, and prepares its statements once. On Redis a healthy call or a rejected one takes 1 command instead of 2. A custom `SqlDriver` keeps today's statements until it implements the new optional `returning()`.

## 1.0.0

### Major Changes

- 188d6db: Refresh dependencies to their latest versions and promote every package still at 0.x to 1.0.0.

## 0.3.6

### Patch Changes

- 7863c0d: Deprecated: use NestJS's own [`@nestjs/resilience`](https://docs.nestjs.com/reliability/resilience). This is the last release; it carries only the deprecation notice and the migration guide. The distributed circuit-breaker state (the store packages) has no official equivalent: the official breaker keeps its state in each process.

## 0.3.5

### Patch Changes

- aad0fb6: Keep healthy circuits off the lock. The SQL store now answers `admit` from a plain read unless the decision changes the circuit (open to half-open, or granting a probe), and records a non-probe success as one conditional `UPDATE` that writes nothing when the circuit is already closed with no failures; failures and probe outcomes still run under `SELECT … FOR UPDATE`. A wrapped call on a closed circuit drops from two locking transactions (ten round trips) to two plain statements. `SqlDriver` gains an optional `run()` for that non-transactional write (falls back to a one-statement transaction when absent). The Redis record script skips its `HSET` when the circuit is already clean. `delay()` on both clocks removes its abort listener when the delay elapses, so `retry` no longer leaves one listener per attempt on the caller's signal.

## 0.3.4

### Patch Changes

- ddf851d: Correct the exponential backoff jitter comment: the spread is equal jitter, not full jitter

## 0.3.3

### Patch Changes

- 648e3b8: Report the right version from `VERSION`

  0.3.2 shipped with `export const VERSION = '0.3.1'` in its build. The release workflow
  handed changesets/action only a `publish` command, so its version step was the default
  `changeset version`, which bumps package.json and stops — while this repo's own `version`
  script chains `scripts/sync-version.mjs` to rewrite the literal that tsc bakes into dist.

  The workflow now runs that script, and `src/sanity.spec.ts` — which compares the two and
  turned master red when they drifted — is green again.

## 0.3.2

### Patch Changes

- 890d708: Adiciona `license`, `description` e `author` ao package.json.

  O pacote estava publicado sem campo `license`, o que legalmente significa
  "todos os direitos reservados" e não MIT — ausência de licença é o oposto de
  permissivo. Isso trava due diligence jurídica de qualquer empresa avaliando o
  ecossistema, e era o único pacote do monorepo sem os campos: os seis
  adapters irmãos já declaravam MIT.

## 0.3.1

### Patch Changes

- 0c51115: Add NestJS 12 to the supported peer range.

  `@nestjs/common` and `@nestjs/core` now peer `^10 || ^11 || ^12`, and the dev/test
  matrix runs on `@nestjs/*@12.0.1`. No source changes were needed — build, typecheck
  and the unit suite pass unchanged on v12.

  The dev dependencies pin `^12.0.1` rather than `^12`: `@nestjs/core@12.0.0` shipped
  with its peer ranges still declaring `@nestjs/common@^11.0.0`, so resolving to
  12.0.0 produces spurious unmet-peer warnings. 12.0.1 corrects them.

## 0.3.0

### Minor Changes

- 2681d46: Drop the dead `'timeout'` and `'retry'` members from the public `ResilienceEventType`
  union — no policy ever emitted them (only `circuit-opened`/`circuit-closed`/`circuit-half-open`/
  `short-circuited` and `failover` are emitted), so the type now reflects reality. `timeout` and
  `retry` remain valid _policy_ names; only the dead event-type members are removed.

  Also sync the exported `VERSION` const with `package.json` (was stale at `0.1.0`). A new
  `scripts/sync-version.mjs` is chained into the `version` (`changeset version`) script so future
  release bumps keep `src/index.ts` and `package.json` in lockstep; it also doubles as a `--check`
  drift guard.

### Patch Changes

- 6c6b859: Ship TanStack Intent agent skills (SKILL.md) inside the package.

## 0.2.0

### Minor Changes

- 49d731b: Initial release: composable resilience policies (timeout, retry, circuit-breaker, failover) with a programmatic API, NestJS decorators + explorer, an injectable ResilienceService, a pluggable ResilienceStore (in-memory in core), and optional diagnostics/context/event-emitter integration. The store-contract test suite (`runResilienceStoreContract`) for adapter authors is exposed under the `@dudousxd/nestjs-resilience/testing` subpath to keep the main barrel production-safe (no vitest import).
- 20479f6: Add an optional @nestjs/event-emitter mirror: pass an EventEmitter2-style `eventEmitter` to `ResilienceModule` (or use the exported `eventEmitterSink`/`combineSinks`) to receive resilience events as `resilience.<type>` (e.g. `resilience.circuit.opened`) alongside the diagnostics channel. Core does not import @nestjs/event-emitter — the emitter is structurally typed.
