---
title: "Thin TypeScript client and CLI"
labels: [type:feature, area:client]
milestone: "M1: Week-1 MVP"
---
A small client (`claim`, `heartbeat`, `release`, `withLease(key, fn)`) plus a CLI, for scripts, CI jobs and the demo.

- `withLease` heartbeats in the background, releases in `finally`, and exposes the fencing token.
- Automatic nonces with safe retry on network errors.
- `alm claim migrations --ttl 10m -- npm run migrate` wraps a command in a lease.
