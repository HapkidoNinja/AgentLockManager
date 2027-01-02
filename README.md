# Agent Lock Manager

**Coordination for multiple coding agents working in one codebase: leases, ranked acquisition, fencing tokens and an advisory merge check, hosted on Cloudflare Workers and Durable Objects.**

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/HapkidoNinja/AgentLockManager)

> Status: early prototype (v0.1). The coordination engine, MCP server, live dashboard, CLI client and GitHub merge check are built and tested. See [Known limitations](#known-limitations) and the [roadmap](docs/roadmap.md).

**New here?** Follow the [first test](docs/first-test.md) (you were sent a one-time code: two agents, one file, one Slack message), the [10-minute quickstart](docs/quickstart.md) (one developer, one agent) or the [onboarding runbook](docs/onboarding.md) (a team on a shared deployment, with the GitHub merge check).

## Why

When several coding agents work on one repository, they collide: two agents edit the same file, run the same migration, or deploy over each other. Most fixes live on one machine (a lock directory, a local SQLite file, a local MCP server). They stop working when a second laptop, a CI runner or a cloud agent joins.

Agent Lock Manager is one authority per workspace (usually one repository), hosted at the edge, that every agent can reach over HTTP or MCP.

**Why not a lock file?** A lock file in the working tree, say `.lock/migrations`, fails in three ways:

- *It is invisible across machines.* Agent A on a laptop writes `.lock/migrations` and starts a migration. Agent B on a cloud VM has its own checkout, sees no lock, and starts the same migration.
- *It never expires safely.* If agent A crashes, the file stays. A human must decide whether it is stale, or agents delete it and race. Here every hold is a lease with a heartbeat and a TTL, and a lapsed lease blocks nobody.
- *It cannot stop a late write.* Agent A stalls, its lock is taken over, and then it wakes up and writes anyway. Every grant here carries a fencing token that increases each time, and a downstream system can ask the service whether a write's token is still valid.

## What it does

- **Ranked, deadlock-free acquisition.** Every resource has a rank, and an agent may only acquire resources that rank after everything it already holds. Circular waits cannot form.
- **Leases, not locks.** Every hold has a heartbeat and a hard TTL. A crashed agent's lease expires on a Durable Object alarm. It does not wait for a human.
- **Safe takeover.** A lease can be taken over only when its heartbeat is stale **and** a probe confirms the resource is free, and only in ranked order, like a claim.
- **Server-side probes.** A workspace admin can point a key prefix (`db:`, `path:infra/`) at an https probe endpoint. Before a takeover there, the service calls it with an HMAC-signed request, a short timeout and bounded retries, and only a signed "free" answer lets the takeover through. The client's own assertion is ignored there, and elsewhere it is labelled client-asserted. The outcome and latency go into the result, the ledger and the dashboard ([design](docs/design.md#probes)).
- **Reachability.** Every authenticated request an agent makes counts as contact, so the service can tell a slow agent from one that has gone dark: `active`, `quiet` (90 s without contact by default) or `dark` (180 s), per workspace. The alarm writes one `agent_dark` row when an agent goes dark and contact writes one `agent_back` when it returns. An agent that has finished can sign off, so that it is not taken for one that crashed: it is then `signed_off` until its next request. Other agents read all this over REST, MCP, the CLI and the dashboard to decide whether to wait, probe or take over. It is information only: a dark agent's leases still end only by release, expiry or takeover ([design](docs/design.md#reachability)).
- **Fencing tokens.** Every grant or takeover issues a strictly increasing token. `fence` tells a downstream system whether a write's token still holds a live lease that covers what it writes. The answer is advisory: only a system that checks the token inside its own write enforces it ([example](examples/fenced-migration/README.md)).
- **Escalation for destructive operations.** `alm escalate --reason "drop legacy tables" -- npm run migrate:destructive` asks for the whole workspace. New work stops at once, agents already holding leases finish, and once they have drained the escalation is active: every other claim, takeover and merge is refused until it ends. It has a required reason, a short TTL (10 minutes at most, renewed by heartbeats) and its own fencing token, valid for every key. It is never queued, and it stays deadlock-free under the ranked order ([design](docs/design.md#escalation)).
- **Path resources.** Claim `path:src/api/` or `path:src/**/*.test.ts` without defining it first. Overlapping paths conflict, shared and exclusive modes are supported.
- **MCP server.** Each workspace has a remote MCP endpoint, so Claude Code, Cursor and other MCP clients get `claim`, `heartbeat`, `release`, `takeover`, `who_holds` and more as tools ([docs/mcp.md](docs/mcp.md)).
- **CLI and typed client.** `alm claim migrations --ttl 10m -- npm run migrate` holds a lease around a command, heartbeating and releasing for you ([docs/client.md](docs/client.md)).
- **Merge check (advisory).** A GitHub App posts a check run named **Agent Lock Manager** on every pull request. It fails while another agent holds a live lease on a file the pull request changes ([docs/github-app.md](docs/github-app.md)).
- **Live dashboard.** Leases, holders, ETAs, fencing tokens, which agents are quiet, inactive or signed off, and the ledger tail, streamed over a WebSocket. An administrator can also revoke agents from it. It changes nothing else.
- **One clock, a ledger that can't drift, safe retries.** The service stamps every time. Each state change and its ledger entry commit in one SQLite transaction. Every `claim`, `takeover` and `escalate` carries a nonce, so a retry returns the original answer.
- **Tokens and untrusted text.** Operator, admin and agent credentials, stored as hashes. Text written by agents is bounded, validated and handed to other agents as quoted data, never as instructions.

The lock is the safety property. Messages, dashboards and the merge check are hints and guards, not the source of truth. See [docs/design.md](docs/design.md).

```
agent (MCP / HTTP) ──▶ Worker (routing) ──────────▶ Durable Object per workspace
GitHub webhook ──────▶ Worker (signature check) ─RPC─▶ │
                                                   ├─ CoordinationEngine (rules, authn/authz)
                                                   ├─ SQLite (state and ledger in one transaction)
                                                   ├─ alarm: expire lapsed leases, record dark agents, re-arm
                                                   ├─ dashboard sockets
                                                   ├─ takeover probes (signed) ──▶ your probe endpoints
                                                   └─ merge check ──▶ GitHub REST API
```

## See it in action

**What happens when an agent loses ownership of a shared resource, another agent takes over, and the original agent wakes up and tries to continue?**

ALM ensures that a protected resource can reject operations carrying superseded fencing tokens.

![Terminal recording of npm run demo:partner. Agent A owns staging with token 1, and Agent B is refused. Agent A freezes and its lease expires. Agent B takes over with token 2. Agent A wakes up, and staging refuses its write: token 1 is older than 2. The record then lists each step.](docs/images/partner-demo.gif)

_A real run, showing the first four of its five parts. Nothing is sped up; pauses are added so you can read it._

**What you're seeing:**

1. Agent A acquires ownership of a shared staging environment.
2. Agent B attempts to acquire the same resource and is refused.
3. Agent A stops responding. Its lease expires.
4. Agent B takes over with a higher fencing token.
5. Agent A wakes up and attempts to write using its old token.
6. The staging resource rejects the stale operation, and the refusal is recorded by ALM.

**Try it yourself**, from a clone, with Node 22.18 or newer:

```bash
npm ci
npm run demo:partner
```

No account, deployment, or customer data required.

**The same question, with a real PostgreSQL.** `npm run demo:stale-agent` runs two agent processes against PostgreSQL 16, first without and then with checks inside the database. The first time, the late write replaces the new owner's data. The second time, PostgreSQL refuses it. This enforcement is a prototype, for PostgreSQL tables only, and a grant cannot be called back: an old one works until the new owner enters the database or it expires. It needs PostgreSQL 16 or Docker: see the [stale-agent demo](docs/stale-agent-demo.md).

For the full demonstration, including the live dashboard, event timeline, and multi-agent scenario, see the [Partner Demo Guide](docs/partner-demo.md). For three agents on two machines, with takeover and the GitHub merge check, see [docs/demo.md](docs/demo.md).

## Quick start

### 1. Deploy

Click **Deploy to Cloudflare** above. Cloudflare copies this repository into your GitHub or GitLab account, builds it with Workers Builds, and deploys a Worker named `agent-lock-manager` (you can rename it on the setup page). A free account is enough: the Durable Object uses the SQLite storage backend.

**Set `API_TOKEN`, or the Worker serves nothing.** `API_TOKEN` is the operator secret. The setup page should ask for it. If it is empty or unset, the Worker fails closed: every route except `/health` answers 503 `not_configured`. (Local development can opt in to an open mode, where every route is open and agent routes trust the `agentId` in the body, with `ALLOW_OPEN_MODE=true` in `.dev.vars`. Never set that on a deployment.) Generate a value and set it, or check that it is set, from a clone of your copy of the repository:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"   # a new secret
npx wrangler secret put API_TOKEN                                               # paste it at the prompt
```

Keep it in a password manager. The Worker is at `https://agent-lock-manager.<subdomain>.workers.dev`, and `GET /health` answers `{"service":"agent-lock-manager","secured":true,...}`; `secured` is false until `API_TOKEN` is set. To host several tenants and not offer the default one, set `HOSTED_MODE` to `true` with `npx wrangler secret put HOSTED_MODE`; a dashboard variable would be deleted by the next `wrangler deploy` without `--keep-vars` (see [Identity and access](docs/design.md#identity-and-access)). The optional GitHub merge check needs three more secrets; see [docs/github-app.md](docs/github-app.md).

To deploy from a clone instead: `npm ci`, `npx wrangler login`, `npx wrangler deploy`, then set `API_TOKEN` as above.

### 2. Mint a workspace token

A workspace is one Durable Object, created by its first request. Use the operator secret to mint the workspace's first admin token, then use that token to define resources and register agents. The secret `token` in each response is shown once; only its hash is stored.

```bash
export ALM_URL=https://agent-lock-manager.<subdomain>.workers.dev
W=$ALM_URL/v1/workspaces/my-repo

export API_TOKEN=...   # the operator secret from step 1
curl -X POST $W/tokens -H "authorization: Bearer $API_TOKEN" -d '{"role":"admin","label":"setup"}'
# -> {"token":"alm_...", ...}   the admin token

curl -X POST $W/resources -H "authorization: Bearer <admin token>" -d '{"key":"migrations","rank":10}'
curl -X POST $W/agents    -H "authorization: Bearer <admin token>" -d '{"name":"laptop-agent"}'
# -> {"id": ..., "token": "alm_..."}   the agent's token
```

Path resources (`path:src/api/`) need no definition. On Windows PowerShell, use `curl.exe`.

#### Hosting more than one team: tenants

To host several teams or customers on one deployment, give each its own **tenant**. A tenant owns its workspaces, has its own administrator credential, and its credentials can never read or change another tenant's workspaces. The operator secret only creates and suspends tenants. It never receives, rotates or resets a tenant's credential, and it does not open a tenant's workspaces, so day-to-day administration does not need it. Every change it makes to a tenant needs a reason, which the tenant can read in its events and have sent to its own [security webhook](docs/onboarding.md#security-webhook).

```bash
# The operator creates the tenant and hands its administrator the one-time enrollment code (valid 24 hours).
curl -X POST $ALM_URL/v1/tenants -H "authorization: Bearer $API_TOKEN" -d '{"id":"acme","label":"Acme","reason":"new customer"}'
# -> {"tenant":{...},"enrollment":{"id":"...","code":"almenroll_...","expiresAt":...}}

# The tenant's administrator redeems it, once, for its credential and a recovery code. Keep both safe:
# they are shown only in this reply, and the operator cannot reset them.
T=$ALM_URL/v1/tenants/acme
curl -X POST $T/enroll -d '{"code":"almenroll_..."}'
# -> {"tenant":{...},"credential":"almt_...","recoveryCode":"almrecover_..."}

# From here the tenant's administrator works alone.
curl -X POST $T/workspaces -H "authorization: Bearer $ACME_CRED" -d '{"name":"my-repo"}'
curl -X POST $T/workspaces/my-repo/tokens -H "authorization: Bearer $ACME_CRED" -d '{"role":"admin"}'
# then define resources and register agents under $T/workspaces/my-repo/ exactly as above
```

The tenant rotates its own credential with `POST $T/rotate` (the old one keeps working for 24 hours). If the credential is lost or stolen, `POST $T/recover {"recoveryCode":"almrecover_..."}` replaces it and the recovery code at once. Losing both means deleting the tenant and onboarding again. **A tenant created before enrollment existed** keeps its credential; it gets its first recovery code with `POST $T/recovery-code` and its current credential, once. See [Enrollment and recovery](docs/design.md#tenants).

Agents of a tenant use `/mcp/acme/my-repo`, the dashboard at `/dashboard/acme/my-repo`, and `ALM_TENANT=acme` (or `--tenant`) in the CLI. **Existing workspaces and deployments need no change:** workspaces without a tenant belong to the built-in `default` tenant, at the same URLs, administered with the operator secret as before. See [Tenants](docs/design.md#tenants), including what the operator secret can still do.

### 3. Connect an agent

Over MCP, with the agent's token in `ALM_TOKEN`:

```bash
claude mcp add --transport http agent-locks https://agent-lock-manager.<subdomain>.workers.dev/mcp/my-repo \
  --header "Authorization: Bearer $ALM_TOKEN"
```

Cursor and any other MCP client are in [docs/mcp.md](docs/mcp.md).

Or with the CLI. From a clone it needs **Node 22.18 or newer** (it runs the TypeScript sources directly):

```bash
export ALM_URL=https://agent-lock-manager.<subdomain>.workers.dev ALM_WORKSPACE=my-repo ALM_TOKEN=alm_...
npm run alm -- claim migrations --ttl 10m -- npm run migrate
```

Without a clone, install the built CLI from a release tarball (Node 20 or newer; see [docs/client.md](docs/client.md#install-from-a-release-tarball)):

```bash
npm install -g ./agent-lock-manager-cli-<version>.tgz   # from the GitHub Release
alm --version
alm claim migrations --ttl 10m -- npm run migrate
```

On Windows, write `-- cmd /c npm run migrate`, and in PowerShell quote the separator as `'--'` ([why](docs/onboarding.md#10-first-claim-and-release)).

### Local development

```bash
npm ci
npm run check       # typecheck + unit and runtime tests
npm run dev         # http://localhost:8787; copy .dev.vars.example to .dev.vars first (ALLOW_OPEN_MODE=true for open mode, or an API_TOKEN)
```

```bash
W=http://localhost:8787/v1/workspaces/my-repo
curl -X POST $W/resources -d '{"key":"migrations","rank":10}'
curl -X POST $W/agents    -d '{"name":"laptop-agent"}'          # returns {"id": ..., "token": ...}
curl -X POST $W/claim     -H "authorization: Bearer <agent token>" -d '{"key":"migrations","nonce":"1"}'
curl $W/state
curl $W/ledger
```

Secrets for local development go in `.dev.vars` (never committed). `.dev.vars.example` lists the one the deploy button asks for.

### Tokens

- **Operator**: the `API_TOKEN` secret. It creates and suspends tenants (it never holds their credentials), and mints the first admin token of a workspace in the default tenant (`POST tokens {"role":"admin"}`). It does not open another tenant's workspaces.
- **Tenant administrator**: a tenant's own credential (`almt_...`), from redeeming its enrollment code. It creates the tenant's workspaces and mints their admin tokens, rotates its own credential, and recovers with its recovery code.
- **Admin token**: defines resources, registers agents (each registration returns that agent's token), issues and revokes tokens.
- **Agent token**: acts as one agent. The server takes the agent from the token; an `agentId` in the body must match it.

Secrets are shown once. Only their hashes are stored. Revoking an agent's last token releases its leases. See [Identity and access](docs/design.md#identity-and-access).

## Documentation

- [docs/first-test.md](docs/first-test.md): for an invited tester, from the one-time code to a Slack message about a waiting agent.
- [docs/quickstart.md](docs/quickstart.md): from nothing to a first claim in Claude Code.
- [docs/onboarding.md](docs/onboarding.md): the runbook for a new team: enrollment, GitHub App, tokens, CLI, troubleshooting and recovery.
- [docs/design.md](docs/design.md): the model, invariants, identity, tenants, path resources, fencing, probes, merge check, expiry.
- [docs/mcp.md](docs/mcp.md): the MCP server and how to connect clients.
- [docs/client.md](docs/client.md): the typed client and the `alm` CLI.
- [docs/github-app.md](docs/github-app.md): creating the GitHub App for the merge check.
- [docs/prior-art.md](docs/prior-art.md) and [docs/roadmap.md](docs/roadmap.md).

## Known limitations

This is v0.1. Most of these are tracked on the [roadmap](docs/roadmap.md) and in [design.md](docs/design.md#known-limitations-v01).

- Where no probe is configured for a resource, a takeover still relies on the client's `probeConfirmedFree` (labelled client-asserted). Probes are webhooks you host; there are no built-in checks yet.
- The wait queue grants nothing by itself: a waiting agent gets its turn by asking again, within 2 minutes of its last ask. It has no priorities, and it promises an order, not a time ([what it does not promise](docs/design.md#the-queue)).
- Agent tokens expire after 90 days by default, admin tokens only if asked; revoke any token at any time. MCP clients authenticate with workspace bearer tokens, with no OAuth or Cloudflare Access in front yet.
- Agent tokens can read the whole workspace's state and ledger, including other agents' purposes. On a public repository, the merge check's output is as visible as the repository, so keep secrets out of lease purposes.
- The merge check does not handle merge queues and can lag lease changes by seconds. Without `meta.github` bindings, the agent a pull request names is asserted, not authenticated.
- Path keys are normalized to NFC and case-sensitive by default. Teams on case-insensitive file systems (Windows, macOS) can set the workspace to `insensitive`, which folds case one code point for one: no `ß` to `ss`, no locale rules.
- Retention bounds the ledger (30 days and 100,000 rows by default; rows about approvals 1 year and 20,000) and nonce results (a 24-hour retry window), set per workspace with `POST settings {"retention": {...}}` (read with `GET settings`). Pruned ledger rows are deleted, not archived, and `GET ledger` still returns at most 500 events a read. Scans over leases are linear in their number.
- Reachability does not notify anyone yet when an agent goes dark while holding leases (no webhook): read `GET reachability`, the dashboard or the ledger.
- The limits per client address and per tenant use Cloudflare's rate limiting binding: approximate, and counted per Cloudflare location. A flood from many addresses still needs Cloudflare's edge protections (WAF). The default tenant has no per-tenant limits.
- The Deploy button deploys the Worker only. It does not set the optional GitHub secrets or create the GitHub App.

## API (v0.1)

All routes are under `/v1/workspaces/<workspace>/`. Each workspace is its own Durable Object.

| Method | Route | Body | Who |
|---|---|---|---|
| POST | `tokens` | `{ role: "admin" \| "agent", agentId?, label? }` | admin, operator |
| GET | `tokens` | | admin, operator |
| POST | `revoke` | `{ tokenId }` or `{ agentId }` | admin, operator |
| POST | `resources` | `{ key, rank, modes? }`. Changing the rank of a held resource is refused: `409 resource_held` with `holders` ([Changing a rank](docs/design.md#changing-a-rank)) | admin, operator |
| POST | `agents` | `{ name, meta?, label? }` | admin, operator |
| POST | `settings` | any of `{ pathCase: "sensitive" \| "insensitive", mergeGate: "off" \| "required", retention: {...}, reachability: { quietAfterMs?, darkAfterMs? }, requireGithubBinding: true \| false, waiting: { pingAfterMs }, waitQueue: "on" \| "off" }`, all or nothing; returns `updated`, `unchanged` or `refused` | admin, operator |
| GET | `settings` | returns `{ pathCase, mergeGate, retention, reachability, requireGithubBinding, waiting, waitQueue }` | any |
| POST | `claim` | `{ key, mode?, ttlMs?, etaMs?, purpose?, nonce, wait? }`. `etaMs`: how much longer the agent expects to need, an estimate for others ([Finish times](docs/design.md#finish-times)). `wait: { pingAfterMs? }` says that the agent will ask again on a `conflict`, and the reply then has `wait`, with its place in line. The first to wait goes first, so a `conflict` can have no `holders`, and names in `ahead` those who go first ([the queue](docs/design.md#the-queue)) | agent |
| POST | `wait/withdraw` | `{ waitId }`: the agent no longer waits. Returns `{ withdrawn: true \| false }` | agent |
| POST | `sign-off` | `{ releaseLeaseIds? }`: this agent is done for now ([design](docs/design.md#reachability)). Ends its waits. `signed_off`, or `holding` with `leases`, and nothing changed, if it holds a lease that is not named. Its next request brings it back | agent |
| POST | `notice-address` | `{ kind: "slack", url, dashboardUrl? }`: the Slack incoming webhook that is told when an agent has waited too long, and when that is over ([Delivery](docs/design.md#delivery)). The URL is a secret and is never shown again | admin, operator |
| GET | `notice-address` | `{ address }`: its kind, host and delivery health, or `null` | admin, operator |
| POST | `notice-address/remove` | `{}` | admin, operator |
| POST | `claim/batch` | `{ keys, mode?, ttlMs?, etaMs?, purpose?, nonce, wait? }`: up to 100 keys in any order. The service sorts them and grants all or none: `granted` with `leases`, or the first refused key's claim result plus `failedKey` and `order`, with nothing new held. `wait` as in `claim`: one wait for the whole set | agent |
| POST | `sort` | `{ keys }`: returns `{ order, invalid }`, the keys in acquisition order and those that cannot be claimed. Claims nothing | any |
| POST | `heartbeat` | `{ etaMs? }`: with it, a new estimate for every lease the agent holds. Returns the leases. An estimate that cannot be used is left out, and `etaIgnored` on each lease says why | agent |
| POST | `release` | `{ leaseId }` | agent |
| POST | `takeover` | `{ leaseId, nonce, probeConfirmedFree? }`. Where a probe covers the key, the service asks it and ignores `probeConfirmedFree` | agent |
| POST | `escalate` | `{ reason, ttlMs?, etaMs?, nonce }`: the whole workspace, for a destructive operation. Returns `granted`, `pending` (with `waitingOn`; call again to activate), `escalation_conflict` or `rank_violation` | agent |
| POST | `probes` | `{ prefix, url, timeoutMs?, retries? }`. The first probe returns the workspace's probe `secret`, once | admin, operator |
| GET | `probes` | the configured probes, without the secret | admin, operator |
| POST | `probes/remove` | `{ prefix }` | admin, operator |
| POST | `probes/secret` | `{}`: issues a new probe secret, returned once | admin, operator |
| POST | `grant-targets` | `{ resource, keys, maxLifeMs? }`: a resource that checks [signed grants](docs/design.md#signed-grants). A new one returns its signing `secret`, once | admin, operator |
| GET | `grant-targets` | those resources, without the secrets | admin, operator |
| POST | `grant-targets/remove` | `{ resource }` | admin, operator |
| POST | `grant-targets/key` | `{ resource }`: issues the next signing key, returned once. It signs nothing until it is activated | admin, operator |
| POST | `grant-targets/key/activate` | `{ resource, kid }` | admin, operator |
| POST | `grant` | `{ leaseId, resource, epoch }`: a signed grant for an exclusive lease the agent holds, or `denied` with a `reason` | agent |
| GET | `state` | returns `{ serverTime, resources, leases, nextExpiryAt?, escalation?, waits, kept? }` | any |
| GET | `ledger?since=<seq>` | | any |
| GET | `holders?key=<key>` | live leases on the key, or on any path key overlapping it | any |
| GET | `reachability[?agentId=<id>]` | `{ serverTime, quietAfterMs, darkAfterMs, agents }`: each agent's `state` (`active`, `quiet`, `dark`, `unseen` or `signed_off`), last contact and live leases. Information only | any |
| POST | `fence` | `{ key, fencingToken }`: may a write to `key` go ahead? Valid when a live lease with that token covers the key, a covering path lease included | any |
| POST | `write-refused` | `{ key, fencingToken, reason, attemptedBy?, nonce }`: a resource reports a write it refused, with the token presented or `null`. Changes no lease. Unknown fields are refused. Returns `{ id, reportedAt, finding, confidence, contradicted? }` | agent |
| GET | `write-refused?before=<seq>&limit=<n>` | those reports, newest first, with the lease that was current: `{ reports, nextBefore? }` | any |
| GET | `live` | WebSocket upgrade: a snapshot, then ledger events and state after each commit | any |

Send `Authorization: Bearer <token>`. Agent routes take the agent from the token; an `agentId` in the body is optional and must match. Failures are `401 unauthorized`, `403 forbidden` or `403 agent_mismatch`.

**Client and CLI.** `alm claim migrations --ttl 10m -- npm run migrate` holds a lease around a command, heartbeating and releasing for you. The typed client's `withLease` does the same in code. See [docs/client.md](docs/client.md).

**Live dashboard.** Open `http://localhost:8787/dashboard/my-repo`. It shows live leases (holder, purpose, age, heartbeat, expected finish and whether it is overdue, fencing token), recent contenders, each agent's reachability (active, quiet, inactive, unseen or signed off, with its last contact), holds laid out in acquisition order, and the ledger tail. The one change it can make is to revoke agents, for an admin or the operator ([how](docs/runbooks/agent-revocation.md#from-the-dashboard)). Any valid token for the workspace (agent, admin or operator) can view it: enter it on the page. Browsers cannot set an `Authorization` header on a WebSocket, so the page swaps the token for a single-use, 30-second ticket and opens the socket with that. If the token is revoked while the page is open, the stream closes with code 1008.

A claim returns `granted`, `conflict` (with the current holders, how long ago each was granted it and how much longer each expects to need), `rank_violation`, `upgrade_conflict`, `mode_not_allowed`, `unknown_resource`, `unknown_agent` or `escalated` (a workspace escalation is in progress; it carries the escalation). Re-claiming a key you hold refreshes the lease. Upgrading it from shared to exclusive succeeds only if no one else holds it at that moment. Otherwise the answer is `upgrade_conflict`, and you release and then claim exclusive. A takeover returns `granted` (with a new fencing token) or `denied` with a `reason`: `rank_violation` (with `requested` and `highestHeld`, like a claim), `heartbeat_fresh`, `probe_busy` or `probe_failed` (the service's probe said in use, or gave no usable answer), `probe_not_confirmed`, `no_such_lease`, `unknown_agent`, `escalated` or `escalation_lease`. Granted and probe-refused results carry `probe`: `{ source: "server", verdict, latencyMs, checks }` when the service asked its probes, or `{ source: "client", confirmed }` when it took the client's word.

**Probes.** A probe endpoint receives `POST` JSON describing the takeover, signed with `x-alm-probe-signature: sha256=HMAC(secret, "<timestamp>.<body>")`, and answers `{"probeId", "free", "note"?}` signed with `HMAC(secret, body)`. `src/core/probe-protocol.ts` has the helpers (`verifyProbeRequest`, `probeAnswer`) and imports nothing, so a Node probe can use it as is; `examples/demo/probe.ts` is a complete one. Probe URLs must be public https; see [design.md](docs/design.md#probes).

**Demo.** Three agents on two machines, from Windows PowerShell: ranked claims, path conflicts, fencing, crash recovery, takeover and the merge check, step by step in [docs/demo.md](docs/demo.md) (harness in `examples/demo/`).

**Merge check.** A GitHub App posts a check run named **Agent Lock Manager** on every pull request. It fails while another agent holds a live lease on a file the pull request changes, and it updates itself when that lease is released or expires. A repository can make it a required check. It is advisory: it can lag lease changes by seconds, and the lease stays the safety property. Setup, permissions and secrets are in [docs/github-app.md](docs/github-app.md).

## Layout

```
src/core/      the rules: engine, types, Store interface, in-memory store
src/do/        Durable Object adapter: SQLite store, routes, alarm-driven expiry, takeover probe calls
src/dashboard/ live dashboard: page, WebSocket stream (hibernation API)
src/client/    typed client with withLease, and the `alm` CLI (docs/client.md)
src/github/    GitHub App merge check: webhook, App auth, check runs (docs/github-app.md)
examples/demo/ demo harness: three agents on two machines (docs/demo.md)
src/index.ts   Worker: per-workspace routing (auth is decided in the engine)
tests/         unit tests (Node), runtime tests (workerd): open mode and operator mode
docs/          design, roadmap, prior art, planned issues
```

## Prior art

This space is active, and several good projects came first. We credit them in [docs/prior-art.md](docs/prior-art.md). Our focus is narrower: hosted and cross-machine coordination, ranked deadlock-free acquisition, resources beyond files, a transactional ledger, and an advisory check at merge time.

The core techniques (resource ordering, leases, fencing) are decades old; see Foundations in the prior-art doc. The design also draws on lessons from a multi-agent coordination protocol the author ran in production. Those are concepts only: no code from that system is used here.

## License

[Functional Source License 1.1, Apache 2.0 future license](LICENSE.md) (`FSL-1.1-ALv2`).

In plain terms:
- **You can** use, modify and self-host it for your own work, inside your company, for research and teaching, and when consulting for clients who use it.
- **You can't** offer it, or a close substitute, as a competing commercial product or service.
- **Each release becomes Apache 2.0** two years after it is published, with no restrictions left.

This summary is not the license. [LICENSE.md](LICENSE.md) governs. Code contributions are not accepted yet; see [CONTRIBUTING.md](CONTRIBUTING.md).
