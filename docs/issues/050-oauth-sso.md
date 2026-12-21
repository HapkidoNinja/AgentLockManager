---
title: "OAuth and SSO for operators and agents"
labels: [type:feature, type:security, area:mcp]
milestone: "M2: v1.1"
---
Every client authenticates with a workspace bearer token today. Tokens do not expire on their own, and there is no OAuth or Cloudflare Access in front of the API, the MCP endpoint or the dashboard (docs/design.md, "Known limitations"; docs/mcp.md, "Not yet").

**Do**
- **Operators and admins: SSO.** Put the dashboard and admin operations (tokens, agents, resources, revoke) behind an identity provider. Cloudflare Access is one option; OIDC providers through the Workers OAuth Provider are another. Map an identity to the admin role of the workspaces (or tenant) it may manage.
- **Agents: OAuth for MCP.** Implement MCP authorization so clients can sign in with OAuth 2.1 instead of pasting a token. The grant must resolve to exactly one agent in one workspace. Identity still comes from the credential (design invariant 10), and the MCP endpoint stays stateless, so no bearer token is persisted in Durable Object storage.
- **Token lifetime.** Optional expiry for workspace tokens, with rotation. An expired token is refused like a revoked one. Releasing an agent's leases when its last token lapses follows the revocation rule.
- **Non-interactive agents** (CI, cloud sandboxes) keep a way to use scoped, expiring tokens without a browser.
- Keep the current bearer tokens working for self-hosted deployments.
- Tests for each path, including a revoked or expired identity closing dashboard sockets (code 1008) as revocation does now.
- Update `docs/design.md` (identity and access) and `docs/mcp.md`.

Related: multi-tenancy (#49); Cloudflare docs on securing MCP servers with Access and on MCP authorization.
