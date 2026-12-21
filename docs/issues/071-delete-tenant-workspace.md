---
title: "Delete a tenant or workspace, with verification"
labels: [type:security, area:do, priority:P0, lane:west, gate:partner-required]
milestone: "M4: Design-partner readiness"
---
There is no way to delete a workspace or a tenant. A tenant must be able to remove its data, and the operator must be able to prove it is gone.

**Do**
- `DELETE` workspace (tenant admin): Coordinator purge RPC (`deleteAlarm`, `storage.deleteAll`), registry record removed, tenant event.
- `DELETE` tenant: all workspaces, installations and credentials, plus a tombstone event.
- Registry methods for GitHub installation deleted and pending created events, for the GitHub lifecycle issue #76.

**Acceptance**
- After delete, workspace tokens give 401, the Coordinator reports zero rows, and no registry record remains.
- Docs state that deletion is final after the 30-day point-in-time recovery window.

**Gate:** E - required before design partners.

**Depends on:** #70. Effort: 3 days.

**Related:** #49, #76, #78.

Part of #49.

Source: design-partner readiness audit (2026-12-21), workstream W3.
