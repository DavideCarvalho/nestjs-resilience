---
"@dudousxd/nestjs-resilience": patch
"@dudousxd/nestjs-resilience-store-drizzle": patch
"@dudousxd/nestjs-resilience-store-mikro-orm": patch
"@dudousxd/nestjs-resilience-store-prisma": patch
"@dudousxd/nestjs-resilience-store-redis": patch
"@dudousxd/nestjs-resilience-store-typeorm": patch
---

Fewer database statements per circuit breaker call, with the same guarantees. On Postgres (TypeORM, MikroORM, Prisma) a recorded failure is one atomic statement instead of a five-statement transaction, and a half-open probe takes 3 statements instead of 11. The Drizzle store no longer writes to SQLite on healthy or rejected calls, and prepares its statements once. On Redis a half-open probe takes 6 commands instead of 8. A custom `SqlDriver` keeps today's statements until it implements the new optional `returning()`.
