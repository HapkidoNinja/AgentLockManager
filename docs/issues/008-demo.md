---
title: "Demo: three agents on two machines"
labels: [type:docs, area:demo]
milestone: "M1: Week-1 MVP"
---
A recorded demo (about 3 minutes) that shows what local tools can't do.

**Script** (runbook: `docs/demo.md`)
1. Two agents on a laptop and one on a second machine share one workspace, through the deployed Worker.
2. Ordered claims, and an agent that tries to take a lower-ranked resource is refused (deadlock avoided).
3. Overlapping path keys conflict (a directory lease blocks a glob under it); a waiting claim gets the file when the holder releases.
4. Fencing: after a lease lapses and the resource is granted again, the old token is refused (`alm fence`, #44, over `POST fence`, #36; MCP `validate_fence` gives the same answer).
5. Kill one agent: its lease expires on the alarm and another agent gets it with a higher token.
6. Takeover of a hung agent's lease: refused while the heartbeat is fresh or without the probe, granted after; the taker holds nothing, so ranking cannot refuse it. Then, holding the taken lease, the taker is refused a takeover of a lower-ranked stale lease with `rank_violation` (#34).
7. A PR touching a leased path is blocked by the merge check, naming the holder, and passes after the release.

**Deliverables**
- A reproducible harness in `examples/demo/`: PowerShell setup (mints the admin token, registers the agents with `meta.github`; the operator secret comes from a prompt or environment variable and is never stored or printed), per-agent windows, and a driver for the crash and ledger checks.
- The runbook `docs/demo.md`, with each beat's commands, what the dashboard shows, and a ledger excerpt.
- Tests: `tests/demo.test.ts` and `tests/runtime-operator/demo.test.ts` (all six beats against the real Worker).
- The video: recorded by the owner from the runbook.

**Not in scope**: showing the holder's ETA to a waiter. The CLI and MCP tools take no ETA yet (issue 014).
