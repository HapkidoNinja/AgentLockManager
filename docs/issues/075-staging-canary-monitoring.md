---
title: "Staging environment, canary and correctness monitoring"
labels: [type:feature, area:worker, priority:P1, lane:east, gate:partner-required]
milestone: "M4: Design-partner readiness"
---
There is no staging environment and nothing watches the hosted service. Add both, and a check of the invariants.

**Do**
- A wrangler `staging` env.
- A 5-minute cron canary in a canary tenant (claim, fence, release, registry path).
- Availability and latency in Workers Analytics Engine, and an alert webhook.
- A read-only `GET state/verify` that checks invariants: fencing tokens rise strictly, no overlapping live exclusive leases, ledger sequence gaps explained.
- Structured `security_event` and `ops_event` logs, with every layer-2 tenant refusal as a `security_event`.

**Acceptance**
- Stopping the target alerts within 10 minutes.
- A seeded corrupt state fails verify and alerts.
- A forced mis-stamped request emits one `security_event`.

**Gate:** C - required before design partners.

**Depends on:** #69 merged (shared `src/index.ts`). The staging Worker and its secrets come from #88. Effort: 3.5 days.

**Related:** #49, #72.

Source: design-partner readiness audit (2026-12-21), workstream E1.
