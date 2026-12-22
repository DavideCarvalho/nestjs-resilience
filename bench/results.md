# Benchmark results: circuit breaker stores (2026-12)

Current major (1.x), no breaking change. Base is `5271139` (`master`), branch is `perf/2026-12`.
Setup and commands to reproduce are at the top of [bench-stores.mjs](./bench-stores.mjs); this run used
`--rounds 5 --calls 100`, Node 24.22.2, Postgres 16, Redis 7, and a client generated with Prisma 6.

"Commands" are counted on the server and are exact: SQL statements including BEGIN and COMMIT (`pg_stat_statements`), Redis commands including those inside scripts (`INFO commandstats`), and SQLite statements. A "call" is `admit` plus `record`. Time is wall clock per call (per burst for the last scenario of each store), median [min-max] of 5 interleaved rounds against local containers on a busy shared machine.

**The times are noisy.** Rejected Postgres calls run the same single SELECT on both sides and still differ by 32% to 120%. Read the time column only where the ranges are apart: healthy and rejected calls on SQLite, and (narrowly for TypeORM) 40 failures at once on TypeORM and MikroORM.

| Store | Scenario | commands, base | commands, branch | time ms, base | time ms, branch | time |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| TypeORM (Postgres) | healthy call | 2 | 2 | 0.49 [0.29-1.06] | 0.62 [0.36-0.87] | 27% |
| TypeORM (Postgres) | failing call | 6 | 2 | 2.45 [1.97-3.51] | 2.06 [1.84-5.56] | -16% |
| TypeORM (Postgres) | open, call rejected | 1 | 1 | 0.12 [0.11-0.19] | 0.27 [0.11-0.42] | 120% |
| TypeORM (Postgres) | half-open probe that fails | 11 | 3 | 4.58 [3.81-6.47] | 3.82 [3.02-5.30] | -17% |
| TypeORM (Postgres) | 40 failures recorded at once, one key | 200 | 40 | 80.37 [68.16-155.65] | 54.42 [43.27-70.32] | -32% |
| MikroORM (Postgres) | healthy call | 2 | 2 | 0.53 [0.40-0.69] | 0.52 [0.45-0.84] | -2% |
| MikroORM (Postgres) | failing call | 6 | 2 | 2.94 [2.00-3.12] | 2.20 [1.71-5.22] | -25% |
| MikroORM (Postgres) | open, call rejected | 1 | 1 | 0.16 [0.12-0.25] | 0.24 [0.15-0.39] | 48% |
| MikroORM (Postgres) | half-open probe that fails | 11 | 3 | 5.41 [3.79-10.80] | 3.92 [3.25-5.61] | -28% |
| MikroORM (Postgres) | 40 failures recorded at once, one key | 200 | 40 | 101.34 [79.47-144.63] | 50.63 [41.54-65.62] | -50% |
| Redis | healthy call | 2 | 1 | 0.17 [0.09-0.18] | 0.08 [0.06-0.15] | -55% |
| Redis | failing call | 5 | 4 | 0.22 [0.11-0.42] | 0.19 [0.15-0.35] | -13% |
| Redis | open, call rejected | 2 | 1 | 0.13 [0.06-0.21] | 0.17 [0.10-0.31] | 30% |
| Redis | half-open probe that fails | 8 | 7 | 0.31 [0.14-0.58] | 0.21 [0.19-0.43] | -31% |
| Redis | 40 failures recorded at once, one key | 120 | 120 | 1.27 [0.95-1.57] | 1.08 [0.65-1.66] | -15% |
| Drizzle (SQLite file) | healthy call | 8 | 2 | 0.52 [0.40-0.57] | 0.01 [0.01-0.02] | -98% |
| Drizzle (SQLite file) | failing call | 8 | 5 | 12.99 [9.32-20.39] | 9.14 [6.96-14.43] | -30% |
| Drizzle (SQLite file) | open, call rejected | 4 | 1 | 0.17 [0.13-0.18] | 0.01 [0.01-0.02] | -95% |
| Drizzle (SQLite file) | half-open probe that fails | 8 | 9 | 26.70 [13.61-34.50] | 22.82 [13.21-26.15] | -15% |
| Drizzle (SQLite file) | 40 failures recorded at once, one key | 160 | 160 | 397.41 [279.27-551.43] | 430.35 [284.58-570.89] | 8% |
| Prisma (Postgres) | healthy call | 2 | 2 | 1.43 [0.55-1.65] | 1.00 [0.34-2.42] | -30% |
| Prisma (Postgres) | failing call | 6 | 2 | 6.08 [2.94-8.35] | 2.80 [2.11-6.26] | -54% |
| Prisma (Postgres) | open, call rejected | 1 | 1 | 0.46 [0.21-0.83] | 0.61 [0.19-1.06] | 32% |
| Prisma (Postgres) | half-open probe that fails | 11 | 3 | 10.37 [7.16-14.99] | 5.49 [3.59-12.62] | -47% |
| Prisma (Postgres) | 40 failures recorded at once, one key | 200 | 40 | 112.66 [82.74-134.60] | 58.77 [45.84-121.01] | -48% |

## What changed

- **Postgres (TypeORM, MikroORM, Prisma).** Recording a failure was BEGIN, INSERT, SELECT FOR UPDATE, UPDATE,
  COMMIT, holding the row lock across the round trips. It is now one upsert the database computes on the row
  it locks. Granting a probe is one conditional UPDATE and settling it one upsert.
- **Drizzle (SQLite).** Every healthy or rejected call used to write the row in a transaction. Those calls now
  only read, and statements are prepared once per store.
- **Redis.** `admit` is one HMGET and runs its script only when it would change the circuit. A Cluster that
  reads from replicas (`scaleReads`) always runs the script, so a lagging replica never decides.

## What did not improve

- Healthy and rejected calls on Postgres: already 2 and 1 statements. One statement per healthy call needs a
  change of behavior, which is on `perf/next-major`.
- A half-open probe on SQLite takes one more statement (8 -> 9): a read before the transaction.
- 40 failures at once on Redis and SQLite: the same number of commands.

## How the semantics were checked

27,720 random operations (thresholds, cooldowns and `halfOpenMax` including 0, fractions and Infinity) gave the
same return values and the same stored row on the old and new builds, on all five stores. Under concurrency,
40 simultaneous failures were all counted and 40 simultaneous admits granted exactly `halfOpenMax` probes, 15
times per store. On Postgres, old and new instances sharing a row also counted every failure and granted one probe.
