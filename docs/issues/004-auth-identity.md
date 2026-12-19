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
