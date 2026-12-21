---
title: "Delete a tenant or workspace, with verification"
labels: [type:security, area:do, priority:P0, lane:west, gate:partner-required]
milestone: "M4: Design-partner readiness"
---
There is no way to delete a workspace or a tenant. A tenant must be able to remove its data, and the operator must be able to prove it is gone.

**Do**
- `DELETE` workspace (tenant admin, current credential): Coordinator purge RPC (`deleteAlarm`, `storage.deleteAll`), registry record removed, tenant event.
- `DELETE` tenant (tenant admin with its current credential, or the operator, since tenant lifecycle stays with the operator; the event names the actor): all workspaces, installations and credentials, leaving only a tombstone event with no secrets.
- Registry methods for GitHub installation deleted and pending created events, for the GitHub lifecycle issue #76 (no webhook wiring here).
- Deletion is idempotent and safe to retry after a failure part way: the record is marked deleting first, the Coordinator is purged before the record is removed, and the same request finishes the job. The `default` tenant is never deleted through these routes.

**Acceptance**
- After delete, workspace tokens and the tenant credential give 401, the Coordinator reports zero rows, and no registry record remains.
- The name can be created again as a fresh, empty workspace or tenant.
- Docs state that deletion is final after the 30-day point-in-time recovery window.

**Gate:** E - required before design partners.

**Depends on:** #70. Effort: 3 days.

**Related:** #49, #76, #78.

Part of #49.

Source: design-partner readiness audit (2026-12-21), workstream W3.
