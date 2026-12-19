---
title: "Merge check verifies a green gate result for the exact SHA"
labels: [type:feature, area:github]
milestone: "M2: v1.1"
---
Extend the merge check (issue 007): before merge, require a recorded `gate_result` (tests and lint passed) for the PR's exact head SHA, written by the agent or CI while holding the relevant leases.

- New ledger event `gate_result` (added to the closed vocabulary).
- A stale result (different SHA) fails the check.
