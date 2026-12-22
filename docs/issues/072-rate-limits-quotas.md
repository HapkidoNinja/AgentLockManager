---
title: "Pre-auth and per-tenant rate limits, and per-tenant quotas"
labels: [type:security, area:worker, priority:P1, lane:west, gate:partner-required]
milestone: "M4: Design-partner readiness"
---
A flood against one tenant shares the Worker and the registry with every other tenant. Add limits before any registry call, and per-tenant quotas.

**Do**
- A Workers Rate Limiting binding keyed by client IP before any registry call, and by tenant after resolve.
- Cache a positive resolve for at most 5 s (document the lag for suspension and rotation).
- A per-tenant limits record (workspaces, agents per workspace, requests per minute, watches), enforced with 429 `tenant_limit`.

**Acceptance**
- 2,000 req/s of garbage bearers against tenant A keeps tenant B's claim p95 within 20% of baseline, and attackers get 429.
- Tests at each quota.

**As built**
- `watches` is per workspace (`watchesPerWorkspace`): each workspace's Durable Object keeps its own, and a total would need a call across them on every delivery. At the limit a new pull request is refused, not the oldest dropped, whether a delivery or the resync of #76 found it.
- `requestsPerMinute` uses the binding's `delta`: one binding, with a cost per request that depends on the tenant's limit. Like the binding, it is approximate and per Cloudflare location.
- Signed GitHub deliveries count against neither rate: they are verified before the registry is asked, and all tenants' come from the same few addresses.
- Cache lag: at most 5 s, for a tenant credential replaced through the recovery code and for changed limits. Revoked workspace tokens, suspension and deletion take effect at once, because the workspace itself refuses.
- The p95 line is measured on staging (`docs/operations.md`, "The flood drill"). The tests simulate the flood and count what reaches the registry.

**Gate:** A - required before design partners.

**Depends on:** #71, and #75's staging environment (rebase on its `wrangler.jsonc`). Effort: 3 days.

**Related:** #49.

Part of #49.

Source: design-partner readiness audit (2026-12-21), workstream W4.
