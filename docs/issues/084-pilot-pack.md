---
title: "Pilot pack: agreement, scope and limits, support, privacy notice, DPA, data inventory"
labels: [type:docs, priority:P1, lane:south, gate:partner-required]
milestone: "M4: Design-partner readiness"
---
A design partner needs to know what is stored, who can see it, and what we promise.

**Do**
- `docs/pilot/`: a short design-partner agreement that includes the tenant credential recovery policy.
- A scope and limitations statement naming platform-level operator access and MCP's advisory behaviour.
- Support and incident escalation.
- `data-inventory.md`: every stored table and log, from the audit.
- A privacy notice and pilot DPA built from the inventory, stating the 30-day recovery window and log retention.
- A 10-minute demo script.

**Acceptance**
- Each document exists.
- The privacy notice matches the inventory line by line.
- Counsel review is tracked in #88.

**Gate:** E and F - required before design partners.

**Depends on:** #83, #71. Effort: 2.5 days.

**Related:** #78, #79, #88.

Source: design-partner readiness audit (2026-12-21), workstream S5.
