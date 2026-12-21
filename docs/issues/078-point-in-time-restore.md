---
title: "Point-in-time restore and operator runbooks"
labels: [type:feature, area:do, priority:P1, lane:east, gate:partner-required]
milestone: "M4: Design-partner readiness"
---
The 30-day recovery window is only useful if the operator can use it. Build the restore and write down the operating procedures.

**Do**
- An operator-only restore of one workspace using the Durable Object bookmark APIs.
- Runbooks in `docs/runbooks/` for restore, secret rotation (operator, webhook, App key), suspension and agent revocation.

**Acceptance**
- A staging drill restores a corrupted workspace to T-10 minutes, with the time recorded.
- The runbooks exist.

**Gate:** C - required before design partners.

**Depends on:** #75, #71. Effort: 2.5 days.

**Related:** #49, #84.

Source: design-partner readiness audit (2026-12-21), workstream E4.
