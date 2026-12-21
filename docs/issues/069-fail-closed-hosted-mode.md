---
title: "Fail closed without API_TOKEN, and a hosted mode without the default tenant"
labels: [type:security, area:worker, priority:P0, lane:west, gate:partner-required]
milestone: "M4: Design-partner readiness"
---
A deployment with no secret set runs open to anyone. The service must fail closed, and a hosted deployment must not offer the default tenant.

**Do**
- With no `API_TOKEN` and no `ALLOW_OPEN_MODE=true`, every route except `/health` returns 503 `not_configured`. `/health` reports `secured` true or false.
- `HOSTED_MODE=true` makes `/v1/workspaces`, `/mcp/<ws>` and `/dashboard/<ws>` return 404 and forces `GITHUB_REQUIRE_TENANT`.
- Files: `src/index.ts`, `src/tenancy/gateway.ts`, new `src/core/config.ts`, one line in `src/github/webhook.ts`.

**Acceptance**
- A runtime test with the secret and the flag unset gives 503 on every `/v1`, `/mcp`, `/dashboard` live and `/v1/tenants` route.
- With the flag set, today's open-mode tests pass.
- With hosted mode on, default routes give 404 and an unbound installation's delivery gives 403 `unknown_installation`. With it off, existing tests pass unchanged.

**Gate:** A - required before design partners.

**Depends on:** none. Effort: 1.5 days.

**Related:** #49, #70.

Part of #49.

Source: design-partner readiness audit (2026-12-21), workstream W1.
