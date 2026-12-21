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
