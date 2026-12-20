---
title: "validateFence matches the exact key only"
labels: [type:bug, area:core]
milestone: "M1: Week-1 MVP"
---
`CoordinationEngine.validateFence(key, fencingToken)` looks live leases up with `leasesForKey(key)`, an exact key match. With path resources (#5) the lease that protects a write is usually on a covering key: an agent holds `path:src/api/` with token 42 and writes `src/api/user.ts`. `validateFence("path:src/api/user.ts", 42)` returns false. A downstream system that checks the file it writes rejects the current holder, and one that checks the lease key has to be told that key some other way.

Also:
- It does not say whose lease matched, so a caller cannot tell its own valid token from another agent's.
- No HTTP route or MCP tool exposes it, so downstream systems cannot call it at all today.

**Do**
- For a `path:` key, accept a token when a live lease with that token covers the written path. `coversPath` in `src/core/paths.ts` (added for #7) does this for a literal file path. For a directory or glob being written, require the lease to cover all of it (pattern containment), or refuse such keys with a clear error.
- Return which lease matched (key, agent, token), not just a boolean.
- Expose it as a read route (for example `POST fence {key, fencingToken}`) and an MCP tool, and document it under invariant 5 in `docs/design.md`.
- Tests over both stores, including a takeover that makes the old token stale.

The merge check (#7) does not depend on this: an `ALM-Fence:` line names the lease's own key, and the check compares it exactly.
