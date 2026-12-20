---
title: "Per-workspace tokens and agent identity"
labels: [type:security, area:worker]
milestone: "M1: Week-1 MVP"
---
v0.1 uses one optional shared bearer token, and any caller can act as any `agentId`.

**Do**
- Workspace admin token (creates resources and agent credentials) vs agent tokens (bound to one agentId).
- Store only token hashes in the workspace DO.
- The server derives `agentId` from the token; the body's `agentId` must match or is ignored.
- Token revocation, which releases or expires the agent's leases.
- Consider Cloudflare Access / OAuth for the MCP endpoint.

**Done** (see docs/design.md, "Identity and access")
- Roles: operator (the deployment secret `API_TOKEN`), workspace admin token, agent token bound to one agentId. Open mode, with no token, remains when `API_TOKEN` is unset, for local development.
- `POST tokens`, `GET tokens` and `POST revoke` routes. `POST agents` now also returns the agent's first token.
- A body `agentId` that differs from the token's agent is refused with 403 `agent_mismatch` rather than ignored.
- Revoking an agent's last active token releases its leases. Revoking the agent (`{"agentId"}`) also blocks it from claiming again.
- Deferred: Cloudflare Access / OAuth moves to the MCP endpoint work (issue 003). Token expiry is not implemented.
