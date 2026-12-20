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

**Done** (see docs/mcp.md)
- Endpoint `/mcp/<workspace>` (Streamable HTTP), one workspace per URL. Built with the Agents SDK's stateless `createMcpHandler` (`agents/mcp/server`, MCP SDK v2), not `McpAgent`: `McpAgent` is deprecated in the SDK, and its per-session Durable Object would store bearer tokens in its props.
- Tools: `register`, `define_resource`, `claim`, `heartbeat`, `release`, `takeover`, `state`, `who_holds`, and `ledger`.
- Authentication uses the per-workspace bearer tokens from issue 004. The acting agent comes from the token, and no tool takes an `agentId`. Missing, unknown or revoked tokens get HTTP 401.
- Nonces are generated per call. An optional `nonce` argument allows safe retries.
- Agent-written text (purposes, names, descriptions, ledger details, labels, metadata) is returned wrapped as `untrusted_text`, with a note not to follow it.
- Keys pass through unchanged, so `path:` keys from issue 005 work. `who_holds` matched keys exactly at first; since issue 007 it lists leases on overlapping path keys too (engine query `holders`, route `GET holders`).
- Docs: Claude Code, Cursor and a generic client, in docs/mcp.md.
- Deferred: OAuth / Cloudflare Access for the MCP endpoint; ETA arguments (issue 014); overlap-aware `who_holds` (done in issue 007).
