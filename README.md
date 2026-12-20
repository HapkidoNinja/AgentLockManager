# Agent Lock Manager

**Deadlock-free coordination for AI agents, over any shared resource, across every machine.** Runs on Cloudflare Workers and Durable Objects.

> Status: early prototype (v0.1). The coordination engine, MCP server, live dashboard, CLI client and GitHub merge check are built and tested. Nothing is deployed yet (issue 033). See the [roadmap](docs/roadmap.md).

When several coding agents work on one repository, they collide: two agents edit the same file, run the same migration, or deploy over each other. Today's fixes mostly live on one machine (a lock directory, a local SQLite file, a local MCP server). They stop working when a second laptop, a CI runner or a cloud agent joins.

Agent Lock Manager is one authority per workspace, hosted at the edge, that every agent can reach:

- **Ranked, deadlock-free acquisition.** Every resource has a rank, and an agent may only acquire resources that rank after everything it already holds. Circular waits cannot form.
- **Leases, not locks.** Every hold has a heartbeat and a hard TTL. A crashed agent's lease expires on a Durable Object alarm. It does not wait for a human.
- **Safe takeover.** A lease can be taken over only when its heartbeat is stale **and** an independent probe confirms the resource is free, and only in ranked order, like a claim. Fencing tokens stop the old holder's late writes.
- **One clock.** The service stamps every grant and heartbeat. Clients never supply times.
- **A ledger that can't drift.** Each state change and its ledger entry commit in the same SQLite transaction. The event vocabulary is closed.
- **Safe retries.** Every mutating call carries a nonce. A retry returns the original answer.
- **Any resource.** Files and paths, database migrations, deploy slots, ports, test environments, API quotas.

## Quick start

```bash
npm install
npm run check       # typecheck + unit tests
npm run dev         # http://localhost:8787
```

```bash
W=http://localhost:8787/v1/workspaces/my-repo
curl -X POST $W/resources -d '{"key":"migrations","rank":10}'
curl -X POST $W/agents    -d '{"name":"laptop-agent"}'          # returns {"id": ..., "token": ...}
curl -X POST $W/claim     -H "authorization: Bearer <agent token>" -d '{"key":"migrations","nonce":"1"}'
curl $W/state
curl $W/ledger
```

Locally, with no `API_TOKEN`, the API is open and agent routes also accept `agentId` in the body. Deploy to your own account with `npm run deploy`, then set the operator secret with `npx wrangler secret put API_TOKEN`. A one-click **Deploy to Cloudflare** button is planned (issue 009).

### Tokens

- **Operator**: the `API_TOKEN` secret. Use it to mint each workspace's first admin token: `POST tokens {"role":"admin"}`.
- **Admin token**: defines resources, registers agents (each registration returns that agent's token), issues and revokes tokens.
- **Agent token**: acts as one agent. The server takes the agent from the token; an `agentId` in the body must match it.

Secrets are shown once. Only their hashes are stored. Revoking an agent's last token releases its leases. See [Identity and access](docs/design.md#identity-and-access).

## API (v0.1)

All routes are under `/v1/workspaces/<workspace>/`. Each workspace is its own Durable Object.

| Method | Route | Body | Who |
|---|---|---|---|
| POST | `tokens` | `{ role: "admin" \| "agent", agentId?, label? }` | admin, operator |
| GET | `tokens` | | admin, operator |
| POST | `revoke` | `{ tokenId }` or `{ agentId }` | admin, operator |
| POST | `resources` | `{ key, rank, modes? }` | admin, operator |
| POST | `agents` | `{ name, meta?, label? }` | admin, operator |
| POST | `claim` | `{ key, mode?, ttlMs?, etaAt?, purpose?, nonce }` | agent |
| POST | `heartbeat` | `{ etaAt? }` | agent |
| POST | `release` | `{ leaseId }` | agent |
| POST | `takeover` | `{ leaseId, nonce, probeConfirmedFree }` | agent |
| GET | `state` | returns `{ resources, leases, nextExpiryAt? }` | any |
| GET | `ledger?since=<seq>` | | any |
| GET | `holders?key=<key>` | live leases on the key, or on any path key overlapping it | any |
| POST | `fence` | `{ key, fencingToken }`: may a write to `key` go ahead? Valid when a live lease with that token covers the key, a covering path lease included | any |
| GET | `live` | WebSocket upgrade: a snapshot, then ledger events and state after each commit | any |

Send `Authorization: Bearer <token>`. Agent routes take the agent from the token; an `agentId` in the body is optional and must match. Failures are `401 unauthorized`, `403 forbidden` or `403 agent_mismatch`.

**Client and CLI.** `alm claim migrations --ttl 10m -- npm run migrate` holds a lease around a command, heartbeating and releasing for you. The typed client's `withLease` does the same in code. See [docs/client.md](docs/client.md).

**Live dashboard.** Open `http://localhost:8787/dashboard/my-repo`. It shows live leases (holder, purpose, age, heartbeat, ETA, fencing token), recent contenders, holds laid out in acquisition order, and the ledger tail. It is read-only. Any valid token for the workspace (agent, admin or operator) can view it: enter it on the page. The page sends the token as the WebSocket subprotocol `bearer.<base64url token>`, because browsers cannot set an `Authorization` header on a WebSocket. If the token is revoked while the page is open, the stream closes with code 1008.

A claim returns `granted`, `conflict` (with the current holders and their ETAs), `rank_violation`, `upgrade_conflict`, `mode_not_allowed`, `unknown_resource` or `unknown_agent`. Re-claiming a key you hold refreshes the lease. Upgrading it from shared to exclusive succeeds only if no one else holds it at that moment. Otherwise the answer is `upgrade_conflict`, and you release and then claim exclusive. A takeover returns `granted` (with a new fencing token) or `denied` with a `reason`: `rank_violation` (with `requested` and `highestHeld`, like a claim), `heartbeat_fresh`, `probe_not_confirmed`, `no_such_lease` or `unknown_agent`.

**Merge check.** A GitHub App posts a check run named **Agent Lock Manager** on every pull request. It fails while another agent holds a live lease on a file the pull request changes, and it updates itself when that lease is released or expires. Make it a required check to enforce coordination at merge. Setup, permissions and secrets are in [docs/github-app.md](docs/github-app.md).

## Layout

```
src/core/      the rules: engine, types, Store interface, in-memory store
src/do/        Durable Object adapter: SQLite store, routes, alarm-driven expiry
src/dashboard/ live dashboard: page, WebSocket stream (hibernation API)
src/client/    typed client with withLease, and the `alm` CLI (docs/client.md)
src/github/    GitHub App merge check: webhook, App auth, check runs (docs/github-app.md)
src/index.ts   Worker: per-workspace routing (auth is decided in the engine)
tests/         unit tests (Node), runtime tests (workerd): open mode and operator mode
docs/          design, roadmap, prior art, planned issues
```

## Prior art

This space is active, and several good projects came first. We credit them in [docs/prior-art.md](docs/prior-art.md). Our focus is narrower: hosted and cross-machine coordination, ranked deadlock-free acquisition, resources beyond files, a transactional ledger, and enforcement at merge time.

The core techniques (resource ordering, leases, fencing) are decades old; see Foundations in the prior-art doc. The design also draws on lessons from a multi-agent coordination protocol the author ran in production. Those are concepts only: no code from that system is used here.

## License

[Functional Source License 1.1, Apache 2.0 future license](LICENSE.md) (`FSL-1.1-ALv2`).

In plain terms:
- **You can** use, modify and self-host it for your own work, inside your company, for research and teaching, and when consulting for clients who use it.
- **You can't** offer it, or a close substitute, as a competing commercial product or service.
- **Each release becomes Apache 2.0** two years after it is published, with no restrictions left.

This summary is not the license. [LICENSE.md](LICENSE.md) governs. Code contributions are not accepted yet; see [CONTRIBUTING.md](CONTRIBUTING.md).
