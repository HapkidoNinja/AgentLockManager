---
title: "Red-team authorization test suite"
labels: [type:test, area:worker, priority:P1, lane:south, gate:partner-required]
milestone: "M4: Design-partner readiness"
---
Isolation is only as good as the tests that attack it. Build a suite that tries every credential on every route.

**Do**
- `tests/redteam/` only: every route by method by credential, including expired tokens and enrollment codes.
- Duplicate and mixed-case `x-alm-*` headers.
- Workspace names `.` and `..`.
- Hosted-mode and open-mode-off matrices.

**Acceptance**
The suite runs in CI and fails if any cell grants access it should not.

**Gate:** A - required before design partners.

**Depends on:** #69, #70, #71, #72, #73. Effort: 2 days.

**Related:** #49.

Source: design-partner readiness audit (2026-12-21), workstream S6.
