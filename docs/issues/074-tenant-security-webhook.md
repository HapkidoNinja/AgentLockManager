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

**Scope as built** (rules in [design.md](../design.md#security-webhook))
- The webhook is the tenant administrator's to set, never the operator's. The `default` tenant has none.
- A reason is required for: create, new enrollment code, suspend, resume, limits, bind, unbind, restore, and deletion by the operator. Not for finishing an interrupted restore (its reason is recorded), nor for operator calls inside the `default` tenant's workspaces.
- This breaks operator calls written before it: they answer 400 until they send a `reason`.

**Gate:** A - required before design partners.

**Depends on:** #73. Effort: 2 days.

**Related:** #49, #56.

Part of #49.

Source: design-partner readiness audit (2026-12-21), workstream W6.
