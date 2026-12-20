---
title: "Thin TypeScript client and CLI"
labels: [type:feature, area:client]
milestone: "M1: Week-1 MVP"
---
A small client (`claim`, `heartbeat`, `release`, `withLease(key, fn)`) plus a CLI, for scripts, CI jobs and the demo.

- `withLease` heartbeats in the background, releases in `finally`, and exposes the fencing token.
- Automatic nonces with safe retry on network errors.
- `alm claim migrations --ttl 10m -- npm run migrate` wraps a command in a lease.
- Lives in `src/client/` (library `client.ts`, CLI logic `cli.ts`, Node entry `bin.ts`). Documented in `docs/client.md`.
- Authenticates with the workspace agent token (issue 4). The client never sends an agent id.
- `path:` keys (issue 5) pass through unchanged. `pathKey()` only adds the prefix.
- `withLease` aborts the callback's signal and rejects with `LeaseLostError` when a heartbeat shows the lease is gone. `waitMs` retries a conflict with a fresh nonce.
- The CLI sets `ALM_FENCING_TOKEN`, `ALM_LEASE_ID` and `ALM_RESOURCE_KEY` for the wrapped command and exits with its code (3: not granted, 4: lease lost).
- Handles the limits from issue 11: on 429 it waits for Retry-After (capped) and retries with the same nonce, and a 429 on a heartbeat is not a lost lease within the TTL. 400 `invalid_input` and 413 are typed errors and never retried. The CLI exits 5 when rate limited.
