---
title: "Instrument the pilot success metrics"
labels: [type:feature, area:client, priority:P1, lane:south, gate:partner-required]
milestone: "M4: Design-partner readiness"
---
The pilot is judged on the validation criteria and kill signals in the memo. They need numbers.

**Do**
- An `alm metrics` command (or a documented ledger query) reporting per workspace and week: claims, conflicts refused, takeovers (server-probed vs client-asserted), merge checks blocked, escalations, agents active.
- Map each to the validation criteria and kill signals in `docs/memo.md` section 8.

**Acceptance**
- Run against staging, it prints every metric for a week of canary and test traffic.
- `docs/pilot/` names each metric and its target.

**Gate:** F - required before design partners.

**Depends on:** #81. Effort: 1 day.

**Related:** #84, #24.

Source: design-partner readiness audit (2026-12-21), workstream S8.
