---
title: "Deferred P2 items from the readiness audit"
labels: [type:chore, priority:P2, gate:not-required]
milestone: "M2: v1.1"
---
**Gate:** none - not required for design partners.

Items the audit found but that no design partner needs to start. Each becomes its own issue when it is scheduled.

**Checklist**
- [ ] Data export (`GET` export of ledger, tokens without hashes, agents, settings).
- [ ] Per-tenant repository-to-workspace mapping.
- [ ] Per-agent key scopes.
- [ ] Per-workspace maximum lease TTL.
- [ ] `requireServerProbe` for takeovers.
- [ ] Billing.

**Depends on:** none.

**Related:** #49, #50.

Source: design-partner readiness audit (2026-12-21), workstream P2 backlog.
