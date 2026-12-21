# Productization memo

*Agent Lock Manager: should it become a product? Prepared December 2026 for a technically literate decision-maker. The main memo takes 10–15 minutes to read. Implementation detail, Cloudflare architecture and issue references are in the [appendices](#appendix-a-what-is-built).*

**Evidence labels.** Each claim that carries weight is labelled with its standing:

- **[Fact]** is demonstrated in this repository or its deployment.
- **[Evidence]** is external and cited.
- **[Hypothesis]** is unproven and has to be validated.
- **[Plan]** is future work.

There are no customers, usage figures or quotes yet, and this memo invents none.

## Summary

Coding agents are moving from suggesting changes to acting on shared systems: they edit the same repository, run migrations, deploy, and recreate test environments. When several agents act at once, from different vendors and machines, nothing coordinates them. Agent Lock Manager is **vendor-neutral coordination and concurrency control for autonomous agents acting on shared, potentially destructive resources**. Its first wedge is the most visible collision: files, with an advisory check at merge time.

Three levels of maturity, kept distinct throughout:

| Level | What it is | Standing |
|---|---|---|
| **Exists today** | A deployed coordination service with expiring leases, takeover of stale holders, fencing tokens that downstream systems can check, a workspace-wide escalation for destructive operations, MCP access for agents, a CLI, a live dashboard, and a GitHub merge check. The merge check is required on this repository's `main`. | [Fact] |
| **Proposed product** | A hosted, vendor-neutral coordination service for teams running several agents, sold per workspace. | [Plan] |
| **Could emerge** | A broader control plane for how agents interact with shared engineering infrastructure (see [Vision](#11-vision-not-built)). | Vision only |

**The commercial thesis**

| Question | Answer | Standing |
|---|---|---|
| Who has the problem? | Teams with high agent density and contention: several concurrent agents, more than one vendor, shared repositories and environments, frequent shared-resource operations, costly collisions. Their platform or developer-experience team owns the fallout. | [Evidence] that the setup is common; [Hypothesis] that it is painful enough to buy for |
| How often, how expensive? | Unknown in numbers. Practitioners report overwrites, merge conflicts and shared-resource collisions as routine with parallel agents. A concurrent migration or deploy costs an incident, not a merge conflict. | [Evidence] for frequency, qualitatively; [Hypothesis] for cost |
| Why do current alternatives fall short? | Worktrees isolate files but not databases, deploys or environments, and they move collisions to merge time. Most coordination tools are local or advisory and cover only files and code. Vendor features coordinate only that vendor's agents. | [Evidence] |
| Why buy rather than build? | A lock is easy. Maintained coordination infrastructure is not: cross-machine authority, crash recovery, fencing, GitHub enforcement, identity, and someone on call. | [Hypothesis], argued in [Build vs. buy](#5-build-vs-buy) |
| Why does the advantage hold as vendors evolve? | Teams are likely to mix vendors and humans, and coordination must be neutral to cover all of them. Non-file resources and fencing sit outside any one vendor's product. | [Hypothesis], the main thing to validate |

**Recommendation.** Validate before building more: three design-partner teams, eight to twelve weeks, explicit proof and kill criteria ([Validation plan](#8-validation-plan)). Build the hosted product only if pilots confirm valuable prevented conflicts and at least one team makes a concrete paid commitment.

> **Placeholder: demo video.** `[[DEMO VIDEO LINK: three agents on two machines]]`

## 1. The problem

**Agents now act, in parallel, on shared things.** GitHub's Copilot coding agent turns issues into pull requests. OpenAI's Codex and Cursor run agents in cloud sandboxes, and Claude Code runs teams of local sessions [Evidence: [overview](https://alexcloudstar.com/blog/best-background-coding-agents-2026/), [Claude Code agent teams](https://code.claude.com/docs/en/agent-teams)]. Each vendor isolates its own agents in a container, VM or branch [Evidence: [DZone](https://dzone.com/articles/two-ai-coding-agents)]. None coordinates with another vendor's agents, another machine, or a person at a terminal.

**What goes wrong** [Evidence: [flaviocopes.com](https://flaviocopes.com/parallel-agent-conflicts/), [Augment Code](https://augmentcode.com/guides/git-worktrees-parallel-ai-agent-execution)]:

- **Files.** Agents overwrite each other's edits. With worktrees, the collision surfaces later, as a merge conflict resolved by hand.
- **Resources that are not files.** Two agents run the same migration, deploy over each other, or recreate the same test environment. Worktrees do nothing here.
- **Crashes.** An agent dies holding a lock file, and a person has to notice and clean up.
- **Late writes.** An agent paused past its lease wakes up and writes anyway. The textbook defence is fencing tokens checked by the resource [Evidence: [Kleppmann](https://martin.kleppmann.com/2016/02/08/how-to-do-distributed-locking.html)].

**Why it matters more over time** [Hypothesis]. Destructive cases grow with agent autonomy: deploys, migrations, pipelines, secret rotations, releases. A merge conflict costs minutes. A concurrent migration costs an incident.

**Illustrative economics, not measured customer data.** Two agents independently modifying a file may create a merge conflict that costs an engineer several minutes to resolve. Two agents independently running a staging migration or resetting a shared environment can invalidate hours of work or disrupt an entire team's testing. The economic case depends on how often the latter events occur, not merely how many file conflicts the service prevents.

**What is not known:** how often meaningful collisions happen, and what they cost. The validation plan measures this.

## 2. What exists today

All of the following is built, tested and merged **[Fact]**:

- **A coordination service** on Cloudflare Workers and Durable Objects, deployed to the owner's Cloudflare account. This repository uses it, with the advisory **Agent Lock Manager** merge check as a required status check on `main`.
- **Leases on any resource**: files and directories (Unicode-normalized, and case-insensitive where a workspace chooses), or named resources such as `migrations` or `deploy:staging`. Every lease has a heartbeat and an expiry, so a crashed agent's hold lapses without human help.
- **Deadlock-free acquisition** by a fixed resource order, so agents holding several resources cannot wait on each other in a cycle.
- **Takeover and fencing.** A lease can be taken over only when its heartbeat is stale and a probe confirms the resource is free. Where a probe is configured, the service calls it and only its signed answer counts; elsewhere the taker's assertion counts, labelled client-asserted. Every grant carries an increasing token, and the service answers whether a write under a token may go ahead. That stops late writes only where the downstream system checks the token when it writes.
- **Escalation for destructive operations.** Before a force-push, destructive migration or production deploy, an agent can ask for the whole workspace: new work stops, current holders finish, then every other claim, takeover and merge is refused until it ends. It has a short TTL and its own fencing token.
- **A ledger** of every change, committed together with the change, and safe retries of every write. Administrative actions name the credential that made them, and per-workspace retention bounds its size.
- **Agent access** through MCP (any MCP client, such as Claude Code or Cursor), a CLI that wraps commands (`alm claim migrations -- npm run migrate`), a typed client and an HTTP API.
- **A live dashboard** showing who holds what, and why.
- **GitHub merge check (advisory).** Where a repository makes the check required, a pull request does not merge while it reports that another agent holds a lease on a file the pull request changes, or, where the workspace requires it, that no passing gate result (tests and lint) is recorded for its exact head commit. The check updates itself when leases change. It can lag them, so it is a guard and not a guarantee.
- **Self-hosting** through a Deploy to Cloudflare button, designed for the free plan. It has not yet been verified end to end with a fresh account.
- **Scale of the build.** About 7,900 lines of TypeScript and 1,013 automated tests, including runtime tests against real Durable Object storage and a fake GitHub API (counting method in [Appendix A](#appendix-a-what-is-built)).

It has a first slice of multi-tenancy (issue 49): tenants own workspaces, each with its own administrator credential, and one tenant's credentials cannot read or change another's. It is **not** yet a hosted service: there is one operator, no SSO, billing, per-tenant quotas, data export or support. The operator secret cannot rotate or reset a tenant's credential, but whoever controls the Cloudflare account can read or change stored data (see [Security and reliability risks](#security-and-reliability-risks)). The techniques are decades old and credited in [prior-art.md](prior-art.md). For the design invariants see [Appendix A](#appendix-a-what-is-built), and for why Durable Objects fit see [Appendix B](#appendix-b-why-cloudflare-durable-objects).

## 3. Who buys, and how

**Segment by agent density and contention, not by company size** [Hypothesis]. The signals, roughly in order:

- the number of agents running concurrently;
- the number of agent vendors, plus people and CI;
- repositories and environments that agents share;
- how often agents run shared-resource operations such as migrations, deploys or environment resets;
- what a collision costs.

A small team running a dozen agents against one production database beats a large company whose agents touch only isolated repositories. Company size mainly shapes how they buy.

| Buyer | Their problem | How they buy | Standing |
|---|---|---|---|
| **Platform or developer-experience team** | Owns CI, deploys and shared environments. Gets paged when agents collide on them. Wants one control for every agent vendor the org allows. | Evaluates the self-hosted copy, then wants a hosted service with SSO and an SLA. Pays from a platform or tooling budget, often through procurement and a security review. | [Hypothesis] |
| **Engineering manager or tech lead** running several agents | Sees agents redo or undo each other's work. Wants it to stop without changing vendors. | Bottom-up: installs the GitHub App, adds an MCP line, and pays with a team card when the free tier is outgrown. | [Hypothesis] |
| **Builders of agent orchestrators** (secondary) | Need a lease and fencing primitive without running one. | API usage, possibly embedded. Partnership rather than seats. | [Hypothesis] |

The likely motion is **bottom-up adoption by a team, then expansion by the platform team** [Hypothesis]. The adoption path has four steps, each useful by itself, and none needs a change of agent vendor [Fact for the capabilities]:

1. Watch on the dashboard.
2. Wrap migrations and deploys in leases.
3. Require the merge check.
4. Have downstream systems check fencing tokens.

## 4. Competition and the moat

| Alternative | What it does well | Where it falls short for this problem | Standing |
|---|---|---|---|
| **Worktrees plus merge-time resolution** (status quo) | Free, built into git, no new service | Isolates files only. Migrations, deploys and environments still collide. Overlaps are found late. | [Evidence] |
| **A shared claims service**: [coord](https://github.com/amittell/coord) | The closest alternative: one service that several machines reach, with file, module and symbol claims, a wait queue, a pre-push hook, and optional pull request comments. Supports several agent tools. | Code claims only. No fencing tokens and no required merge check described. | [Evidence], as of December 2026 |
| **Local or advisory tools**: [MCP Agent Mail](https://github.com/Dicklesworthstone/mcp_agent_mail_rust), [CoordinationHub](https://pypi.org/project/coordinationhub/), [mcp-lock-manager](https://glama.ai/mcp/servers/maxwellplanck/mcp-lock-manager) and others ([prior-art.md](prior-art.md)) | Free and quick to try. Messaging, dashboards, commit-time guards. | By their own descriptions: advisory or cooperative, mostly local by default, mostly about files, no fencing. One framework, [Helix Agents](https://agents-abf5c3.gitlab.io/guide/distributed-coordination.html), does issue fencing tokens, as a library. | [Evidence], as of December 2026 |
| **Agent vendors' built-in coordination** (for example Claude Code agent teams' task claiming; Copilot, Codex and Cursor's per-task isolation) | Zero setup inside one product | Covers that vendor's agents only. No coordination with other vendors, people or CI. | [Evidence] today; [Hypothesis] that it stays so |
| **GitHub building it in** (for example file reservations for Copilot agents) | Owns the merge point and wide agent distribution | Would cover GitHub's surface. It may not cover deploys, migrations, other runners, or downstream fencing. | [Hypothesis]: the most serious threat |
| **General lock services** (etcd, ZooKeeper, Kubernetes Leases, Redis) | Mature primitives | Self-operated, and they know nothing of agents, paths, MCP or pull requests. | [Evidence] |
| **Build in-house** | Fits exactly | See [Build vs. buy](#5-build-vs-buy) | [Hypothesis] |

**The moat is a hypothesis to validate, not a claim.** It rests on three properties, each of which a vendor could copy, but none of which a single vendor is motivated to provide for its competitors:

1. **Cross-vendor, cross-machine authority.** One place where every agent, person and CI job claims, whoever built the agent. A shared service alone is not unique (coord is one). The combination with the next two is the bet, and it holds only if teams really mix vendors. *Validate:* count vendors per design-partner team.
2. **Non-file resources.** Deploys, migrations, environments and pipelines are outside the repository host's merge point. The built escalation is the concrete case: one agent's destructive operation stops every other participating agent, whatever its vendor, and every guarded merge. It proves the mechanism, not the need. *Validate:* the share of leases on non-file resources, and how often partners escalate.
3. **Fencing** that downstream systems check, so safety does not rest on agents behaving. It protects only systems that are wired to check. *Validate:* whether any partner wires a deploy or migration system to check tokens.

If teams standardise on one vendor with good-enough coordination, the thesis weakens sharply (a [kill signal](#validation-criteria-and-kill-signals)).

## 5. Build vs. buy

The pitch is **maintained coordination infrastructure**, not a locking algorithm. Simple internal solutions, such as a lock file, a lock row in an existing database or a pre-commit hook, are adequate for many teams, especially on one machine with one vendor. The product pays off once coordination crosses machines, vendors, resource types and enforcement boundaries, and someone has to own it for years.

| Capability | Build it yourself | Buy (proposed hosted service) |
|---|---|---|
| Cross-machine authority | Run and secure a reachable service for laptops, CI and vendor sandboxes | Hosted. One endpoint per workspace. |
| Agent integrations | Write and maintain an MCP server, CLI and client for each agent tool, and follow MCP's changes | MCP, CLI, client and HTTP included and kept current |
| Lease management | Heartbeats, expiry, clock handling, idempotent retries | Built and tested **[Fact]** |
| Crash recovery | Detect dead holders without stealing from slow ones | Expiry, stale-heartbeat takeover and signed server-side probes of the team's own endpoints **[Fact]** |
| Fencing | Tokens, plus a validation API for downstream systems | Built **[Fact]**; downstream systems must call it |
| GitHub integration | An App, webhook security, check runs, re-checks when leases change | Built **[Fact]** |
| Security and identity | Tokens, revocation, rate limits, prompt-injection hygiene, and later SSO | Tokens and hygiene built **[Fact]**, SSO planned **[Plan]** |
| Reliability and ownership | On-call, upgrades, incident response, audits | The vendor operates the service, handles upgrades and incident response, and provides the agreed reliability commitments **[Plan]** |

**The evidence on scope** [Fact]: a first version of the core alone is about 7,900 lines and 1,013 tests. [Hypothesis]: the larger cost is years of upkeep, on-call and security review for a tool that is not the team's product. The pilots must test whether buyers accept this.

## 6. Pricing and business model

**All pricing below is an unvalidated hypothesis.** No price has been tested with a buyer.

- **Free for small teams** [Hypothesis]: one workspace and a small agent band, feeding bottom-up adoption.
- **Paid per workspace, with agent bands** [Hypothesis]: for example tiers that include up to 5, up to 25, and more active agents. A workspace is predictable, and the bands track value that grows with agent count.
- **Per agent for larger organisations** [Hypothesis]: where dozens of agents span many repositories, a per-active-agent price may match how they budget and avoid penalising many small workspaces.
- **Enterprise on request** [Hypothesis]: SSO, audit export, retention and an SLA.
- **Not billed:** lease-hours, which are hard to predict and penalise careful long holds.

**Operating costs: platform costs are not the business's costs.** The Cloudflare bill is likely small ([Appendix D](#appendix-d-platform-cost-notes)). The real costs of a SaaS are elsewhere [Hypothesis, to be estimated before launch]:

- **Support and customer success**, including onboarding each team's agents.
- **Security:** vulnerability management, penetration tests, security questionnaires and reviews from buyers' teams.
- **Incident response:** on-call for a service that sits in front of merges and deploys.
- **Billing:** payment processing, tax and invoicing.
- **Compliance:** SOC 2 or a similar attestation, a data processing agreement, data residency questions. Enterprise buyers are likely to expect these.
- **Legal and insurance.**

So the hosted product needs paying teams, not just free installs.

## 7. Licensing and partnership

The project is **source-available** under FSL-1.1-ALv2, the Functional Source License, a fair-source license that is not OSI-approved [Evidence: [SPDX](https://spdx.org/licenses/FSL-1.1-ALv2.html), [fsl.software](https://fsl.software/)]:

- Anyone may use, modify and self-host it for any purpose other than a competing commercial offering. Hosted commercial offerings are reserved to the licensor.
- **Each version converts to Apache 2.0 two years after its release.**
- The project is **open to partnership terms for a hosted offering**, for example with a platform partner such as Cloudflare, whose Workers and Durable Objects it already runs on.

This describes the license as written. It is not legal advice.

## 8. Validation plan

**Design partners.** Recruit **three teams**, each running several agents on shared repositories across more than one machine, ideally with more than one vendor. **At least one must have meaningful non-file contention**, such as migrations, deploys or shared environments, so the pilots test the infrastructure thesis and not only file locking. Each pilot runs **eight to twelve weeks** and draws on three sources of evidence:

1. **History:** incidents, merge conflicts and rework from the previous 30–60 days, from the team's tracker and git history.
2. **Watch-only observation:** two weeks of leases and holders recorded with nothing enforced. This undercounts if agents don't claim reliably, so it sets a floor, not the true rate.
3. **Enforced operation:** leases on migrations and deploys, and the merge check required.

**Contention is not prevention.** A *denied claim* or a blocked merge is evidence of contention. A *confirmed prevented conflict* is one the team reviews and agrees would have collided. Only the second counts as value.

**Installation and usage are not product-market fit.** They show interest, not need or willingness to pay.

| Dimension | What is assessed | What would count as proof |
|---|---|---|
| **Technical** | Correctness: no two conflicting holders ever, checked from the ledger. Reliability: uptime and claim latency from each partner's machines. Coverage: machines and vendors per team. | Zero safety violations. Latency low enough that agents don't route around it. Cross-machine use at every partner, and cross-vendor use at one or more. |
| **Operational** | Value of confirmed prevented conflicts, judged on frequency, severity of the potential consequence, engineering time saved, and operational or financial exposure avoided. Crash recoveries. Friction: waits, refused orders, false blocks, opt-outs. | Each partner judges the value clearly above the friction, and most keep enforcement on after the pilot. No single numeric threshold: a rare prevented production incident can outweigh many small merge conflicts. |
| **Commercial** | Whether the customer would budget for that value: willingness-to-pay interviews with the budget owner, the budget line, purchasing intent. | At least one partner makes a concrete paid commitment: ideally a signed paid pilot; alternatively, written purchase intent naming the budget owner, price, and expected purchasing date. Verbal willingness to pay is useful interview evidence, but does not count as commercial proof. |

### Validation criteria and kill signals

Each of these observable results would weaken or kill the thesis:

- **Too little contention.** Partners confirm few prevented conflicts of consequence, even with several agents.
- **The status quo is good enough.** Teams prefer isolated worktrees plus merge-time resolution, and judge the coordination not worth the step.
- **Agents don't claim reliably**, so only the merge check works, and a cheaper merge-only tool would do.
- **Friction outweighs benefit.** Setup, ordering rules or waiting cost more than they save.
- **Internal alternatives are good enough.** A partner's own script or lock covers its real cases.
- **Liked but not bought.** Teams use it happily but no budget owner will pay.
- **Vendor coordination wins.** Teams standardise on one vendor whose coordination suffices, or GitHub ships it.

Two or more of these across the partners means stop, or narrow the product, before building the hosted service.

## 9. What's missing, in priority order

Ordered by what blocks the next step (issues in [Appendix C](#appendix-c-gaps-and-documented-limitations)).

1. **Before design-partner pilots:**
   - the demo video (the demo itself is built);
   - measurement of the validation metrics;
   - a tenant per partner on the existing deployment (built, issue 49: each partner administers its own workspaces and the operator secret is not shared with them; since issue 70 the operator never holds a tenant's credential: it hands over a one-time enrollment code, and cannot rotate or reset the credential).
2. **Before charging anyone:**
   - **Multi-tenancy and per-tenant isolation.** The isolation boundary is built (issue 49): tenants, per-tenant administrators, workspaces owned by a tenant, GitHub installations bound to a tenant, suspension and credential rotation, with the tenant in every ledger actor. Still open before charging: per-tenant quotas and rate limits, billing, data export, a per-tenant GitHub repository mapping. (Tenant and workspace deletion is built: issue 71. A credential the operator cannot rotate is built: issue 70.)
   - **SSO for operators and OAuth for agents**, plus expiring tokens.
   - **Merge queue support.** Large teams use merge queues, and the check cannot be required in one yet.
   - **Data retention.** Built: the ledger and nonce table are bounded per workspace (issue 20). Archiving old ledger rows is not.
   - **Billing.**
3. **Driven by pilot evidence, not before:**
   - a fair wait queue and estimated waits;
   - analytics.

### Security and reliability risks

Core product risks, not all solved before the pilots, which run on the project's own single-operator deployment. With the first slice of tenants built (issue 49), a pilot partner can be a tenant that administers its own workspaces without ever holding the operator secret. Since issue 70 the operator can no longer rotate a tenant's credential, so it cannot reach an enrolled tenant's data (see the last item below).

- **Outage behaviour today** [Fact]:
  - The CLI and client fail closed. Without a grant the command does not start, and if heartbeats fail for longer than the lease's TTL, the CLI stops the command.
  - An agent using MCP gets a tool error, and whether it stops is up to the agent, which in practice may mean it carries on.
  - The merge check fails closed on a new push: if the Worker misses the webhook, GitHub does not redeliver it automatically [Evidence: [GitHub](https://docs.github.com/en/webhooks/using-webhooks/handling-failed-webhook-deliveries)], so a required check stays pending.
  - After a lease change, the merge check retries posting to GitHub indefinitely. After eight failures it replaces a pass it cannot keep current with a failing run; if GitHub accepts nothing, the last result stands until it answers.
- **Recovery from inconsistent state.** Each change commits with its ledger row, and a malformed lease counts as lapsed. But there is no export, restore, or reconciliation against git yet.
- **Tenant boundaries** (issue 49) [Fact]:
  - A tenant's credentials open only that tenant's workspaces. The Worker checks the tenant against a registry before it routes, and each workspace's Durable Object checks it again against the one tenant it belongs to, so a bug in one layer alone does not cross tenants. The check covers REST, MCP, the dashboard WebSocket, the GitHub webhook and probes, and the tests try every route with every other credential.
  - Unknown tenants and workspaces are indistinguishable from a bad token, so ids cannot be enumerated.
  - Within a tenant, workspaces are the only boundary: its administrator sees all of its workspaces.
  - Not built: per-tenant quotas, so one tenant can still use a share of the shared Worker's capacity, and a flood of requests for one tenant lands on the same registry object as everyone else's.
  - Workspaces that existed before tenants form the `default` tenant, which the operator secret still administers.
- **Auditability of overrides.** Admin and operator actions are now attributed in the ledger (the admin token's id, or `operator`), though a row names a credential, not a person.
- **A compromised operator credential** [Fact], what remains after issue 49:
  - It can **create a tenant**, which yields a one-time enrollment code, not a credential. Since issue 70 it cannot rotate or reset a tenant's credential (403), and cannot issue a new code once the tenant has enrolled. An operator that redeemed a code before the tenant would become that tenant's administrator, but the tenant's own redemption then fails and both see `tenant_enrolled` and `tenant_enrollment_refused`, so the tenant does not start on a tenant someone else holds. It can still suspend any tenant and administers the default tenant, so the operator secret is still a deployment-wide secret.
  - What changed: it no longer opens a tenant's workspaces directly, so day-to-day work does not need it and it need not be shared with customers, and it has no way into an enrolled tenant's workspaces.
  - It can suspend any tenant, bind a GitHub installation to a tenant, and in the default tenant do everything it could before: mint admin tokens, issue tokens for existing agents and act as them, revoke agents (releasing their leases), and read all state.
  - Rotating the secret closes dashboard sockets opened with it in the default tenant, but tokens minted with it stay valid until they are revoked.
  - Not built: customer-held keys and tenant approval of operator actions. Treat the operator secret like a root key: hold it in one place. A tenant that loses both its credential and its recovery code is deleted and onboarded again (issue 68's recovery policy).

## 10. Roadmap: validation before features

| Phase | Gate to pass | Work |
|---|---|---|
| **0. Prepare** (now to 2027-02-22) [Plan] | Demo recorded; three partners committed | Demo video; validation metrics; recruit partners |
| **1. Validate** (8–12 weeks) [Plan] | The proof criteria in section 8 are met and no more than one kill signal appears | History, watch-only, then enforcement; review of prevented conflicts; willingness-to-pay interviews; aim for one paid pilot |
| **2. Foundations** (only if phase 1 passes) [Plan] | Partners can be charged safely | Multi-tenancy, SSO and OAuth, merge queues, ledger archiving, billing |
| **3. Hosted beta** [Plan] | Paying teams beyond the partners | Free and paid tiers, status page, support process |
| **4. Expand** [Plan] | Evidence of demand for each feature | Features from section 9's third group, in the order pilots ask for them |

If phase 1 fails, the fallback is to keep the self-hosted project as a tool, not a business.

## 11. Vision (not built)

*Everything in this section is a possible future direction. None of it exists, and none is planned until validation succeeds.*

If coordination proves valuable, it could grow into a **control plane for how agents interact with shared engineering infrastructure**:

- policies on which agents may touch which resources, and when;
- human approval for destructive operations (today an agent escalates on its own decision);
- a single audit trail across vendors;
- blackout windows;
- integrations that make deploy, migration and release systems check leases and tokens themselves.

Whether anyone wants this is unknown.

---

# Appendices

## Appendix A: What is built

Design invariants, condensed from [design.md](design.md#invariants):

1. **The lock is the safety property.** Messages, dashboards and the merge check are hints.
2. **Deadlock freedom by ordering.** Resources are totally ordered by `(rank, key)`. A claim must lie strictly after everything the agent holds. Path keys take up spans of the order. Shared-to-exclusive upgrades are refused unless they can be granted at once (#35). Takeovers pass the same ranking check (#34). The workspace escalation sorts before every resource, so only an agent holding nothing may ask for it, and holders are never stopped mid-sequence (#17).
3. **Leases expire.** A lease is live while `heartbeatAt + ttlMs > now`. A lapsed lease blocks no one, even before the alarm sweeps it.
4. **Takeover needs two signals:** a heartbeat older than `staleFactor × interval` (3 × 60 s by default) and a probe confirming the resource is free. Where an admin has configured a probe for the key, the service calls that https endpoint (HMAC-signed, bounded timeout and retries, SSRF-checked URL) and only its signed answer counts. Elsewhere the client's `probeConfirmedFree` counts, labelled client-asserted in the result and the ledger (#16). The taker must also pass the ranking check.
5. **Fencing.** Every grant or takeover, and an escalation when it becomes active, issues a strictly increasing token. An active escalation's token covers every key. `POST fence` is a read-only check: valid when a live lease with that token covers the key, including a covering path lease (#36). It protects a write only if the downstream system calls it at write time. Ideally that system also rejects tokens lower than the highest it has seen.
6. **One clock.** The service stamps every time.
7. **Transactional ledger.** Each change and its ledger row commit in one SQLite transaction. The engine accepts only events from a closed list (`LEDGER_EVENTS`, `src/core/types.ts`). Administrative rows name the acting credential: an admin token's id, or `operator` (#56). Retention prunes rows by age and count in small batches from the alarm, never rows a live lease or the merge check still needs, and logs each prune (#20).
8. **Idempotent mutations.** `claim`, `takeover` and `escalate` take a nonce, honoured for a retry window (24 hours by default).
9. **Agent text is data.** It is bounded and validated on input, and wrapped as `untrusted_text` on output (#11).
10. **Identity comes from the credential**, never from the request body.

**Interfaces.**
- HTTP API under `/v1/workspaces/<workspace>/`.
- Stateless MCP endpoint at `/mcp/<workspace>`, built on the Agents SDK's `createMcpHandler` ([mcp.md](mcp.md)).
- `alm` CLI and typed client ([client.md](client.md)).
- Live dashboard over a hibernating WebSocket.
- Operator, admin and agent tokens, stored as hashes. Revoking an agent's last token releases its leases. Per-token and per-workspace rate limits.
- Per-workspace settings: path case, merge gate, retention. Admins configure probes per key prefix.

**Paths** (#37). Keys and changed-file names are compared in NFC, one function for every comparison. Case is a workspace setting: `sensitive` by default, as git compares, or `insensitive` for Windows and macOS checkouts.

**Merge check** ([github-app.md](github-app.md)):
- Each changed file, and the old name of a renamed one, is checked as `path:<file>`.
- Another agent's live lease covering the file fails the check.
- The pull request's own agent, named by branch or an `ALM-Agent:` line, and bound to a GitHub login with `meta.github`, is exempt from its own leases.
- An `ALM-Fence:` line fails the check if the lease was superseded.
- Green gate (#18): agents record a gate result for an exact commit SHA. With `mergeGate: required` (default `off`), the check passes only when results for the head SHA from the change's own agent or a designated CI agent have all passed.
- An active escalation held by another agent fails every pull request (#17).
- It re-checks when overlapping leases, gate results, settings or escalations change. GitHub I/O runs in the Durable Object's alarm, retried without giving up; after eight failures a pass it cannot keep current is replaced by a failing run, if GitHub accepts one (#57).
- The webhook is verified by HMAC and reaches the Durable Object over RPC.

**Tests.** Three Vitest projects: Node with an in-memory store; workerd with real SQLite in open mode; workerd with the operator secret and a fake GitHub API, which also holds the cross-tenant matrix (issue 49). CI runs typecheck, tests and a Worker bundle.

**How the figures were counted** (2026-12-20, on `main` at `f8dfdc0`):
- Tests: `npm run check` runs 1,013 tests in 43 files, all passing in CI.
- Lines: `wc -l` over the 28 tracked `src/**/*.ts` files gives 7,866 lines, or 5,637 without blank and comment-only lines.

## Appendix B: Why Cloudflare Durable Objects

| Need | Platform piece | Use here |
|---|---|---|
| One serialized authority per workspace, reachable from anywhere | Durable Objects: globally unique, addressable by name, one request at a time ([docs](https://developers.cloudflare.com/durable-objects/concepts/what-are-durable-objects/)) | `idFromName(workspace)`; no consensus cluster to run |
| State and history that agree | SQLite storage with synchronous transactions ([SQL API](https://developers.cloudflare.com/durable-objects/api/sql-storage)) | Change and ledger row in one transaction |
| Expiry without people | Alarms, at least once, with retries ([Alarms API](https://developers.cloudflare.com/durable-objects/api/alarms)) | Sweep lapsed leases, prune the ledger, post merge checks, re-arm. Treated as a wake-up, not as a clock. |
| Live views with no idle cost | WebSocket hibernation | Dashboard |
| MCP for agents | Agents SDK `createMcpHandler` ([guide](https://developers.cloudflare.com/agents/model-context-protocol/guides/remote-mcp-server/)) | Stateless, so no tokens are persisted |
| SSO and OAuth (planned) | Cloudflare Access, Workers OAuth Provider ([Access for MCP](https://developers.cloudflare.com/cloudflare-one/access-controls/ai-controls/secure-mcp-servers/), [MCP authorization](https://developers.cloudflare.com/agents/model-context-protocol/authorization)) | Not used yet (#50) |

One object per unit of coordination matches Cloudflare's own guidance, and a single object handles roughly hundreds to a thousand simple requests per second ([Rules of Durable Objects](https://developers.cloudflare.com/durable-objects/best-practices/rules-of-durable-objects)). One repository's agents are far below that. The engine itself is runtime-agnostic, behind a store interface.

## Appendix C: Gaps and documented limitations

| Gap | Issue | Priority (section 9) |
|---|---|---|
| Demo video (the demo, #8, is built) | none | Before pilots |
| Multi-tenancy: isolation boundary and deletion built; quotas, billing, export, per-tenant repository mapping and customer-held keys not | #49 | Before charging |
| OAuth and SSO; token expiry | #50 | Before charging |
| Merge queues (`merge_group`) | #51 | Before charging |
| Ledger archiving to R2 and paginated ledger reads (retention itself is built: age and row limits, a nonce window; each heartbeat still adds a row, about 1,440 per agent-day, until pruned) | #20 | Before charging |
| Contention analytics (also the pilot metrics) | #24 | Pilot metrics first, product analytics later |
| Fair wait queue; ETAs to waiters | #13, #14 | Evidence-driven |
| Sequence allocator | #15 | Evidence-driven |
| Reachability: agents gone dark (in review, not on `main`) | #19 | Evidence-driven |
| Blackout windows, declared properties, reconciler | #21, #22, #23 | Vision |

Other documented limitations ([design.md](design.md#known-limitations-v01), [github-app.md](github-app.md#limitations)):
- Any agent token can read the whole workspace, and merge check output is public on public repositories.
- Anonymous floods are left to Cloudflare's edge protections.
- Homoglyphs are accepted.
- Probes are webhooks the team hosts, with no built-in checks. Without one, takeover rests on the client's assertion.
- Any agent may escalate, and a drain lasts as long as current holders take.
- The ledger `actor` names a credential, not a person.
- Overlap checks and sweeps are linear in live leases.
- The merge check lags lease changes by seconds, fails pull requests over 3,000 files, and cannot be re-run on fork pull requests.
- File names containing `[` or `{` can be locked only through a parent directory or a glob.

## Appendix D: Platform cost notes

- The Workers Free plan includes SQLite-backed Durable Objects: 100,000 requests a day and 5 GB of storage. Paid SQLite storage is billed per row read and written and per GB-month ([pricing](https://developers.cloudflare.com/durable-objects/platform/pricing), [billing changelog](https://developers.cloudflare.com/changelog/2025-12-12-durable-objects-sqlite-storage-billing)).
- One heartbeat a minute is about 1,440 requests per agent-day. A heartbeat refreshes all of an agent's leases in one call and writes one ledger row. A ten-agent team's heartbeats fit the free daily request allowance.
- Idle workspaces use no compute. Hibernated dashboard sockets cost no duration.
- The pilots should measure requests and rows written per agent-day, to replace these estimates.

## Sources

**Project documents:** [design.md](design.md), [github-app.md](github-app.md), [mcp.md](mcp.md), [client.md](client.md), [prior-art.md](prior-art.md), [roadmap.md](roadmap.md), [LICENSE.md](../LICENSE.md).

**External sources**, consulted in December 2026. Descriptions of third-party projects follow their own READMEs and listings as of December 2026.

- Cloudflare: [What are Durable Objects?](https://developers.cloudflare.com/durable-objects/concepts/what-are-durable-objects/), [Rules of Durable Objects](https://developers.cloudflare.com/durable-objects/best-practices/rules-of-durable-objects), [SQL storage API](https://developers.cloudflare.com/durable-objects/api/sql-storage), [Alarms API](https://developers.cloudflare.com/durable-objects/api/alarms), [Durable Objects pricing](https://developers.cloudflare.com/durable-objects/platform/pricing), [SQLite storage billing changelog](https://developers.cloudflare.com/changelog/2025-12-12-durable-objects-sqlite-storage-billing), [Build a remote MCP server](https://developers.cloudflare.com/agents/model-context-protocol/guides/remote-mcp-server/), [MCP authorization](https://developers.cloudflare.com/agents/model-context-protocol/authorization), [Secure MCP servers with Access](https://developers.cloudflare.com/cloudflare-one/access-controls/ai-controls/secure-mcp-servers/).
- GitHub: [Managing a merge queue](https://docs.github.com/en/enterprise-server@3.19/repositories/configuring-branches-and-merges-in-your-repository/configuring-pull-request-merges/managing-a-merge-queue), [Handling failed webhook deliveries](https://docs.github.com/en/webhooks/using-webhooks/handling-failed-webhook-deliveries).
- Agent tools and practice: [Claude Code agent teams](https://code.claude.com/docs/en/agent-teams), [Best background coding agents in 2026](https://alexcloudstar.com/blog/best-background-coding-agents-2026/), [Two AI coding agents (DZone)](https://dzone.com/articles/two-ai-coding-agents), [Parallel agent conflicts (flaviocopes.com)](https://flaviocopes.com/parallel-agent-conflicts/), [Git worktrees for parallel agents (Augment Code)](https://augmentcode.com/guides/git-worktrees-parallel-ai-agent-execution).
- Coordination projects: [MCP Agent Mail](https://github.com/Dicklesworthstone/mcp_agent_mail), [MCP Agent Mail (Rust)](https://github.com/Dicklesworthstone/mcp_agent_mail_rust), [coord](https://github.com/amittell/coord), [coord-mcp-server](https://pypi.org/project/coord-mcp-server/), [CoordinationHub](https://pypi.org/project/coordinationhub/), [Helix Agents distributed coordination](https://agents-abf5c3.gitlab.io/guide/distributed-coordination.html), [mcp-lock-manager](https://glama.ai/mcp/servers/maxwellplanck/mcp-lock-manager), [mcp-mcp-locks](https://glama.ai/mcp/servers/mattbaylor/mcp-mcp-locks).
- Distributed locking: [Kleppmann, "How to do distributed locking"](https://martin.kleppmann.com/2016/02/08/how-to-do-distributed-locking.html), [etcd concurrency API](https://etcd.io/docs/v3.4/dev-guide/api_concurrency_reference_v3/), and the foundations in [prior-art.md](prior-art.md#foundations).
- License: [SPDX: FSL-1.1-ALv2](https://spdx.org/licenses/FSL-1.1-ALv2.html), [fsl.software](https://fsl.software/).
