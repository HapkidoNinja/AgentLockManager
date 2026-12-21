# Productization memo

*Agent Lock Manager: should it become a product? Prepared December 2026 for a technically literate decision-maker. The main memo takes 10–15 minutes to read. Implementation detail, Cloudflare architecture and issue references are in the [appendices](#appendix-a-what-is-built).*

**Evidence labels.** Each claim that carries weight is labelled with its standing:

- **[Fact]** is demonstrated in this repository or its deployment.
- **[Evidence]** is external and cited.
- **[Hypothesis]** is unproven and has to be validated.
- **[Plan]** is future work.

There are no customers, usage figures or quotes yet, and this memo invents none.

## Summary

Coding agents are moving from suggesting changes to acting on shared systems: they edit the same repository, run migrations, deploy, and recreate test environments. When several agents act at once, from different vendors and machines, nothing coordinates them. Agent Lock Manager is **vendor-neutral coordination and concurrency control for autonomous agents acting on shared, potentially destructive resources**. Its first wedge is the most visible collision: files, with enforcement at merge time.

Three levels of maturity, kept distinct throughout:

| Level | What it is | Standing |
|---|---|---|
| **Exists today** | A deployed coordination service with leases, crash recovery, fencing tokens, MCP access for agents, a CLI, a live dashboard, and a GitHub merge check. The merge check is required on this repository's `main`. | [Fact] |
| **Proposed product** | A hosted, vendor-neutral coordination service for teams running several agents, sold per workspace. | [Plan] |
| **Could emerge** | A broader control plane for how agents interact with shared engineering infrastructure (see [Vision](#11-vision-not-built)). | Vision only |

**The commercial thesis**

| Question | Answer | Standing |
|---|---|---|
| Who has the problem? | Teams with three or more agents working on one repository across machines or vendors. Their platform or developer-experience team owns the fallout. | [Evidence] that the setup is common; [Hypothesis] that it is painful enough to buy for |
| How often, how expensive? | Unknown in numbers. Practitioners report overwrites, merge conflicts and shared-resource collisions as routine with parallel agents. The cost of one bad concurrent migration or deploy is an incident, not a merge conflict. | [Evidence] for frequency, qualitatively; [Hypothesis] for cost |
| Why do current alternatives fall short? | Worktrees isolate files but not databases, deploys or environments, and they move collisions to merge time. Local lock servers stop at one machine. Vendor features coordinate only that vendor's agents. | [Evidence] |
| Why buy rather than build? | A lock is easy. Maintained coordination infrastructure is not: cross-machine authority, crash recovery, fencing, GitHub enforcement, identity, and someone on call. | [Hypothesis], argued in [Build vs. buy](#5-build-vs-buy) |
| Why does the advantage hold as vendors evolve? | Teams are likely to mix vendors and humans, and coordination must be neutral to cover all of them. Non-file resources and fencing sit outside any one vendor's product. | [Hypothesis], the main thing to validate |

**Recommendation.** Validate before building more. Recruit three design-partner teams and run an eight- to twelve-week pilot with explicit proof and kill criteria ([Validation plan](#8-validation-plan)). Build the hosted product only if the pilots show meaningful prevented conflicts and at least one team willing to pay.

> **Placeholder: demo video.** `[[DEMO VIDEO LINK: three agents on two machines]]`

## 1. The problem

**Agents now act, in parallel, on shared things.** GitHub's Copilot coding agent turns issues into pull requests. OpenAI's Codex and Cursor run agents in cloud sandboxes, and Claude Code runs teams of local sessions [Evidence: [overview](https://alexcloudstar.com/blog/best-background-coding-agents-2026/), [Claude Code agent teams](https://code.claude.com/docs/en/agent-teams)]. Each vendor isolates its own agents in a container, VM or branch [Evidence: [DZone](https://dzone.com/articles/two-ai-coding-agents)]. None coordinates with another vendor's agents, another machine, or a person at a terminal.

**What goes wrong** [Evidence: [flaviocopes.com](https://flaviocopes.com/parallel-agent-conflicts/), [Augment Code](https://augmentcode.com/guides/git-worktrees-parallel-ai-agent-execution)]:

- **Files.** Agents overwrite each other's edits. With worktrees, the collision surfaces later, as a merge conflict resolved by hand.
- **Resources that are not files.** Two agents run the same migration, deploy over each other, or recreate the same test environment. Worktrees do nothing here.
- **Crashes.** An agent dies holding a lock file, and a person has to notice and clean up.
- **Late writes.** An agent paused past its lease wakes up and writes anyway. The textbook defence is fencing tokens checked by the resource [Evidence: [Kleppmann](https://martin.kleppmann.com/2016/02/08/how-to-do-distributed-locking.html)].

**Why it matters more over time** [Hypothesis]. The destructive cases grow with agent autonomy: deploys, migrations, pipelines, secret rotations, releases. A merge conflict costs minutes. A concurrent migration or a deploy over a deploy costs an incident. The common advice, to split work so agents never overlap, is a plan rather than a guarantee, and it breaks when work becomes interdependent.

**What is not known.** How often meaningful collisions happen per team per week, and what they cost. The validation plan exists to measure this.

## 2. What exists today

All of the following is built, tested and merged **[Fact]**:

- **A coordination service** on Cloudflare Workers and Durable Objects, deployed to the owner's Cloudflare account. It enforces coordination on this repository, where the **Agent Lock Manager** merge check is a required status check on `main`.
- **Leases on any resource**: files and directories, or named resources such as `migrations` or `deploy:staging`. Every lease has a heartbeat and an expiry, so a crashed agent's hold lapses without human help.
- **Deadlock-free acquisition** by a fixed resource order, so agents holding several resources cannot wait on each other in a cycle.
- **Safe takeover and fencing.** A dead holder's lease can be taken over only when two independent signals agree. Every grant carries an increasing token that downstream systems can check, which stops late writes.
- **A ledger** of every change, committed together with the change, and safe retries of every write.
- **Agent access** through MCP (any MCP client, such as Claude Code or Cursor), a CLI that wraps commands (`alm claim migrations -- npm run migrate`), a typed client and an HTTP API.
- **A live dashboard** showing who holds what, and why.
- **GitHub enforcement.** A pull request cannot merge while another agent holds a lease on a file it changes. The check updates itself when leases change.
- **Self-hosting in one click** through a Deploy to Cloudflare button, on the free plan.
- **Scale of the build.** About 5,300 lines of TypeScript and 667 automated tests, including runtime tests against the real Durable Object storage and a fake GitHub API.

What this is **not** yet: a multi-tenant hosted service, with SSO, billing and support. The techniques are decades old and credited in [prior-art.md](prior-art.md). The engineering is in applying them to agents, across machines, with enforcement. [Appendix A](#appendix-a-what-is-built) has the design invariants, and [Appendix B](#appendix-b-why-cloudflare-durable-objects) explains why Durable Objects fit.

## 3. Who buys, and how

| Buyer | Their problem | How they buy | Standing |
|---|---|---|---|
| **Platform or developer-experience team** in an engineering org with 50 or more engineers | Owns CI, deploys and shared environments. Gets paged when agents collide on them. Wants one control that works for every agent vendor the org allows. | Evaluates the self-hosted copy, then wants a hosted service with SSO and an SLA. Pays from the platform or tooling budget, often through procurement and a security review. | [Hypothesis] |
| **Engineering manager or tech lead** running several agents on one team | Sees agents redo or undo each other's work. Wants it to stop without changing vendors. | Bottom-up: installs the GitHub App, adds an MCP line, and pays with a team card if the free tier is outgrown. | [Hypothesis] |
| **Builders of agent orchestrators and frameworks** (secondary) | Need a lease and fencing primitive and would rather not run one. One framework already ships a Durable Object lock manager [Evidence: [Helix Agents](https://agents-abf5c3.gitlab.io/guide/distributed-coordination.html)]. | API usage, possibly embedded. Partnership rather than seats. | [Hypothesis] |

The likely motion is **bottom-up adoption by a team, then expansion by the platform team** [Hypothesis]. The adoption path is built so that each step works by itself [Fact for the capabilities]:

1. **Watch.** Install the GitHub App, point agents at the MCP endpoint, and see who holds what on the dashboard.
2. **Guard the dangerous resources.** Wrap migrations and deploys in a lease with the CLI.
3. **Enforce at merge.** Make the check required, and bind each agent to its GitHub login.
4. **Fence writes.** Deploy and migration systems reject stale tokens.

None of these steps requires changing agent vendors.

## 4. Competition and the moat

| Alternative | What it does well | Where it falls short for this problem | Standing |
|---|---|---|---|
| **Worktrees plus merge-time resolution** (status quo) | Free, built into git, no new service | Isolates files only. Migrations, deploys and environments still collide. Overlaps are found late. | [Evidence] |
| **Local coordination tools**: [MCP Agent Mail](https://github.com/Dicklesworthstone/mcp_agent_mail), [coord](https://github.com/amittell/coord), [CoordinationHub](https://pypi.org/project/coordinationhub/), [mcp-lock-manager](https://glama.ai/mcp/servers/maxwellplanck/mcp-lock-manager) and others ([prior-art.md](prior-art.md)) | Free and quick to try. Some add messaging, a dashboard or a pre-commit guard. | By their own descriptions, mostly one host or one team's server, advisory reservations, and files only. Few have fencing or merge enforcement. | [Evidence] |
| **Agent vendors' built-in coordination** (for example Claude Code agent teams' task claiming; Copilot, Codex and Cursor's per-task isolation) | Zero setup inside one product | Covers that vendor's agents only. No coordination with other vendors, people or CI. | [Evidence] today; [Hypothesis] that it stays so |
| **GitHub building it in** (for example file reservations for Copilot agents, or a native merge rule) | Owns the merge point and the biggest agent distribution | Would cover GitHub's surface. Unclear whether it would cover deploys, migrations, non-GitHub runners, or fencing in downstream systems. | [Hypothesis]: the most serious threat |
| **General lock services** (etcd, ZooKeeper, Kubernetes Leases, Redis) | Mature primitives | Self-operated. No agents, file paths, MCP or pull requests. Redis locks lack fencing [Evidence: [Kleppmann](https://martin.kleppmann.com/2016/02/08/how-to-do-distributed-locking.html)]. | [Evidence] |
| **Build in-house** | Fits exactly | See [Build vs. buy](#5-build-vs-buy) | [Hypothesis] |

**The moat is a hypothesis to validate, not a claim.** It rests on three properties, each of which a vendor could copy, but none of which a single vendor is motivated to provide for its competitors:

1. **Cross-vendor, cross-machine authority.** One place where every agent, person and CI job claims, whoever built the agent. This holds only if teams really mix vendors. *Validate:* count vendors per design-partner team.
2. **Non-file resources.** Deploys, migrations, environments and pipelines are outside the repository host's merge point. *Validate:* the share of leases on non-file resources.
3. **Fencing** that downstream systems check, so safety does not rest on agents behaving. *Validate:* whether any partner wires a deploy or migration system to check tokens.

If vendors or GitHub ship good-enough coordination and teams standardise on one vendor, the thesis weakens sharply. That is a kill signal in [section 8](#validation-criteria-and-kill-signals).

## 5. Build vs. buy

The pitch is **maintained coordination infrastructure**, not a locking algorithm. A team can write a Redis lock and a pre-commit hook in a day. The question is what it costs to own everything around it over years.

| Capability | Build it yourself | Buy (proposed hosted service) |
|---|---|---|
| Cross-machine authority | Run and secure a reachable service for laptops, CI and vendor sandboxes | Hosted. One endpoint per workspace. |
| Agent integrations | Write and maintain an MCP server, CLI and client for each agent tool, and follow MCP's changes | MCP, CLI, client and HTTP included and kept current |
| Lease management | Heartbeats, expiry, clock handling, idempotent retries | Built and tested **[Fact]** |
| Crash recovery | Detect dead holders without stealing from slow ones | Two-signal takeover **[Fact]** |
| Fencing | Tokens, plus a validation API for downstream systems | Built **[Fact]** |
| GitHub integration | An App, webhook security, check runs, re-checks when leases change | Built **[Fact]** |
| Security and identity | Tokens, revocation, rate limits, prompt-injection hygiene, and later SSO | Tokens and hygiene built **[Fact]**, SSO planned **[Plan]** |
| Reliability and ownership | On-call, upgrades, incident response, audits | The vendor's job **[Plan]** |

**The evidence on scope** [Fact]: a first version of only the core is about 5,300 lines and 667 tests. [Hypothesis]: an internal team's real cost is less the first build than the years of upkeep, on-call and security review for a tool that is not its product. That is the usual argument for buying infrastructure, and the pilots must test whether buyers accept it here.

## 6. Pricing and business model

**All pricing below is an unvalidated hypothesis.** No price has been tested with a buyer.

- **Free for small teams** [Hypothesis]: one workspace and a small agent band. This feeds bottom-up adoption, and the self-hosted copy stays free under the license.
- **Paid per workspace, with agent bands** [Hypothesis]: for example tiers that include up to 5, up to 25, and more active agents. A workspace is the unit a team installs (one repository) and can predict. The bands capture value that grows with agent count.
- **Per agent for larger organisations** [Hypothesis]: where dozens of agents span many repositories, a per-active-agent price may match how they budget for agents and avoid penalising many small workspaces. "Active" needs a fair definition, such as an agent that claimed in the billing period.
- **Enterprise on request** [Hypothesis]: SSO, audit export, retention and an SLA.
- **Not billed:** lease-hours. They are tracked for capacity planning, because billing them is hard to predict and penalises careful long holds.

**Operating costs: platform costs are not the business's costs.** The Cloudflare bill is likely small. Durable Objects use no compute while idle, and one agent heartbeating once a minute makes about 1,440 requests a day ([Appendix D](#appendix-d-platform-cost-notes)) [Evidence and Fact]. The real costs of a SaaS are elsewhere [Hypothesis, to be estimated before launch]:

- **Support and customer success**, including onboarding each team's agents.
- **Security:** vulnerability management, penetration tests, security questionnaires and reviews from buyers' teams.
- **Incident response:** on-call for a service that sits in front of merges and deploys.
- **Billing:** payment processing, tax and invoicing.
- **Compliance:** SOC 2 or a similar attestation, a data processing agreement, data residency questions. Enterprise buyers are likely to expect these.
- **Legal and insurance.**

These costs mean the hosted product needs paying teams, not just free installs, to be worth running.

## 7. Licensing and partnership

The project is **source-available** under FSL-1.1-ALv2, the Functional Source License, a fair-source license that is not OSI-approved [Evidence: [SPDX](https://spdx.org/licenses/FSL-1.1-ALv2.html), [fsl.software](https://fsl.software/)]:

- Anyone may use, modify and self-host it for any purpose other than a competing commercial offering. Hosted commercial offerings are reserved to the licensor.
- **Each version converts to Apache 2.0 two years after its release.**
- The project is **open to partnership terms for a hosted offering**, for example with a platform partner such as Cloudflare, whose Workers and Durable Objects it already runs on.

This describes the license as written. It is not legal advice.

## 8. Validation plan

**Design partners.** Recruit **three teams**, each running at least three agents on one repository across at least two machines, ideally with more than one vendor. Run each pilot for **eight to twelve weeks**:

- a **two-week baseline** with the service in watch-only mode, recording leases and holders without enforcing anything;
- then enforcement: leases on migrations and deploys, and the merge check required.

Collect metrics from the service's ledger and merge check results, plus a short weekly survey and interviews.

**Installation and usage are not product-market fit.** A team that installs it, or whose agents claim often, has shown interest, not need or willingness to pay.

| Dimension | What is measured | What would count as proof |
|---|---|---|
| **Technical** | Correctness: no two conflicting holders ever, checked from the ledger. Reliability: uptime, and claim latency at the median and 95th percentile from each partner's machines. Cross-machine and cross-vendor operation: machines and vendors per team. | Zero safety violations. Claim latency low enough that agents don't route around it. At least two partners using more than one machine, and at least one using more than one vendor. |
| **Operational** | Meaningful conflicts prevented: denied claims and blocked merges that the team confirms would have caused rework or an incident. Crash recoveries: leases from dead agents that expired or were taken over. Time saved, against the baseline's merge conflicts and rework. Friction introduced: waits, refused orders, false blocks, opt-outs. | Every partner confirms recurring meaningful conflicts prevented (for example at least one a week), and judges friction lower than the benefit. At least two of three keep enforcement on after the pilot. |
| **Commercial** | Willingness to pay, from structured interviews with each partner's budget owner. The budget owner and the budget line. Purchasing intent. | A named budget owner at each partner, and **at least one paid pilot or signed purchase intent**. |

### Validation criteria and kill signals

Each of these observable results would weaken or kill the thesis:

- **Too little contention.** Partners see few meaningful conflicts, even with several agents.
- **The status quo is good enough.** Teams prefer isolated worktrees plus merge-time resolution, and judge the coordination not worth the step.
- **Agents don't claim reliably.** Even with MCP tool guidance and the CLI, agents skip claims or ignore conflicts often enough that the merge check is the only thing that works. Then a cheaper merge-only tool would do.
- **Friction outweighs benefit.** Setup, ordering rules or waiting cost more than the conflicts they prevent.
- **Internal alternatives are good enough.** A partner's own script or lock covers its real cases.
- **Liked but not bought.** Teams use it happily but no budget owner will pay.
- **Vendor coordination wins.** Teams standardise on one vendor whose built-in coordination is sufficient, or GitHub ships it, making cross-vendor coordination irrelevant.

Two or more of these across the partners means stop, or narrow the product, before building the hosted service.

## 9. What's missing, in priority order

Ruthlessly ordered by what blocks the next step. The issue mapping is in [Appendix C](#appendix-c-gaps-and-documented-limitations).

1. **Before design-partner pilots:**
   - the demo;
   - measurement of the validation metrics;
   - a reliable CI gate (one flaky test);
   - a workspace per partner on the existing deployment.
2. **Before charging anyone:**
   - **Multi-tenancy and per-tenant isolation.** Today one deployment has one operator and a flat namespace of workspaces.
   - **SSO for operators and OAuth for agents**, plus expiring tokens.
   - **Merge queue support.** Large teams use merge queues, and the check cannot be required in one yet.
   - **Data retention.** The ledger grows without bound.
   - **Billing.**
3. **Driven by pilot evidence, not before:**
   - a fair wait queue and estimated waits;
   - server-side probes for takeover;
   - escalation for destructive operations;
   - case-insensitive paths for Windows and macOS teams;
   - analytics.

## 10. Roadmap: validation before features

| Phase | Gate to pass | Work |
|---|---|---|
| **0. Prepare** (now to 2027-02-22) [Plan] | Demo recorded; three partners committed | Demo video; validation metrics; fix the flaky test; recruit partners |
| **1. Validate** (8–12 weeks) [Plan] | The proof criteria in section 8 are met and no more than one kill signal appears | Baseline, then enforcement; weekly metrics; willingness-to-pay interviews; aim for one paid pilot |
| **2. Foundations** (only if phase 1 passes) [Plan] | Partners can be charged safely | Multi-tenancy, SSO and OAuth, merge queues, retention, billing |
| **3. Hosted beta** [Plan] | Paying teams beyond the partners | Free and paid tiers, status page, support process |
| **4. Expand** [Plan] | Evidence of demand for each feature | Features from section 9's third group, in the order pilots ask for them |

If phase 1 fails, the fallback is to keep the self-hosted project as a tool, not a business.

## 11. Vision (not built)

*Everything in this section is a possible future direction. None of it exists, and none is planned until validation succeeds.*

If coordination proves valuable, the same authority could grow into a **control plane for how agents interact with shared engineering infrastructure**:

- policies on which agents may touch which resources, and when;
- human approval for destructive operations;
- a single audit trail across vendors;
- blackout windows;
- integrations that make deploy, migration and release systems check leases and tokens themselves.

The ledger, leases and fencing that exist today would be its foundation. Whether anyone wants this is unknown.

---

# Appendices

## Appendix A: What is built

Design invariants, condensed from [design.md](design.md#invariants):

1. **The lock is the safety property.** Messages, dashboards and the merge check are hints.
2. **Deadlock freedom by ordering.** Resources are totally ordered by `(rank, key)`. A claim must lie strictly after everything the agent holds. Path keys take up spans of the order. Shared-to-exclusive upgrades are refused unless they can be granted at once (#35). Takeovers pass the same ranking check (#34).
3. **Leases expire.** A lease is live while `heartbeatAt + ttlMs > now`. A lapsed lease blocks no one, even before the alarm sweeps it.
4. **Takeover needs two signals:** a heartbeat older than `staleFactor × interval` (3 × 60 s by default) and a probe confirming the resource is free. The probe is asserted by the client today (#16).
5. **Fencing.** Every grant or takeover issues a strictly increasing token. `POST fence` validates a write, including under a covering path lease (#36).
6. **One clock.** The service stamps every time.
7. **Transactional ledger.** Each change and its ledger row commit in one SQLite transaction. The engine accepts only events from a closed list of 13.
8. **Idempotent mutations.** `claim` and `takeover` take a nonce.
9. **Agent text is data.** It is bounded and validated on input, and wrapped as `untrusted_text` on output (#11).
10. **Identity comes from the credential**, never from the request body.

**Interfaces.**
- HTTP API under `/v1/workspaces/<workspace>/`.
- Stateless MCP endpoint at `/mcp/<workspace>`, built on the Agents SDK's `createMcpHandler` ([mcp.md](mcp.md)).
- `alm` CLI and typed client ([client.md](client.md)).
- Live dashboard over a hibernating WebSocket.
- Operator, admin and agent tokens, stored as hashes. Revoking an agent's last token releases its leases. Per-token and per-workspace rate limits.

**Merge check** ([github-app.md](github-app.md)):
- Each changed file, and the old name of a renamed one, is checked as `path:<file>`.
- Another agent's live lease covering the file fails the check.
- The pull request's own agent, named by branch or an `ALM-Agent:` line, and bound to a GitHub login with `meta.github`, is exempt from its own leases.
- An `ALM-Fence:` line fails the check if the lease was superseded.
- It re-checks when overlapping leases change. GitHub I/O runs in the Durable Object's alarm.
- The webhook is verified by HMAC and reaches the Durable Object over RPC.

**Tests.** Three Vitest projects: Node with an in-memory store; workerd with real SQLite in open mode; workerd with the operator secret and a fake GitHub API. CI runs typecheck, tests and a Worker bundle.

## Appendix B: Why Cloudflare Durable Objects

| Need | Platform piece | Use here |
|---|---|---|
| One serialized authority per workspace, reachable from anywhere | Durable Objects: globally unique, addressable by name, one request at a time ([docs](https://developers.cloudflare.com/durable-objects/concepts/what-are-durable-objects/)) | `idFromName(workspace)`; no consensus cluster to run |
| State and history that agree | SQLite storage with synchronous transactions ([SQL API](https://developers.cloudflare.com/durable-objects/api/sql-storage)) | Change and ledger row in one transaction |
| Expiry without people | Alarms, at least once, with retries ([Alarms API](https://developers.cloudflare.com/durable-objects/api/alarms)) | Sweep lapsed leases, post merge checks, re-arm. Treated as a wake-up, not as a clock. |
| Live views with no idle cost | WebSocket hibernation | Dashboard |
| MCP for agents | Agents SDK `createMcpHandler` ([guide](https://developers.cloudflare.com/agents/model-context-protocol/guides/remote-mcp-server/)) | Stateless, so no tokens are persisted |
| SSO and OAuth (planned) | Cloudflare Access, Workers OAuth Provider ([Access for MCP](https://developers.cloudflare.com/cloudflare-one/access-controls/ai-controls/secure-mcp-servers/), [MCP authorization](https://developers.cloudflare.com/agents/model-context-protocol/authorization)) | Not used yet (#50) |

One object per unit of coordination matches Cloudflare's own guidance, and a single object handles roughly hundreds to a thousand simple requests per second ([Rules of Durable Objects](https://developers.cloudflare.com/durable-objects/best-practices/rules-of-durable-objects)). One repository's agents are far below that. The engine itself is runtime-agnostic, behind a store interface.

## Appendix C: Gaps and documented limitations

| Gap | Issue | Priority (section 9) |
|---|---|---|
| Demo: three agents on two machines | #8 | Before pilots |
| Flaky merge check alarm test | #48 | Before pilots |
| Multi-tenancy and per-tenant isolation | #49 | Before charging |
| OAuth and SSO; token expiry | #50 | Before charging |
| Merge queues (`merge_group`) | #51 | Before charging |
| Ledger and nonce retention: each heartbeat adds a row, about 1,440 per agent-day | #20 | Before charging |
| Contention analytics (also the pilot metrics) | #24 | Pilot metrics first, product analytics later |
| Fair wait queue; ETAs to waiters | #13, #14 | Evidence-driven |
| Probe webhooks for takeover | #16 | Evidence-driven |
| Escalation for destructive operations; gate-verified merge check | #17, #18 | Evidence-driven |
| Sequence allocator; reachability | #15, #19 | Evidence-driven |
| Path case and Unicode normalization | #37 | Evidence-driven (sooner if partners use Windows or macOS) |
| Blackout windows, declared properties, reconciler | #21, #22, #23 | Vision |

Other documented limitations ([design.md](design.md#known-limitations-v01), [github-app.md](github-app.md#limitations)):
- Any agent token can read the whole workspace, and merge check output is public on public repositories.
- Anonymous floods are left to Cloudflare's edge protections.
- Homoglyphs are accepted.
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

**External sources**, consulted in December 2026. Descriptions of third-party projects follow their own READMEs and listings.

- Cloudflare: [What are Durable Objects?](https://developers.cloudflare.com/durable-objects/concepts/what-are-durable-objects/), [Rules of Durable Objects](https://developers.cloudflare.com/durable-objects/best-practices/rules-of-durable-objects), [SQL storage API](https://developers.cloudflare.com/durable-objects/api/sql-storage), [Alarms API](https://developers.cloudflare.com/durable-objects/api/alarms), [Durable Objects pricing](https://developers.cloudflare.com/durable-objects/platform/pricing), [SQLite storage billing changelog](https://developers.cloudflare.com/changelog/2025-12-12-durable-objects-sqlite-storage-billing), [Build a remote MCP server](https://developers.cloudflare.com/agents/model-context-protocol/guides/remote-mcp-server/), [MCP authorization](https://developers.cloudflare.com/agents/model-context-protocol/authorization), [Secure MCP servers with Access](https://developers.cloudflare.com/cloudflare-one/access-controls/ai-controls/secure-mcp-servers/).
- GitHub: [Managing a merge queue](https://docs.github.com/en/enterprise-server@3.19/repositories/configuring-branches-and-merges-in-your-repository/configuring-pull-request-merges/managing-a-merge-queue).
- Agent tools and practice: [Claude Code agent teams](https://code.claude.com/docs/en/agent-teams), [Best background coding agents in 2026](https://alexcloudstar.com/blog/best-background-coding-agents-2026/), [Two AI coding agents (DZone)](https://dzone.com/articles/two-ai-coding-agents), [Parallel agent conflicts (flaviocopes.com)](https://flaviocopes.com/parallel-agent-conflicts/), [Git worktrees for parallel agents (Augment Code)](https://augmentcode.com/guides/git-worktrees-parallel-ai-agent-execution).
- Coordination projects: [MCP Agent Mail](https://github.com/Dicklesworthstone/mcp_agent_mail), [MCP Agent Mail (Rust)](https://github.com/Dicklesworthstone/mcp_agent_mail_rust), [coord](https://github.com/amittell/coord), [coord-mcp-server](https://pypi.org/project/coord-mcp-server/), [CoordinationHub](https://pypi.org/project/coordinationhub/), [Helix Agents distributed coordination](https://agents-abf5c3.gitlab.io/guide/distributed-coordination.html), [mcp-lock-manager](https://glama.ai/mcp/servers/maxwellplanck/mcp-lock-manager), [mcp-mcp-locks](https://glama.ai/mcp/servers/mattbaylor/mcp-mcp-locks).
- Distributed locking: [Kleppmann, "How to do distributed locking"](https://martin.kleppmann.com/2016/02/08/how-to-do-distributed-locking.html), [etcd concurrency API](https://etcd.io/docs/v3.4/dev-guide/api_concurrency_reference_v3/), and the foundations in [prior-art.md](prior-art.md#foundations).
- License: [SPDX: FSL-1.1-ALv2](https://spdx.org/licenses/FSL-1.1-ALv2.html), [fsl.software](https://fsl.software/).
