---
title: "Takeover does not check ranking"
labels: [type:bug, area:core]
milestone: "M1: Week-1 MVP"
---
`claim` enforces ranked acquisition: the requested resource must lie entirely after every live lease the agent holds (design invariant 2). `takeover` does not. `decideTakeover` in `src/core/engine.ts` checks only the stale heartbeat and the probe, then hands the lease to the taker whatever it already holds.

**Why it matters**: deadlock freedom rests on every agent acquiring in `(rank, key)` order. A taker holding `db:schema` (rank 20) can take over a stale lease on `migrations` (rank 10). It then holds resources out of order, and a cycle of waiters is possible again. It can wait for a resource above `db:schema` while holding `migrations`, which the holder of that higher resource may be waiting for.

**Do**
- In `decideTakeover`, apply the same span check as `decideClaim`: the taken-over lease's span must lie wholly after the spans of the taker's other live leases (`wholeBefore`, path keys included). Only the lease being taken over is left out, so a taker that already holds the same key in another lease is refused too. Lapsed leases of the taker do not count (invariant 3).
- Check ranking before the heartbeat and the probe, as a claim checks ranking before conflicts, so an out-of-order taker is never told to wait and retry.
- Deny with a new reason, `rank_violation`, carrying `requested` and `highestHeld` like a claim's `rank_violation`. Log it as `takeover_denied` (detail `rank_violation: holds <key>@<rank>`), and store the result under the nonce like every other outcome.
- Tests over MemoryStore and SqlStore (`tests/engine.suite.ts`): ordinary keys, path keys, and a taker that holds nothing. A runtime test through the Worker covers the ledger, the dashboard stream and the alarm. A merge check test covers a takeover moving the lease to the new holder, and a refused one changing nothing.
- Update invariant 2 in `docs/design.md` to say it covers takeover, and the MCP `takeover` tool description. The dashboard marks a refused takeover as a rank violation, as it does a refused claim.
