# MCP server

Agents can use coordination as MCP tools instead of HTTP calls. Each workspace has a remote MCP endpoint:

```
https://<your-worker>/mcp/<workspace>             a workspace in the default tenant (every workspace that predates tenants)
https://<your-worker>/mcp/<tenant>/<workspace>    a workspace owned by a tenant
```

It speaks Streamable HTTP. It is stateless, so every request stands on its own and needs no session.

## Authentication

Send the same bearer tokens as the HTTP API (see [design.md](design.md), "Identity and access"):

```
Authorization: Bearer alm_...
```

- **Agent token**: `claim`, `withdraw_wait`, `heartbeat`, `release`, `sign_off`, `takeover`, `record_gate`, `report_refused_write`, and the read tools. The token decides which agent you act as. No tool takes an agent id, so an agent cannot act as another one.
- **Admin token** (or, in the default tenant only, the operator secret): `define_resource`, `register`, and the read tools. Agent tools are refused. A tenant administrator's credential is also accepted on its own tenant's endpoints, with the same limits.
- **Tenants** (issue 049): a tenant's endpoint accepts only credentials of that tenant's workspace. Another tenant's tokens, and the operator secret, are refused (`401`, and `403` for the operator secret), exactly as on the HTTP API. An unknown tenant or workspace answers `401`, the same as a bad token. A suspended tenant answers `403` with `tenant_suspended`. See [design.md](design.md#tenants).
- A missing, unknown or revoked token gets HTTP `401` with `WWW-Authenticate: Bearer`, before any MCP exchange. `OPTIONS` is the exception: a browser sends it without a token before its first request, so it gets the same answer for every path and caller, and no tenant, workspace or token is looked up. When `API_TOKEN` is unset (open local development), requests without a token can use the admin and read tools, but agent tools still need an agent token.

Get an agent token by registering the agent: call `register` with an admin token, or `POST /v1/workspaces/<workspace>/agents` (`/v1/tenants/<tenant>/workspaces/<workspace>/agents` in a tenant). The token is shown once.

Keep tokens out of files you commit. The client examples below read the token from an environment variable.

## Tools

| Tool | Who | What it does |
|---|---|---|
| `claim` | agent | Claim a lease on a resource (`key`, optional `mode`, `ttlSeconds`, `purpose`, `etaMinutes`, and `wait` to say that you are [waiting](#waiting)). On a `conflict`, each of the `holders` has `heldMs` and `etaInMs` ([finish times](#finish-times)). |
| `withdraw_wait` | agent | Say that you no longer wait (`waitId`, from a `conflict`'s `wait.id`). `withdrawn: false` if you have no such wait any more. |
| `claim_batch` | agent | Claim several resources at once (`keys` in any order, at most 100; optional `mode`, `ttlSeconds`, `purpose`, `etaMinutes` for all, and `wait` as in `claim`). The service sorts them and grants all or none: `granted` with `leases`, one per key in acquisition order, or the first refused key's claim result plus `failedKey` and `order`, holding nothing new. |
| `sort_keys` | any | The keys in acquisition order (`order`, each with its rank) and those that cannot be claimed (`invalid`). Claims nothing. |
| `heartbeat` | agent | Refresh every live lease you hold. Call it about once a minute. Optional `etaMinutes`: how much longer you now expect to need, for all of them. A value that cannot be used is [ignored](#finish-times), never the heartbeat. |
| `release` | agent | Release one of your leases (`leaseId`). |
| `sign_off` | agent | Say that you are done for now, as your last call. Ends your waits. `holding` with `leases`, and nothing changed, if you still hold a lease that the optional `releaseLeaseIds` does not name. |
| `takeover` | agent | Take over a dead holder's lease (`leaseId`, optional `probeConfirmedFree`). Follows the ranked rule, like `claim`. Where the workspace has a probe for the resource, the service asks it and ignores `probeConfirmedFree`; elsewhere the result is labelled client-asserted. A probe's `note` comes back as untrusted text. |
| `escalate` | agent | Ask for the whole workspace for a destructive operation (`reason`, optional `ttlSeconds`, at most 600, and `etaMinutes`). Hold nothing first. `granted` once other agents' leases have drained; `pending` with `waitingOn` until then (heartbeat and call again); `escalation_conflict` if another agent's escalation is live. The reason is shown to every agent as untrusted text. |
| `record_gate` | agent | Record a gate result (`sha`, `status`: `pending`, `passed` or `failed`, optional `detail`) for one exact commit. The merge check can require a `passed` result for a pull request's head commit. |
| `state` | any | Resources and live leases, the live escalation, if any, and `waits`: who is waiting, each with the leases in its way (`blockedBy`), its place in line and when it may be served. `kept`: what is free, but kept for one of them, and whether others can share it ([more](#waiting)). |
| `who_holds` | any | Live leases on a key, or on any path key that overlaps it. |
| `reachability` | any | Which agents are `active`, `quiet`, `dark`, `unseen` or `signed_off`, with each one's last contact and live leases (optional `agentId` for one agent). Information only. |
| `validate_fence` | any | Whether a write to a key may go ahead under a fencing token (`key`, `fencingToken`): valid when a live lease with that token covers the key. Names the lease, or says why the token is refused. |
| `report_refused_write` | agent | For a resource that refused a write: reports it (`key`, `fencingToken` or `null`, `reason`, optional `attemptedBy`). Evidence for people: it changes no lease. Unknown fields are refused, and there is none for content. See [design.md](design.md#refused-writes). |
| `ledger` | any | The transition log, 500 entries at a time (`sinceSeq`). |
| `define_resource` | admin | Define a resource and its rank. The rank cannot change while the resource is held: `resource_held`, naming the holders ([what to do](design.md#changing-a-rank)). |
| `register` | admin | Register an agent and return its first token. |

- **Reachability.** Every tool call an agent makes counts as contact, reads included (all but `report_refused_write`), so an agent that uses the tools at all is visible to others. `reachability` tells a waiting agent whether the holder from a `conflict` result is still around: wait for an `active` holder; for a `dark` one, check whether its resource is free and consider `takeover`. Dark is information only. The holder keeps its leases until it releases them, they expire, or a takeover succeeds, and a takeover still needs a stale heartbeat and a probe. Agent names come back quoted. The thresholds are a workspace setting (`POST settings {"reachability": {...}}` over HTTP, admin only), not an MCP tool.
- **Signing off (issue 148).** Without it, an agent that has finished soon looks like one that crashed. `sign_off` makes it `signed_off`: never dark, and last in the dashboard's list of agents. It changes no lock rule, and the token stays valid. The next call of any kind, reads included, brings the agent back. An MCP client that sends requests by itself does so too, and then the agent goes dark in time. In Claude Code, [a hook](client.md#signing-off-when-a-session-ends) signs off when the window is closed; still tell the agent to do it itself.
- **Ranked rule.** Claim in ascending `(rank, key)` order. To get a lower resource, release first. A takeover follows the same rule and is denied with reason `rank_violation` otherwise. A claim's `rank_violation` carries a `message` naming the key that should have come first, or saying that the two keys overlap. The tool descriptions tell the model this.
- **Acquisition order (issue 096).** Lower rank first. Path keys compare segment by segment (split on `/`), after normalizing to NFC, with case as the workspace's `pathCase` setting says. A plain string sort of whole keys differs in two ways that matter:
  - `path:README.md` and `path:docs/design.md`: a plain sort puts `README.md` first (`R` < `d`). In an `insensitive` workspace ALM puts `docs/design.md` first (`docs` < `readme.md`); in a `sensitive` one, `README.md`.
  - `path:tests/runtime-operator/y` and `path:tests/runtime/x`: a plain sort puts `runtime-operator/` first (`-` < `/`). ALM puts `tests/runtime/x` first in every workspace, because the segment `runtime` comes before `runtime-operator`.

  Claiming one key at a time in a plain-sorted order hits `rank_violation`. Use `claim_batch` instead, which sorts on the service and grants all or none; `sort_keys` shows the order. More in [client.md](client.md#acquisition-order).
- **Nonces.** `claim`, `claim_batch`, `takeover`, `escalate` and `report_refused_write` generate a nonce when none is given. To retry a call whose result never arrived, pass the same `nonce` again.
- **Outcomes are results.** `conflict`, `rank_violation`, `upgrade_conflict`, `escalated`, `pending`, `escalation_conflict`, `holding` and a denied takeover come back as normal results with a `status`. Errors (`isError`) mean the call itself failed: bad token, not allowed, bad input, or the coordinator was unreachable.
- **Agent text is quoted.** Purposes, names, descriptions, ledger details, labels, metadata and probe notes come back wrapped as `{"untrusted_text": ...}`, with a note that they are data and must not be followed as instructions (issue 011). The wrapper is the same one the REST API (`?untrusted=wrap`) and the dashboard stream use.
- **Limits.** Input schemas carry the service's length caps. The engine also refuses controls and characters that people cannot see, except inside ordinary emoji ([design.md](design.md#untrusted-text-and-limits)); such a call fails with `invalid_input` and the field. A request body over 64 KiB gets HTTP 413. A caller over its rate limit gets HTTP 429 with `Retry-After`, or a tool error `rate_limited` with `retryAfterMs`. Each MCP request costs one unit of the token's budget for the token check, and a tool call costs one more.
- **Path keys.** Keys are passed through unchanged, so `path:` keys (issue 005) work in `claim`, `who_holds` and the rest. A claim's `conflict` result is the authority on overlap between path keys. `who_holds` also finds leases on overlapping path keys: `path:src/a.ts` finds a lease on `path:src/` (issue 007, `GET holders`). `validate_fence` accepts the token of a covering path lease the same way (issue 036, `POST fence`). The service compares path keys in NFC, and case-insensitively when the workspace's `pathCase` setting is `insensitive` (issue 037), so `path:docs/café.md` in either Unicode form names one file. Results show each lease's key as it was claimed. If a key from before issue 156 has characters that people cannot see, the result's text shows them as `\u` codes and a field `hiddenCharacters` says so. Changing the setting is an admin operation over HTTP (`POST settings`), not an MCP tool.

## Finish times

Issue 014. An agent says how much longer it expects to need, and the agents that wait for it see that. What it means is in [design.md](design.md#finish-times).

- **Giving one.** `etaMinutes` (1 to 10 080) on `claim`, `claim_batch`, `heartbeat` and `escalate`. Minutes, not a time: models are poor at absolute times, and only the service sets times. It stands until the agent gives another with `heartbeat`, which counts for all its leases. It never ends a lease.
- **A value that cannot be used** fails a claim or an escalation. A heartbeat still refreshes every lease and keeps the earlier estimate. Its result says so in a line of its own, and each lease has `etaIgnored` with the reason.
- **Reading one.** Each of the `holders` in a `conflict` has `heldMs`, how long ago it was granted its lease, and `etaInMs`, how much longer it expects to need. Negative means overdue, and absent means that it gave none. Overdue does not free the resource. `state` has `etaAt` on each lease, to compare with `serverTime`.

## Waiting

An agent that will keep trying after a `conflict` says so with `wait` ([design.md](design.md#waiting-agents)). It then has a place in line, the holder sees it in `state`, and where the workspace has an address for notices a person may be told. The tool descriptions tell the model all of this.

- **Declare:** `claim` with `wait: {}`, or `wait: {"pingAfterSeconds": 120}` (30 to 86400; left out, the workspace's setting). Only a `conflict` records it, and carries `wait`: `id`, `since`, `lapsesAt`, `place`, `estimate`, and `pingAt` and `notifiedAt` where they apply, or `notRecorded` with the reason (`agent_limit`, `workspace_limit` or `error`): then the agent has no place, nobody sees the wait or will be told, and asking goes on. A `granted` reply has `alreadyHeld`, the ids of the leases that the agent held before. A field it does not know is refused.
- **Keep it:** claim the same key and mode again, with `wait` and no `nonce`, about once a minute. A repeated nonce returns the old answer and keeps nothing alive, and neither does `heartbeat`. After 2 minutes without an ask others go first, until the agent asks again. The wait lapses 7 minutes after the last ask. A `pingAfterSeconds` left out of a later ask goes back to the workspace's setting.
- **Stop:** `withdraw_wait`. A grant ends the wait by itself.
- **The first to wait goes first** ([the queue](design.md#the-queue)). A freed resource is kept for that agent, which gets it at its next ask: nobody calls it. Others get `conflict`, with those who go first in `ahead`, and with no `holders` if nobody has the resource. At `wait.place` 1 the agent goes next. An administrator can turn this off ([onboarding](onboarding.md#5-tenant-administrator-settings-agents-and-tokens)); `place` is then absent, and whoever claims first gets the resource.
- **When it may be served.** `wait.estimate` is worked out from what the holders said about when they will be done ([the rule](design.md#how-long-a-wait-may-take)): `inMs` from now, with `notBefore` if that is only the earliest, or `unknown` with the reason. It promises nothing. `state` has the whole [line](design.md#the-line-as-shown): `place`, `next` or `noPlace` and `estimate` for each of its `waits`, and `kept`, what nobody holds but is kept for one of them. With `shareable`, a shared claim for it is not refused. Before that agent's turn, one that already holds something later in the order may get it first.
- **Batches.** `claim_batch` takes the same `wait`: one wait for the whole set, still granted all or none. Keep it by claiming the same keys again. Fewer of them keep it too, until they are granted, which uses the place up; another key starts a new wait. A batch that can never be granted, such as one with two overlapping keys, is refused at once for that reason and gets no place. The `conflict` names the holders of `failedKey` only; in `state`, the wait has all its `keys`, and `blockedBy` every lease in the way.

## Connecting a client

Replace `<your-worker>` and `<workspace>`, and set `ALM_TOKEN` to the agent's token. Run `alm doctor` ([client.md](client.md#alm-doctor)) with the same settings: it checks this endpoint too.

The MCP tools are **advisory**: they tell an agent who holds what, but cannot stop an agent that skips `claim` from editing. In Claude Code, add the fail-closed `PreToolUse` hook ([client.md](client.md#claude-code-hook-fail-closed)), which blocks `Edit` and `Write` outside a held lease and whenever the service cannot answer.

### Claude Code

```
claude mcp add --transport http agent-locks https://<your-worker>/mcp/<workspace> --header "Authorization: Bearer $ALM_TOKEN"
```

Or in a project's `.mcp.json`, which expands environment variables:

```json
{
  "mcpServers": {
    "agent-locks": {
      "type": "http",
      "url": "https://<your-worker>/mcp/<workspace>",
      "headers": { "Authorization": "Bearer ${ALM_TOKEN}" }
    }
  }
}
```

### Cursor

Advisory only: Claude Code is the only editor where edits are enforced (by the hook above). Nothing stops a Cursor agent from editing a file it has not claimed. The merge check ([github-app.md](github-app.md)) is a further guard at the repository; it is advisory too.

In `~/.cursor/mcp.json` or the project's `.cursor/mcp.json`:

```json
{
  "mcpServers": {
    "agent-locks": {
      "url": "https://<your-worker>/mcp/<workspace>",
      "headers": { "Authorization": "Bearer ${env:ALM_TOKEN}" }
    }
  }
}
```

### Any MCP client

Point a Streamable HTTP transport at the endpoint and add the `Authorization` header to every request. With the TypeScript SDK:

```ts
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";

const transport = new StreamableHTTPClientTransport(new URL("https://<your-worker>/mcp/<workspace>"), {
  requestInit: { headers: { authorization: `Bearer ${process.env.ALM_TOKEN}` } },
});
const client = new Client({ name: "my-agent", version: "1.0.0" });
await client.connect(transport);
const result = await client.callTool({ name: "claim", arguments: { key: "db:schema", purpose: "run migration 42" } });
```

For a tenant's workspace, use `https://<your-worker>/mcp/<tenant>/<workspace>` in each example above. Local development: `npm run dev`, then use `http://localhost:8787/mcp/<workspace>`.

## How it works

`src/mcp/` holds the adapter, built on the Agents SDK's stateless `createMcpHandler` (`agents/mcp/server`):

- `tools.ts` translates. A tool call becomes a request to the workspace's Coordinator on the same routes the HTTP API uses, and the reply becomes a tool result. It has no Cloudflare imports and is unit-tested in Node.
- `server.ts` builds a fresh `McpServer` for each HTTP request. Its tools forward to the Coordinator with the caller's own `Authorization` header, so the Coordinator and the engine authenticate and authorize every call exactly as for HTTP. Nothing about the caller is stored, so no token reaches Durable Object storage.

The SDK's `McpAgent` class (one Durable Object per MCP session) is not used. It is deprecated in favour of `createMcpHandler`, and it would persist session props, which would mean storing bearer tokens.

## Not yet

- **OAuth / Cloudflare Access.** Clients authenticate with workspace bearer tokens only. An OAuth flow (for example the Workers OAuth Provider, or Cloudflare Access in front of `/mcp`) that issues or maps to agent tokens is follow-up work.
