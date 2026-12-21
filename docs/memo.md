# Productization memo

*Agent Lock Manager: should it become a product? Prepared December 2026 for a technical reader. Issue #10.*

## Summary

Teams now run several coding agents at once: in terminals on two laptops, in CI, and in vendors' cloud sandboxes. Those agents collide on the same files, migrations, deploy slots and test environments. The usual fixes, such as git worktrees, lock files and local MCP servers, work only on one machine or only at merge time.

Agent Lock Manager is a coordination service with one authority per workspace. It is built on Cloudflare Workers and Durable Objects. Agents take **leases** on resources: files and directories (`path:` keys), or anything else a team names. The rules are textbook distributed-systems techniques: ranked acquisition for deadlock freedom, leases with heartbeats and TTLs, safe takeover, fencing tokens, and a transactional ledger. A **GitHub merge check** blocks a pull request while another agent holds a lease on a file the pull request changes.

The v0.1 prototype is built and tested. It is deployed to Cloudflare and enforces coordination on its own repository, where the merge check is a required status check on `main`. It is not yet a product. It has no multi-tenancy (#49), no OAuth or SSO (#50), no billing, no fair queue and no server-side probes. Several limitations are documented and still open, among them merge queues (#51) and case-insensitive paths (#37).

The recommendation is to pursue it as a hosted product, at a small scope: a hosted workspace per repository, with MCP and a merge check. It would be free for small teams, paid per workspace with included agents, and enterprise on request. The license (FSL-1.1-ALv2) is source-available today and lets teams self-host for free. Each version converts to Apache 2.0 after two years, and the project is open to partnership terms for a hosted offering. The sections below give the evidence and the gaps.

> **Placeholder: demo video.** `[[DEMO VIDEO LINK: three agents on two machines, issue #8]]`
>
> **Placeholder: usage.** `[[USAGE NUMBERS: workspaces, agents, leases granted, conflicts prevented, merge checks posted, p50/p95 claim latency, over a stated period]]`

## 1. The problem

Parallel coding agents are now normal. GitHub's Copilot coding agent turns an assigned issue into a pull request. OpenAI's Codex runs tasks in cloud sandboxes. Cursor runs agents in detached cloud VMs. Claude Code can run teams of sessions in parallel ([overview of background agents](https://alexcloudstar.com/blog/best-background-coding-agents-2026/), [Claude Code agent teams](https://code.claude.com/docs/en/agent-teams)). Each vendor isolates *its own* agents, in a container, a VM or a branch ([DZone](https://dzone.com/articles/two-ai-coding-agents)). None of them coordinates with agents from another vendor, another machine, or a human's terminal.

What goes wrong in practice:

- **Same file, two agents.** Without isolation, agents overwrite each other's edits and fight over git's index lock. With worktrees, the collision moves to merge time, where it is found late and resolved by hand ([flaviocopes.com](https://flaviocopes.com/parallel-agent-conflicts/), [Augment Code](https://augmentcode.com/guides/git-worktrees-parallel-ai-agent-execution)).
- **Shared resources that aren't files.** Two agents run the same database migration, deploy over each other, or take the same port or test environment. Worktrees don't isolate these ([flaviocopes.com](https://flaviocopes.com/parallel-agent-conflicts/)).
- **Crashed agents.** An agent that dies while holding a lock file leaves it there, and a human has to notice and clean up.
- **Late writes.** An agent paused past its lease (by a slow network, a suspended laptop or a long tool call) wakes up and writes anyway. The textbook fix is fencing tokens checked by the resource ([Kleppmann, "How to do distributed locking"](https://martin.kleppmann.com/2016/02/08/how-to-do-distributed-locking.html)).

The common advice is to split work so agents never overlap. That is a plan, not a guarantee, and it fails just when work becomes interdependent.

## 2. What exists today (merged on `main`)

Everything in this section is in the repository and covered by tests. Three Vitest projects run them: Node with an in-memory store, workerd with real Durable Object SQLite in open mode, and workerd with the operator secret and a fake GitHub API. CI runs typecheck, tests and a Worker bundle on every pull request. The detail is in [design.md](design.md).

### The coordination engine

All rules live in one runtime-agnostic module (`src/core/engine.ts`). Every adapter is thin: the Durable Object, the MCP server, the dashboard, the CLI and the GitHub App. The design invariants ([design.md, Invariants](design.md#invariants)) are:

1. **The lock is the safety property.** Messages, dashboards and the merge check are hints. Correctness never depends on one being delivered.
2. **Deadlock freedom by ordering.** Resources are totally ordered by `(rank, key)`. A claim must lie strictly after everything the agent already holds, so no cycle of waiters can form. Path resources take up a *span* of the order (the subtree of their literal prefix), and the design doc gives the argument for why spans keep this sound. Shared-to-exclusive upgrades are refused unless they can be granted at once (`upgrade_conflict`, issue #35). Takeovers pass the same ranking check (issue #34).
3. **Leases expire.** A lease is live while `heartbeatAt + ttlMs > now`. A lapsed lease blocks no one, even before the Durable Object alarm sweeps it.
4. **Takeover needs two signals:** a heartbeat older than `staleFactor × interval` (3 × 60 s by default) *and* a probe confirming the resource is free.
5. **Fencing.** Every grant or takeover issues a strictly increasing fencing token. `POST fence` (and the MCP tool `validate_fence`) tells a downstream system whether a write under a token may go ahead, including under a covering path lease (issue #36).
6. **One clock.** The service stamps every time. Clients never supply one.
7. **Transactional ledger.** Each state change and its ledger row commit in one SQLite transaction. The engine accepts only events from a closed list of 13.
8. **Idempotent mutations.** `claim` and `takeover` take a nonce, and a retry returns the first answer.
9. **Agent text is data.** Purposes, names and notes are bounded and validated on input, and wrapped as `untrusted_text` on output. This blocks a prompt-injection channel between agents (issue #11).
10. **Identity comes from the credential.** The acting agent is derived from its token, never from the request body.

### Interfaces

- **HTTP API** under `/v1/workspaces/<workspace>/`: claim, heartbeat, release, takeover, holders, fence, state, ledger, and token and agent administration.
- **Remote MCP server** at `/mcp/<workspace>`. It is stateless Streamable HTTP built on the Agents SDK's `createMcpHandler`, and agents authenticate with the same bearer tokens ([mcp.md](mcp.md)).
- **CLI and typed client.** `alm claim migrations --ttl 10m -- npm run migrate` holds a lease around a command, heartbeating and releasing for you ([client.md](client.md)).
- **Live dashboard.** A read-only WebSocket stream using the hibernation API, with token re-checks on every frame.
- **Identity and access.** Operator, admin and agent tokens. Only hashes are stored. Revoking an agent's last token releases its leases in the same transaction. Per-token and per-workspace rate limits.

### The merge check

A GitHub App posts a check run named **Agent Lock Manager** on every pull request ([github-app.md](github-app.md), [design.md, Merge check](design.md#merge-check)):

- Each changed file, and the old name of a renamed file, is checked as `path:<file>`. Another agent's live lease covering it fails the check, in either mode, because merging is a write.
- The pull request's own agent, named by an `alm/<agent id>/...` branch or an `ALM-Agent:` line, is never blocked by its own leases. If the agent is registered with `meta.github`, the claim counts only when GitHub's authenticated author matches that login.
- An `ALM-Fence: <key> <token>` line makes the check fail if the lease was taken over, released, expired or re-granted since.
- The check re-runs on pull request events *and* when an overlapping lease changes. GitHub I/O runs in the Durable Object's alarm, never on an agent's request path.
- The webhook is authenticated by HMAC signature and reaches the Durable Object over RPC, not HTTP. The App asks only for Checks (write), Pull requests (read) and Metadata.

**Status.** The Worker is deployed to the owner's Cloudflare account (issue #33). The App is installed on this repository, and the check is required on `main`. This repository's recent pull requests carry a passing **Agent Lock Manager** check next to CI.

## 3. Why Cloudflare Durable Objects fit

A lock service needs one serialized authority per scope, reachable from anywhere, that keeps its state and wakes itself up. That is close to the definition of a Durable Object:

| Need | Platform piece | How it is used here |
|---|---|---|
| One authority per workspace, from any machine | Durable Objects are globally unique, addressable by name, and process requests one at a time ([docs](https://developers.cloudflare.com/durable-objects/concepts/what-are-durable-objects/)) | `idFromName(workspace)` routes every request for a workspace to one `Coordinator`. No consensus cluster to run. |
| State and history that can't disagree | SQLite-backed storage with synchronous transactions ([SQL storage API](https://developers.cloudflare.com/durable-objects/api/sql-storage)) | Lease change and ledger row in one `transactionSync` (invariant 7). |
| Expiry without a human | Alarms: one per object, at-least-once, with platform retries ([Alarms API](https://developers.cloudflare.com/durable-objects/api/alarms)) | The alarm sweeps lapsed leases, posts due merge checks and re-arms. The engine treats the alarm as a wake-up, not as evidence of time, so duplicate or early firings are harmless. |
| Live views without paying for idle connections | WebSocket hibernation | Dashboard sockets survive hibernation, with their cursor kept in the socket attachment. |
| Agents speak MCP | Agents SDK `createMcpHandler` ([Cloudflare remote MCP guide](https://developers.cloudflare.com/agents/model-context-protocol/guides/remote-mcp-server/)) | `/mcp/<workspace>` with no per-session state, so no tokens are persisted. |
| Edge entry and auth | Workers, with Access or the Workers OAuth Provider for MCP later ([Secure MCP servers with Access](https://developers.cloudflare.com/cloudflare-one/access-controls/ai-controls/secure-mcp-servers/), [MCP authorization](https://developers.cloudflare.com/agents/model-context-protocol/authorization)) | Today: the Worker routes and rejects missing tokens before waking an object. Access and OAuth are **not yet used** (see section 5). |

Other reasons it fits:

- **Cost scales with use.** The Workers Free plan includes SQLite-backed Durable Objects (100,000 requests a day, 5 GB of storage). Paid SQLite storage is billed per row read and written and per GB-month ([pricing](https://developers.cloudflare.com/durable-objects/platform/pricing), [storage billing changelog](https://developers.cloudflare.com/changelog/2025-12-12-durable-objects-sqlite-storage-billing)). One agent heartbeating once a minute makes about 1,440 requests a day. A ten-agent team fits the free daily request allowance with room to spare. `[[MEASURED: requests and rows written per agent-day from the deployment]]`
- **One object per logical unit is the platform's own guidance.** Cloudflare recommends one object per unit that needs coordination, such as a room or a document. A single object handles on the order of hundreds to a thousand simple requests per second ([Rules of Durable Objects](https://developers.cloudflare.com/durable-objects/best-practices/rules-of-durable-objects)). A workspace is that unit, and one repository's agents are far below that rate.
- **Alternatives cost more to operate.** etcd leases and locks, or Kubernetes Lease objects, give similar primitives ([etcd concurrency API](https://etcd.io/docs/v3.4/dev-guide/api_concurrency_reference_v3/)), but someone has to run a cluster. A Redis lock has no fencing tokens ([Kleppmann](https://martin.kleppmann.com/2016/02/08/how-to-do-distributed-locking.html)). Agents on developer laptops and vendors' sandboxes need a public, authenticated endpoint more than they need a data-center cluster.

## 4. Who would use it, and how they'd adopt it

**Primary users.** Engineering teams that run several coding agents on one repository, across more than one machine or vendor. For example: two developers each running agents locally, plus a cloud agent assigned issues, plus CI jobs that run migrations or deploys. The pain grows with the number of agents and with shared non-file resources.

**Secondary users.**
- Platform teams that want a merge-time guard against agents and humans racing on the same paths.
- Builders of agent frameworks and orchestrators who need a lease and fencing primitive and would rather not run one. One framework already ships a Durable Object lock manager for its own runs ([Helix Agents](https://agents-abf5c3.gitlab.io/guide/distributed-coordination.html)), which suggests the primitive is wanted.

**Adoption path**, from lowest commitment to highest:

1. **Watch only.** Install the GitHub App and point agents at the MCP endpoint. Agents claim `path:` keys before editing, and the dashboard shows who holds what. Nothing is enforced yet.
2. **Guard non-file resources.** An admin defines each resource and its rank once (`POST resources`). Then risky commands are wrapped: `alm claim migrations -- npm run migrate`, `alm claim deploy:staging -- ./deploy.sh`. The lease's TTL and heartbeat handle crashes.
3. **Enforce at merge.** Make **Agent Lock Manager** a required check, and bind each agent to its GitHub login (`meta.github`) so the agent a pull request names is authenticated.
4. **Fence writes.** Systems that accept writes, such as a migration runner or a deploy API, call `fence` and reject stale tokens. Pull requests declare `ALM-Fence:`.

Each step is useful by itself, and none requires changing the agents' vendor. An MCP config line is enough for Claude Code, Cursor and any Streamable HTTP client ([mcp.md](mcp.md)).

## 5. What's missing to be a product

### Tenancy, identity and billing

- **Flat workspace namespace.** A workspace is whatever name appears in the URL, and one operator secret can act in every workspace. A hosted service needs accounts and organizations, workspace creation with ownership, names scoped per tenant (for example `idFromName(tenant + "/" + workspace)`), and an operator role that is not a single shared secret. Tracked in #49.
- **One GitHub App per deployment.** Today the App is created "only on this account". By default each installed repository maps to the workspace `<owner>.<repo>`. A public, multi-tenant App must map each installation to the tenant that owns it, so one tenant's installation can never read or block another tenant's workspace (#49).
- **OAuth and SSO.** MCP clients send workspace bearer tokens, and tokens never expire on their own ([design.md, Known limitations](design.md#known-limitations-v01)). Teams will expect OAuth for MCP and SSO for the dashboard and admin actions, through Cloudflare Access or the Workers OAuth Provider ([Cloudflare MCP authorization](https://developers.cloudflare.com/agents/model-context-protocol/authorization)). Tracked in #50.
- **Read scoping.** Any agent token can read the whole workspace state and ledger, including other agents' purposes. On a public repository, the merge check's output is visible to anyone who can see the repository.
- **Metering and billing.** There is nothing to count usage with or charge against yet. Analytics is issue #24.
- **Edge abuse controls.** Rate limits count authenticated requests per workspace. Anonymous floods are left to Cloudflare's WAF or a rate-limiting binding.
- **Operations.** Backups and export of a workspace's ledger, data deletion on request, status reporting, and an SLA.

### M2: v1.1 (open issues)

| Issue | Why a product needs it |
|---|---|
| #13 Fair wait queue | Conflicts are reported, not queued, so callers poll and retry. Busy workspaces need fairness and anti-starvation. Upgrades must stay unqueued. |
| #14 ETAs to waiters | Lets a blocked agent decide whether to wait or work on something else. |
| #15 Sequence allocator | Collision-free numbering, for example migration numbers, is a common agent conflict. |
| #16 Probe webhooks | `probeConfirmedFree` is asserted by the client today. Server-side probes make takeover's second signal independent in fact. |
| #17 Escalation for destructive operations | An exclusive, approved path for drops, force-pushes and production deploys. |
| #18 Gate-verified merge check | Ties the merge check to a green gate result for the exact SHA. |
| #19 Reachability | Detects agents that have gone dark before their TTL runs out. |
| #20 Retention | The nonce table and ledger grow without bound. Each heartbeat adds a ledger row, so the ledger grows by about 1,440 rows per agent-day, and storage cost and scan time grow with it. |
| #37 Path case and Unicode | Keys are case-sensitive and not normalized, so on Windows and macOS `src/A.ts` and `src/a.ts` don't conflict. Issue #37 adds NFC normalization and a per-workspace case setting. |
| #49 Multi-tenancy and per-tenant isolation | Tenant-scoped workspaces, per-tenant administrators, GitHub installations mapped to their tenant, per-tenant limits, data export and deletion. |
| #50 OAuth and SSO | SSO for operators and admins, OAuth for agents over MCP, and token expiry, without persisting bearer tokens. |
| #51 Merge queues | The merge check handles `merge_group` events, so it can be required in repositories that use a merge queue. |

### M3: later (open issues)

Blackout windows for actors outside the system (#21), declared and tainting properties (#22), a reconciler against git (#23), and contention analytics (#24). Analytics is also the basis for usage-based pricing and for the "conflicts prevented" figure a buyer will ask for.

### Other documented limitations

- **Merge queues are not supported yet (#51).** The check doesn't handle `merge_group` events. A merge queue waits for required checks on its own commit, so making this check required there would stall the queue ([GitHub: managing a merge queue](https://docs.github.com/en/enterprise-server@3.19/repositories/configuring-branches-and-merges-in-your-repository/configuring-pull-request-merges/managing-a-merge-queue), [github-app.md, Limitations](github-app.md#limitations)). Large teams that use merge queues are exactly the target buyers, so this is the first gap to close after tenancy.
- **The check lags lease changes by seconds.** It is a guard at merge, not the safety property.
- **Pull request size.** GitHub lists at most 3,000 changed files, and a larger pull request fails the check.
- **Fork pull requests.** **Re-run** does nothing on a fork pull request, so the author has to push again.
- **Linear scans.** Overlap checks, sweeps and alarm planning scan every live lease. That is fine for one repository's agents, but it needs an index before very large workspaces.
- **Homoglyphs.** Text validation is not Unicode normalization, so look-alike characters are accepted.
- **Bracketed file names.** Key syntax refuses `[` and `{`, so a file like `app/[slug]/page.tsx` can be locked only through a parent directory or a glob.

## 6. Pricing hooks

The issue names three units. Each maps to something the service already tracks:

| Unit | Maps to | Pros | Cons |
|---|---|---|---|
| **Per workspace** (repository) | One Durable Object | Simple, predictable, matches how GitHub Apps are installed | Doesn't grow with agent count, which is where the value grows |
| **Per agent** (registered and active in the period) | Agent registry and tokens | Tracks value: more agents, more collisions avoided | Agents are cheap to create, so it needs a fair "active" definition |
| **Per lease-hour** | Ledger (grant to release or expire) | Pure usage pricing, close to the platform's own cost | Hard for buyers to predict, and it penalizes careful long holds |

The direction, to be tested with design partners:

- **Free for small teams.**
- **Paid per workspace, with agents included.** The workspace is the unit a team installs and reasons about, and the included agents cover the value that grows with agent count.
- **Enterprise on request:** SSO and Access, audit export, retention and an SLA.

Lease-hours are tracked for capacity planning, not billed.

**The cost argument.** The service's own costs are small and track usage (section 3). A workspace is one Durable Object, which uses no compute while idle (only its stored data is billed), and dashboard sockets hibernate. Its steady load is about one heartbeat a minute per active agent, plus claims, releases and merge checks. That leaves a free tier that is cheap to offer, and a paid tier whose price reflects the value of avoided collisions, not the cost of running it.

## 7. Competitive landscape

Agent coordination is an active area, and several projects came first ([prior-art.md](prior-art.md)). By their own descriptions:

- **[MCP Agent Mail](https://github.com/Dicklesworthstone/mcp_agent_mail)** ([Rust rewrite](https://github.com/Dicklesworthstone/mcp_agent_mail_rust)): agent-to-agent messaging plus advisory file reservations over MCP. The Rust version adds an optional pre-commit hook that blocks commits to files other agents have reserved. It is the closest in spirit, and it runs on one host.
- **[coord](https://github.com/amittell/coord)** ([`coord-mcp-server` on PyPI](https://pypi.org/project/coord-mcp-server/)): a coordination service for teams of agent sessions on one codebase, with an HTTP API, MCP and a dashboard. It has file claims, and newer versions add symbol-scope claims.
- **[CoordinationHub](https://pypi.org/project/coordinationhub/)**: an MCP server with lock tools, declarative coordination graphs and file ownership.
- **[Helix Agents](https://agents-abf5c3.gitlab.io/guide/distributed-coordination.html)**: a framework whose lock managers include a Durable Object one. It is a library inside one framework, not a shared service.
- **Many small MCP lock servers** (for example [mcp-lock-manager](https://glama.ai/mcp/servers/maxwellplanck/mcp-lock-manager) and [mcp-mcp-locks](https://glama.ai/mcp/servers/mattbaylor/mcp-mcp-locks)), plus Tirith, task-graph-mcp, Befall and Marcus (see [prior-art.md](prior-art.md)).
- **Adjacent features in agent products.** Claude Code agent teams use file locking for claiming tasks within one local team ([docs](https://code.claude.com/docs/en/agent-teams)). Copilot, Codex and Cursor isolate each task in its own branch or sandbox. None of these coordinate across vendors or machines.
- **General lock services.** etcd, Kubernetes Leases, ZooKeeper and Redis locks are mature primitives, but they are self-operated and don't know about agents, file paths or pull requests.

**Where this project differs.** These are differences of scope, not new techniques:
- A hosted authority reachable from every machine and vendor.
- Deadlock freedom by construction (ranked acquisition), rather than timeouts.
- Resources beyond files.
- A ledger that commits with every state change.
- Fencing that downstream systems can check.
- Enforcement at merge.

The core techniques (resource ordering, leases, fencing, multi-granularity locking) are decades old and credited in [prior-art.md](prior-art.md#foundations).

**The main competitive risk** is that agent vendors build coordination into their own products. Section 8 covers it.

## 8. Risks

| Risk | Likelihood and impact | Mitigation |
|---|---|---|
| **Vendors build it in.** Each agent vendor adds its own locking. | High likelihood. Medium impact: each vendor's locks cover only its own agents. | Stay vendor-neutral, MCP-first, and enforce at merge, which covers every vendor and humans too. |
| **Agents don't claim.** The model forgets to call `claim`, or ignores a conflict. | High likelihood, high impact. | The merge check catches unclaimed overlaps at merge. The CLI wraps commands so a claim isn't the model's choice. MCP tool descriptions state the rules. Measure the claim rate. `[[USAGE NUMBERS: share of merged PRs whose files were claimed]]` |
| **Too much friction.** Ranked acquisition refuses out-of-order claims, and conflicts aren't queued. | Medium. | Clear `rank_violation` answers that name the conflicting hold, a documented order (claiming non-overlapping keys in `(rank, key)` order always passes the ranking check), the fair queue (#13), and ETAs (#14). |
| **Security of a shared authority.** Tokens leak, or agent text carries prompt injection. | Medium likelihood, high impact. | Hashed tokens, revocation, rate limits, and untrusted-text wrapping are in place. OAuth or SSO and token expiry (#50), tenant isolation (#49) and read scoping are still needed (section 5). |
| **Platform dependence.** Durable Objects are Cloudflare-only. | Certain, medium impact. | The engine is runtime-agnostic, with a store interface and an in-memory store that runs in tests. Another adapter is possible but not planned. |
| **Merge queue gap** blocks large teams. | Medium. | `merge_group` support (#51) is a prerequisite for enterprise. |
| **License confusion.** Buyers read "source-available" as open source, or fear lock-in. | Low to medium. | Plain-language summary in the README, and Apache-2.0 conversion after two years (section 9). |
| **Unbounded storage** from the ledger and nonces. | Certain over time, low impact in the short term. | Retention (#20) before general availability. |

## 9. Licensing and partnerships

The project is licensed under **[FSL-1.1-ALv2](../LICENSE.md)**, the Functional Source License with an Apache 2.0 future license. FSL is a "fair source" license that Sentry introduced in 2023. It is not OSI-approved ([SPDX entry](https://spdx.org/licenses/FSL-1.1-ALv2.html), [fsl.software](https://fsl.software/)), so it should be called source-available, not open source.

- **Self-hosting is free.** Any purpose other than a *Competing Use* is permitted. That includes internal use, non-commercial education and research, and professional services to a licensee. A team can deploy its own copy to its own Cloudflare account with `npm run deploy`.
- **Hosted commercial offerings are reserved to the licensor.** A Competing Use is making the software available to others in a commercial product or service that substitutes for it, or that offers the same or substantially similar functionality.
- **Each release converts.** Two years after a release is made available, that release is also available under Apache 2.0. Buyers get a guaranteed exit, and the hosted product has to keep earning its place with newer features and operations.

**How this fits a hosted product.** The hosted service sells operation, tenancy, SSO, retention and the multi-tenant GitHub App. The code stays inspectable, which matters for something that sits in front of merges and holds agents' tokens. Self-hosters are not lost revenue. They are the adoption funnel and a source of feedback.

**What it means for a partner such as Cloudflare.**
- **Source-available today.** Every line can be read, audited and run. Cloudflare customers can self-host on their own accounts now, and a Deploy to Cloudflare button is planned (issue #9). Every self-hosted workspace runs on Workers and Durable Objects in the customer's account.
- **Apache 2.0 over time.** Each version converts to Apache 2.0 two years after its release, so a partner's long-term position is assured.
- **Open to partnership terms for a hosted offering.** The project welcomes working with a platform partner on a hosted offering, for example as a managed template or as part of an agents platform. The platform is already the one it runs on, and a partner-hosted offering would be the strongest distribution channel.

This section describes the license as written. It is not legal advice.

## 10. Roadmap

Short and sequenced. Each step depends on the one before.

1. **Now to the application (by 2027-02-22).** Finish M1:
   - the three-agent, two-machine demo (#8) `[[DEMO VIDEO LINK]]`;
   - README and the Deploy button (#9);
   - this memo.

   Run the service on this repository and on two or three design partners' repositories, and collect real numbers. `[[USAGE NUMBERS]]`
2. **Product foundations (next).**
   - Fix the flaky merge check alarm test (#48), so CI is a reliable gate.
   - Multi-tenancy: accounts, tenant-scoped workspaces, a multi-tenant GitHub App (#49).
   - OAuth for MCP, SSO for operators, and token expiry (#50).
   - Retention (#20) and path normalization (#37).
3. **v1.1 (M2).**
   - Merge queue support (#51).
   - Fair queue with ETAs (#13, #14).
   - Probe webhooks (#16), reachability (#19), and the sequence allocator (#15).
   - Escalation (#17) and the gate-verified merge check (#18).
4. **Hosted beta.** Free for small teams and paid per workspace, with metering from contention analytics (#24) and a status page.
5. **Later (M3).** Blackout windows (#21), declared properties (#22), and the reconciler (#23).

## Sources

**Project documents:** [design.md](design.md), [github-app.md](github-app.md), [mcp.md](mcp.md), [client.md](client.md), [prior-art.md](prior-art.md), [roadmap.md](roadmap.md), [LICENSE.md](../LICENSE.md).

**External sources:** these were consulted in December 2026. Descriptions of third-party projects reflect their own READMEs and listings.

- Cloudflare: [What are Durable Objects?](https://developers.cloudflare.com/durable-objects/concepts/what-are-durable-objects/), [Rules of Durable Objects](https://developers.cloudflare.com/durable-objects/best-practices/rules-of-durable-objects), [SQL storage API](https://developers.cloudflare.com/durable-objects/api/sql-storage), [Alarms API](https://developers.cloudflare.com/durable-objects/api/alarms), [Durable Objects pricing](https://developers.cloudflare.com/durable-objects/platform/pricing), [SQLite storage billing changelog](https://developers.cloudflare.com/changelog/2025-12-12-durable-objects-sqlite-storage-billing), [Build a remote MCP server](https://developers.cloudflare.com/agents/model-context-protocol/guides/remote-mcp-server/), [MCP authorization](https://developers.cloudflare.com/agents/model-context-protocol/authorization), [Secure MCP servers with Access](https://developers.cloudflare.com/cloudflare-one/access-controls/ai-controls/secure-mcp-servers/).
- GitHub: [Managing a merge queue](https://docs.github.com/en/enterprise-server@3.19/repositories/configuring-branches-and-merges-in-your-repository/configuring-pull-request-merges/managing-a-merge-queue).
- Agent tools and practice: [Claude Code agent teams](https://code.claude.com/docs/en/agent-teams), [Best background coding agents in 2026](https://alexcloudstar.com/blog/best-background-coding-agents-2026/), [Two AI coding agents (DZone)](https://dzone.com/articles/two-ai-coding-agents), [Parallel agent conflicts (flaviocopes.com)](https://flaviocopes.com/parallel-agent-conflicts/), [Git worktrees for parallel agents (Augment Code)](https://augmentcode.com/guides/git-worktrees-parallel-ai-agent-execution).
- Coordination projects: [MCP Agent Mail](https://github.com/Dicklesworthstone/mcp_agent_mail), [MCP Agent Mail (Rust)](https://github.com/Dicklesworthstone/mcp_agent_mail_rust), [coord](https://github.com/amittell/coord), [coord-mcp-server](https://pypi.org/project/coord-mcp-server/), [CoordinationHub](https://pypi.org/project/coordinationhub/), [Helix Agents distributed coordination](https://agents-abf5c3.gitlab.io/guide/distributed-coordination.html), [mcp-lock-manager](https://glama.ai/mcp/servers/maxwellplanck/mcp-lock-manager), [mcp-mcp-locks](https://glama.ai/mcp/servers/mattbaylor/mcp-mcp-locks).
- Distributed locking: [Kleppmann, "How to do distributed locking"](https://martin.kleppmann.com/2016/02/08/how-to-do-distributed-locking.html), [etcd concurrency API](https://etcd.io/docs/v3.4/dev-guide/api_concurrency_reference_v3/), and the foundations in [prior-art.md](prior-art.md#foundations).
- License: [SPDX: FSL-1.1-ALv2](https://spdx.org/licenses/FSL-1.1-ALv2.html), [fsl.software](https://fsl.software/).
