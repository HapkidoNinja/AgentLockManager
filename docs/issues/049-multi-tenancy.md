---
title: "Multi-tenancy and per-tenant isolation"
labels: [type:feature, area:worker, type:security]
milestone: "M2: v1.1"
---
A deployment is single-tenant today. A hosted service needs tenants that cannot see or affect each other (see docs/memo.md, "What's missing to be a product").

**Today**
- Workspaces are a flat namespace. The Worker routes `/v1/workspaces/<name>/` to `idFromName(name)`, so a workspace exists as soon as someone calls it, and two customers could pick the same name.
- One operator secret (`API_TOKEN`) acts as admin in every workspace.
- The GitHub App is installed on one account. Without `GITHUB_WORKSPACES`, each repository maps to the workspace `<owner>.<repo>`.
- Rate limits are per token and per workspace, inside each workspace's Durable Object. Nothing limits a tenant as a whole.

**Status.** The isolation boundary is built (first slice, see "Built" below). Quotas, data export and deletion and the rest of "Deferred" are not, so the issue stays open: commits say "Part of #49".

**Do**
- Add a tenant (account or organization) above workspaces. Derive each workspace's Durable Object name from the tenant and the workspace (for example `tenant/workspace`), never from a client-chosen string alone.
- Create workspaces explicitly, owned by a tenant. A request for a workspace the tenant does not own fails the same way as one that does not exist.
- Replace the single operator secret, for hosted use, with per-tenant administrators. Keep an operator role for the service itself, audited.
- Map each GitHub App installation to the tenant that installed it, so a pull request can only be checked against that tenant's workspaces. Reject events from unknown installations.
- Per-tenant limits: workspaces, agents, request rate and storage.
- Export and deletion of a tenant's data (ledger, tokens, watches).
- Tests: a token, webhook or MCP call from one tenant can never read, claim in, or block another tenant's workspace.
- Update the design (identity and access) in `docs/design.md`.

Related: OAuth and SSO (#50); merge queues (#51); retention (#20); analytics (#24).

## Built (first slice)

Design: [docs/design.md](../design.md#tenants). Code: `src/core/tenancy.ts` (rules), `src/do/registry.ts` (the registry Durable Object), `src/tenancy/gateway.ts` (Worker routing and lifecycle routes), `CoordinationEngine.bindTenant` and `Coordinator.checkTenant` (the second layer).

- A tenant above workspaces. A workspace's Durable Object is named `<tenant>:<workspace>`, built by the Worker. The workspaces that existed before tenants are the `default` tenant and keep their names, so nothing moves on upgrade. [Do 1]
- Workspaces are created explicitly by a tenant's administrator, in the registry. A name nobody created does not exist; asking for it fails like a bad token for everyone except the tenant's own administrator (404). The default tenant keeps implicit creation, for compatibility. [Do 2]
- Per-tenant administrators: each tenant has its own credential (`almt_...`). It creates the tenant's workspaces and mints their admin tokens. The operator secret creates, suspends and resumes tenants, rotates a tenant's credential and binds installations. It is refused in every tenant's workspaces. It still administers the default tenant. Operator actions on a tenant are recorded as tenant events that the tenant can read. [Do 3, partly: see Deferred]
- GitHub: the operator binds an installation to a tenant; a delivery reaches only that tenant's workspaces (`<owner>.<repo>`, which the tenant must have created). An installation nobody owns stays in the default tenant unless `GITHUB_REQUIRE_TENANT=true` rejects it. [Do 4]
- The tenant is in every ledger actor (#56). Suspension and credential rotation. [Do, ledger]
- Tests: a matrix of every Coordinator route, with every credential that is not the victim's (other tenant's administrator, workspace admin and agent tokens, the operator secret, a default-tenant token of the same workspace name, a made-up token, none), plus MCP, the dashboard WebSocket, the GitHub webhook mapping, probes, header spoofing, the Coordinator's own checks, suspension and rotation. [Do, tests]
- `docs/design.md` (Model, Invariants, Identity and access, Tenants, Architecture, Known limitations), the memo's security section, README, `docs/mcp.md`, `docs/github-app.md` and `docs/client.md` are updated. [Do, design]

## Deferred (not in this slice)

- **Per-tenant limits** other than fixed sanity caps (200 workspaces, 20 installations): agents, request rate, storage. Rate limits stay per token and per workspace. A request flood for one tenant shares the Worker and the registry object with everyone else.
- **Billing and usage metering.**
- **Export and deletion of a tenant's data** (ledger, tokens, watches), including deleting a workspace or a tenant. There is no delete route yet: a workspace stays in the registry once created.
- **A per-tenant mapping from repositories to workspaces** for GitHub. Today a tenant's repository maps to the workspace `<owner>.<repo>` only.
- **A credential the operator cannot rotate** (customer-held keys), tenant approval of an operator rotation, and an alert to the tenant when it happens. Today the operator can take over any tenant by rotating its credential; the tenant sees it afterwards in its events and is locked out at once.
- **More than one tenant-administrator credential** per tenant, expiry of credentials, and SSO or OAuth for tenant administrators (#50).
- **Registry throughput.** Every request to a tenant's workspace makes one call to the single registry object. Shard it per tenant, or cache a positive answer for a few seconds (which would delay suspension and rotation by that long).
- **Moving a workspace into a tenant** in place. Create a new workspace in the tenant and re-register agents.
- **Retention for tenant events**, and a tenant-admin view of the dashboard (it must use a workspace token today).
- **A tenant of its own on the dashboard and the MCP server's setup pages**: both take `tenant/workspace`, but there is no tenant picker.

Related: OAuth and SSO (#50); merge queues (#51); retention (#20); analytics (#24).
