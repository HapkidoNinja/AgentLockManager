---
title: "Remote MCP server via the Agents SDK"
labels: [type:feature, area:mcp]
milestone: "M1: Week-1 MVP"
---
Agents should use coordination as tools, not by writing HTTP calls.

**Tools**: `register`, `define_resource`, `claim`, `heartbeat`, `release`, `takeover`, `state`, `who_holds`.

**Do**
- Use the `agents` package's MCP support (Streamable HTTP) on `/mcp`, scoped to one workspace per connection.
- Generate nonces automatically, so the model never has to.
- Tool descriptions teach the ranked rule: "claim in ascending rank; release before claiming lower".
- Return holder purposes as quoted data (see issue 011).
- Docs: connecting Claude Code, Cursor, and a generic MCP client.
