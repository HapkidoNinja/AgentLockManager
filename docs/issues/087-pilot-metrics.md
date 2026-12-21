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

**Built as**
- `GET metrics` (admin, operator or tenant administrator), `alm metrics` and a dashboard panel. Definitions and targets: `docs/pilot/metrics.md`.
- Merge checks were not in the ledger, so the watcher now writes a `merge_check` row when a commit's verdict changes.
- Counts are rolled into day buckets before retention prunes, so 90 days stay reportable.

**Open:** the acceptance run against staging needs a deployment of this version. Run it as in `docs/pilot/metrics.md` and record the output.

**Depends on:** #81. Effort: 1 day.

**Related:** #84, #24.

Source: design-partner readiness audit (2026-12-21), workstream S8.
