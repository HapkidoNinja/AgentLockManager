# Design

## Model

- **Workspace**: the unit of coordination, usually one repository or team. One Durable Object per workspace means every request for that workspace runs through a single, serialized authority, from any machine.
- **Resource**: anything agents contend for, identified by a `key` and given a numeric `rank`. Resources may allow `exclusive` and/or `shared` modes.
- **Agent**: a registered participant. Today identified by an id the service issues; per-agent credentials are planned (issue 004).
- **Lease**: a time-bounded hold on a resource, with a heartbeat, a TTL, an optional ETA and purpose, and a fencing token.
- **Ledger**: an append-only log of every transition.

## Invariants

1. **The lock is the safety property.** Messages, notifications and dashboards are liveness hints only. Correctness never depends on a message being delivered or read.
2. **Deadlock freedom by ordering.** Resources are totally ordered by `(rank, key)`. A claim succeeds only if the requested resource is strictly after every live lease the agent holds. An agent that needs a lower resource must release first. With a total order, no cycle of waiters can form.
3. **Leases expire.** A lease is live while `heartbeatAt + ttlMs > now`. A lapsed lease never blocks anyone, even before the alarm sweeps it.
4. **Takeover requires two independent signals:** the heartbeat is older than `staleFactor × heartbeatInterval` (default 3 × 60 s), *and* a probe confirms the resource is free. A stale heartbeat alone may just mean a slow network; a free-looking resource alone may just mean the holder hasn't written yet.
5. **Fencing.** Every grant or takeover issues a strictly increasing fencing token. Downstream systems should reject writes with an older token (`validateFence`).
6. **One clock.** All times come from the service.
7. **Transactional ledger.** A state change and its ledger entry are written in the same transaction (`transactionSync` in the Durable Object). The engine rejects ledger events outside `LEDGER_EVENTS`.
8. **Idempotent mutations.** `claim` and `takeover` require a nonce. The first result is stored, and a retry with the same `(agentId, nonce)` returns it unchanged.
9. **Coordination text is data.** Purposes, names and notes from one agent are shown to others, never executed or followed as instructions.

## Architecture

```
agent (MCP / HTTP) ──▶ Worker (auth, routing) ──▶ Durable Object per workspace
                                                   ├─ CoordinationEngine (rules)
                                                   ├─ SqlStore (SQLite, transactionSync)
                                                   └─ alarm → expireStale() → re-arm
```

The engine is runtime-agnostic and tested with an in-memory store. The Durable Object is a thin adapter.

## Known limitations (v0.1)

- `probeConfirmedFree` is asserted by the client. Server-side probes are issue 016.
- A single shared API token. Per-workspace and per-agent credentials are issue 004.
- Conflicts are reported, not queued: callers retry. A fair queue is issue 013.
- The SQLite store is exercised by a local `wrangler dev` smoke test, but there are no automated runtime tests yet (issue 001).
- The nonce table and ledger grow without bound (issue 020).
