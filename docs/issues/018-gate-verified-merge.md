---
title: "Merge check verifies a green gate result for the exact SHA"
labels: [type:feature, area:github]
milestone: "M2: v1.1"
---
Extend the merge check (issue 007): before merge, require a recorded `gate_result` (tests and lint passed) for the PR's exact head SHA, written by the agent or CI while holding the relevant leases.

- New ledger event `gate_result` (added to the closed vocabulary).
- A stale result (different SHA) fails the check.

**Scope as built**
- `POST gates {sha, status: pending|passed|failed, detail?}`, agent token only (MCP `record_gate`, client `recordGate`). One result per (commit, agent), server-stamped, with a `gate_result` ledger row in the same transaction. At most 1,000 kept per workspace.
- Workspace setting `mergeGate`: `off` (default, so existing installs are unchanged) or `required` (`POST settings`, admin or operator).
- A result counts for a change when its recognised agent recorded it, or an agent an admin registered with `meta.gate: "ci"`. Other agents' results are ignored; revoked recorders stop counting.
- The check reports `passed`, `failed`, `pending`, `missing`, or `stale` (the agent's latest result is for another commit). With `required`, only `passed` lets the change merge.
- "While holding the relevant leases" is enforced at merge: the lease check still fails on any other agent's lease over a changed file. The engine does not know a commit's files when the gate is recorded.
- No new GitHub App permission or event: results come through the Agent Lock Manager API.
