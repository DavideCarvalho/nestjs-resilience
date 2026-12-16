# @dudousxd/nestjs-resilience-telescope

## 1.0.0

### Major Changes

- 188d6db: Refresh dependencies to their latest versions and promote every package still at 0.x to 1.0.0.

## 0.2.3

### Patch Changes

- 7863c0d: Deprecated: use NestJS's own [`@nestjs/resilience`](https://docs.nestjs.com/reliability/resilience). This is the last release; it carries only the deprecation notice and the migration guide. The distributed circuit-breaker state (the store packages) has no official equivalent: the official breaker keeps its state in each process.

## 0.2.2

### Patch Changes

- fix(deps): update dependency @dudousxd/nestjs-diagnostics to ^0.7.1 (#38)

## 0.2.1

### Patch Changes

- 468bbd6: Metadata: package description no longer lists the removed `timeout`/`retry` events (only circuit-breaker / failover are recorded).

## 0.2.0

### Minor Changes

- 308b0db: Add the Telescope extension package: a `ResilienceWatcher` that records `aviary:resilience:*`
  diagnostics events as `resilience` entries, plus `nestjsResilienceTelescope()` contributing the
  navigable entry type and a Resilience overview dashboard (open circuits, failovers, most-tripped
  circuits, recent transitions).

### Patch Changes

- 6c6b859: Ship TanStack Intent agent skills (SKILL.md) inside the package.
- ee6a78e: Drop dead `timeout`/`retry` members from the telescope `ResilienceEventType` union and remove `timeout` from `FAILED_EVENTS`. No resilience policy emits those events, so the watcher never received them — this aligns the telescope integration with the core package, which dropped the same dead event types. The `event` field stays typed as `string`, so unknown future events are still tolerated.
