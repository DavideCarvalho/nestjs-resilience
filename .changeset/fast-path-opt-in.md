---
"@dudousxd/nestjs-resilience-store-redis": minor
---

`successFastPath` is now opt-in (default `false`): every outcome is sent to Redis, as before 0.3.0, so a success in flight while another instance opens the circuit closes it again. A healthy call then costs 3 Redis commands. Pass `successFastPath: true` to keep skipping the `record` round-trip on clean successes (1 command per healthy call).
