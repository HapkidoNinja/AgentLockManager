---
title: "Runtime tests for SqlStore and the Coordinator Durable Object"
labels: [type:test, area:do]
milestone: "M1: Week-1 MVP"
---
The engine has unit tests over `MemoryStore`. `SqlStore` and the `Coordinator` routes have only been smoke-tested by hand under `wrangler dev`.

**Do**
- Add `@cloudflare/vitest-plugin` (the renamed `@cloudflare/vitest-pool-workers`, which supports Vitest 5) and a second Vitest project for runtime tests.
- Run the engine test suite against `SqlStore`, sharing cases with the memory tests.
- Route tests: every endpoint, validation errors, unknown routes, auth on and off.
- Transaction test: a thrown error inside `transactionSync` leaves no lease and no ledger row.

**Done when** CI runs both suites and they pass.
