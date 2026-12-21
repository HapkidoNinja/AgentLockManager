---
title: "Tenant security webhook and a required reason on operator actions"
labels: [type:security, area:worker, priority:P1, lane:west, gate:partner-required]
milestone: "M4: Design-partner readiness"
---
A tenant learns about operator actions only by reading its events. It should be told, and the operator must say why.

**Do**
- An HMAC-signed tenant webhook (like probes) for operator actions, credential events and suspension.
- Operator calls require a reason that is written into the event.

**Acceptance**
- The webhook fires within 60 s of each operator action.
- An operator call without a reason gives 400.

**Gate:** A - required before design partners.

**Depends on:** #73. Effort: 2 days.

**Related:** #49, #56.

Part of #49.

Source: design-partner readiness audit (2026-12-21), workstream W6.
