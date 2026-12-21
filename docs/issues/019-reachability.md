---
title: "Reachability: detect agents that have gone dark"
labels: [type:feature, area:do]
milestone: "M2: v1.1"
---
Distinguish "agent is slow" from "agent can't reach us".

- Track last contact per agent. Mark agents dark after N missed heartbeat intervals, shown on the dashboard.
- Dark is information only. Lease expiry and takeover rules don't change.
- Optional notification to a webhook when an agent goes dark while holding leases.

## As built

- Contact is any request an agent token authenticates (reads included), recorded at most every 5 seconds per agent in its own table, so it asks nothing new of clients and retention never prunes it. A request refused with 403 still counts; one refused by the rate limiter does not.
- States: `active`, `quiet` (default 90 s without contact), `dark` (default 180 s, three 60-second heartbeat intervals), `unseen` (no contact yet). The thresholds are the workspace setting `reachability: { quietAfterMs, darkAfterMs }` (`GET`/`POST settings`, `settings_changed`).
- The Durable Object alarm records agents going dark (one `agent_dark` row per transition), and contact records the return (one `agent_back` row). Nothing on the request path waits for detection. Dark is sticky until the agent's own contact.
- Exposed over `GET reachability`, the MCP tool `reachability`, the client's `reachability()`, `alm agents`, and the dashboard (an Agents panel, and quiet or dark holders marked on lease chips).
- Retention keeps the `agent_dark` row of an agent that is still dark.
- Information only: leases still end only by release, expiry or takeover (stale heartbeat and probe).
- **Not built here:** the webhook notification. It is left for a follow-up issue. It would reuse the probe URL rules (SSRF checks, HMAC signing) and post from the alarm with backoff, like the merge check.
