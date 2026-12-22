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

**Scope as built**
- `POST /v1/tenants/<t>/workspaces/<ws>/restore`, the operator only: `minutesAgo`, `at` or `undo`, with a `reason`; `resume` finishes an interrupted one. Design: `docs/design.md`, "Restore".
- A restore never reissues a fencing token: the highest one handed out is kept outside the workspace while its storage is replaced. All leases end, and revocations stay.
- The tenant's limits (#72) apply as they are now, and the request counts against them. Dashboard sockets and tickets (#79) from before a restore do not work after it. Merge checks are posted again even if an answer was lost (#107).
- Runbooks also cover `ALERT_WEBHOOK_URL` and safe deploys.
- **Still open:** the staging drill (`docs/runbooks/restore.md`, "Staging drill"), which needs the staging Worker of #88. Cloudflare's restore cannot run locally, so the tests replace those three platform calls.
