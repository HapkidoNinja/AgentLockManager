---
title: "Red-team authorization test suite"
labels: [type:test, area:worker, priority:P1, lane:south, gate:partner-required]
milestone: "M4: Design-partner readiness"
---
Isolation is only as good as the tests that attack it. Build a suite that tries every credential on every route.

**Do**
- `tests/redteam/` only: every route by method by credential, including expired tokens and enrollment codes.
- Duplicate and mixed-case `x-alm-*` headers.
- Workspace names `.` and `..`.
- Hosted-mode and open-mode-off matrices.

**Acceptance**
The suite runs in CI and fails if any cell grants access it should not.

**As built**
- `tests/redteam/` is a Vitest project of its own (`npx vitest run --project redteam`), and part of `npm test`, so CI runs it.
- `surface.ts` lists every workspace route, tenant route, MCP tool and path pattern, with who may use it. It is written from `docs/design.md`, not derived from the code. `routes.test.ts` reads the code and fails when it serves something the list does not have. To add a route, add its line there: the matrices then try every credential on it.
- `cast.ts` holds the attackers' credentials: none, malformed, expired, revoked, replaced, deleted, one-time codes, dashboard tickets, stored hashes, another tenant's, another workspace's, and the operator's.
- What each tenant route answers a caller that may use it stays in `tests/runtime-operator/enrollment.test.ts`.
- The runtime lower-cases header names and joins repeated ones before the Worker sees them, so the header tests also check exactly what the Coordinator receives.
- Tightened name validation: `.` and `..` are refused as workspace names wherever one is accepted (`src/core/names.ts`), a tenant is deleted only by its exact path, and `POST /v1/tenants/<t>/workspaces/remove {name}` deletes a workspace by a name in the body, including one an earlier version accepted (`docs/design.md`, "Deletion").
- Uniform `OPTIONS` response on `/mcp`: the same preflight answer for every path and caller. A browser sends no token with a preflight, so requiring one would shut browser clients out.
- Methods a route does not serve are swept on the workspace routes, the tenant routes and `/mcp`.

**Gate:** A - required before design partners.

**Depends on:** #69, #70, #71, #72, #73. Effort: 2 days.

**Related:** #49.

Source: design-partner readiness audit (2026-12-21), workstream S6.
