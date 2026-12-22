# Next major: success fast path for the SQL stores

Branch `perf/next-major`, on top of `perf/2026-12`. Base below is `perf/2026-12`, so this shows only what
the breaking change adds. Same script and setup as [results.md](./results.md) (`--rounds 5 --calls 100`).

| Store | Scenario | commands, base | commands, branch | time ms, base | time ms, branch | time |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| TypeORM (Postgres) | healthy call | 2 | 1 | 0.70 [0.35-0.84] | 0.48 [0.18-0.83] | -32% |
| MikroORM (Postgres) | healthy call | 2 | 1 | 0.53 [0.26-0.59] | 0.22 [0.14-0.49] | -58% |
| Redis | healthy call | 1 | 1 | 0.09 [0.06-0.14] | 0.10 [0.05-0.21] | 17% |
| Drizzle (SQLite file) | healthy call | 2 | 2 | 0.01 [0.01-0.01] | 0.01 [0.01-0.01] | 16% |
| Prisma (Postgres) | healthy call | 2 | 1 | 0.88 [0.45-1.50] | 0.28 [0.12-0.70] | -69% |

Commands are exact server-side counts. Times are medians [min-max] with overlapping ranges on a busy shared
machine: they show no reliable speedup on local containers. What is established is one round trip fewer per
healthy call on TypeORM, MikroORM and Prisma. The other scenarios run the same number of commands as the base;
the Redis and Drizzle stores do not change here.

## What breaks

`SqlResilienceStore` and its adapters get `successFastPath`, **on by default**, as the Redis store already has.
A success is not written when the store's latest `admit` for the key read a clean circuit and the store has
sent no failure since. The visible difference is one race: a success in flight while another instance records
failures, or opens the circuit, no longer resets them or closes it.

- `admit` still reads the database on every call, so an open circuit is seen on the next call.
- Failures and probe outcomes are always written.
- The store keeps one small entry in memory per key, with no eviction.

## Migration

Pass `successFastPath: false` to keep today's behavior. With it off, 27,720 random operations matched the
`master` build exactly. PR #51 proposes making the same option opt-in for Redis; if that is the preferred
default, this change can ship in 1.x as an opt-in option.
