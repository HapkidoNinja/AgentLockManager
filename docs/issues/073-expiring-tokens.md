---
title: "Expiring workspace tokens"
labels: [type:security, area:core, priority:P1, lane:west, gate:partner-required]
milestone: "M4: Design-partner readiness"
---
Workspace tokens never expire. Add an optional expiry and make live sockets honour it.

**Do**
- Optional `expiresAt` on workspace tokens, with an agent default of 90 days. Dashboard sockets re-check it.
- This is an engine change: hold the engine lock, with no other engine change in flight.

**Acceptance**
An expired token gives 401 on every route and closes live sockets with 1008.

**Gate:** A - required before design partners.

**Depends on:** #72. Effort: 2 days.

**Related:** #49, #77.

Part of #49.

Source: design-partner readiness audit (2026-12-21), workstream W5.
