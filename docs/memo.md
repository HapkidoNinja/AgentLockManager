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
| **Exists today** | A deployed coordination service with expiring leases, takeover of stale holders, fencing tokens that downstream systems can check, MCP access for agents, a CLI, a live dashboard, and a GitHub merge check. The merge check is required on this repository's `main`. | [Fact] |
| **Proposed product** | A hosted, vendor-neutral coordination service for teams running several agents, sold per workspace. | [Plan] |
| **Could emerge** | A broader control plane for how agents interact with shared engineering infrastructure (see [Vision](#11-vision-not-built)). | Vision only |

**The commercial thesis**

| Question | Answer | Standing |
|---|---|---|
| Who has the problem? | Teams with high agent density and contention: several concurrent agents, more than one vendor, shared repositories and environments, frequent shared-resource operations, costly collisions. Their platform or developer-experience team owns the fallout. | [Evidence] that the setup is common; [Hypothesis] that it is painful enough to buy for |
| How often, how expensive? | Unknown in numbers. Practitioners report overwrites, merge conflicts and shared-resource collisions as routine with parallel agents. A concurrent migration or deploy costs an incident, not a merge conflict. | [Evidence] for frequency, qualitatively; [Hypothesis] for cost |
| Why do current alternatives fall short? | Worktrees isolate files but not databases, deploys or environments, and they move collisions to merge time. Most coordination tools are local or advisory and cover only files and code. Vendor features coordinate only that vendor's agents. | [Evidence] |
| Why buy rather than build? | A lock is easy. Maintained coordination infrastructure is not: cross-machine authority, crash recovery, fencing, GitHub enforcement, identity, and someone on call. | [Hypothesis], argued in [Build vs. buy](#5-build-vs-buy) |
| Why does the advantage hold as vendors evolve? | Teams are likely to mix vendors and humans, and coordination must be neutral to cover all of them. Non-file resources, and enforcement by the systems that perform operations, sit outside any one vendor's product. | [Hypothesis], the main thing to validate |

**Recommendation.** Validate before building more: three design-partner teams, eight to twelve weeks, explicit proof and kill criteria ([Validation plan](#8-validation-plan)). Build the hosted product only if pilots confirm valuable prevented conflicts and at least one team will pay.

> **Placeholder: demo video.** `[[DEMO VIDEO LINK: three agents on two machines]]`

## 1. The problem

**Agents now act, in parallel, on shared things.** GitHub's Copilot coding agent turns issues into pull requests. OpenAI's Codex and Cursor run agents in cloud sandboxes, and Claude Code runs teams of local sessions [Evidence: [overview](https://alexcloudstar.com/blog/best-background-coding-agents-2026/), [Claude Code agent teams](https://code.claude.com/docs/en/agent-teams)]. Each vendor isolates its own agents in a container, VM or branch [Evidence: [DZone](https://dzone.com/articles/two-ai-coding-agents)]. None coordinates with another vendor's agents, another machine, or a person at a terminal.

**What goes wrong** [Evidence: [flaviocopes.com](https://flaviocopes.com/parallel-agent-conflicts/), [Augment Code](https://augmentcode.com/guides/git-worktrees-parallel-ai-agent-execution)]:

- **Files.** Agents overwrite each other's edits. With worktrees, the collision surfaces later, as a merge conflict resolved by hand.
- **Resources that are not files.** Two agents run the same migration, deploy over each other, or recreate the same test environment. Worktrees do nothing here.
- **Crashes.** An agent dies holding a lock file, and a person has to notice and clean up.
- **Late writes.** An agent paused past its lease wakes up and writes anyway. The textbook defence is fencing tokens checked by the resource [Evidence: [Kleppmann](https://martin.kleppmann.com/2016/02/08/how-to-do-distributed-locking.html)].

**Why it matters more over time** [Hypothesis]. Destructive cases grow with agent autonomy: deploys, migrations, pipelines, secret rotations, releases. A merge conflict costs minutes. A concurrent migration costs an incident.

**What is not known:** how often meaningful collisions happen, and what they cost. The validation plan measures this.

## 2. What exists today

All of the following is built, tested and merged **[Fact]**:

- **A coordination service** on Cloudflare Workers and Durable Objects, deployed to the owner's Cloudflare account. It enforces coordination on this repository, where the **Agent Lock Manager** merge check is a required status check on `main`.
- **Leases on any resource**: files and directories, or named resources such as `migrations` or `deploy:staging`. Every lease has a heartbeat and an expiry, so a crashed agent's hold lapses without human help.
- **Deadlock-free acquisition** by a fixed resource order, so agents holding several resources cannot wait on each other in a cycle.
- **Takeover and fencing.** A holder's lease can be taken over only when its heartbeat is stale *and* the taker reports that a probe found the resource free. Today the taker asserts that probe result itself; server-side probes are planned. Every grant carries an increasing token, and the service answers whether a write under a token may go ahead. That stops late writes only where the downstream system checks the token when it writes.
- **A ledger** of every change, committed together with the change, and safe retries of every write.
- **Agent access** through MCP (any MCP client, such as Claude Code or Cursor), a CLI that wraps commands (`alm claim migrations -- npm run migrate`), a typed client and an HTTP API.
- **A live dashboard** showing who holds what, and why.
- **GitHub enforcement.** A pull request cannot merge while another agent holds a lease on a file it changes. The check updates itself when leases change.
- **Self-hosting** through a Deploy to Cloudflare button, designed for the free plan. It has not yet been verified end to end with a fresh account.
- **Scale of the build.** About 5,300 lines of TypeScript and 692 automated tests, including runtime tests against real Durable Object storage and a fake GitHub API (counting method in [Appendix A](#appendix-a-what-is-built)).

It is **not** yet a multi-tenant hosted service with SSO, billing and support. The techniques are decades old and credited in [prior-art.md](prior-art.md). For the design invariants see [Appendix A](#appendix-a-what-is-built), and for why Durable Objects fit see [Appendix B](#appendix-b-why-cloudflare-durable-objects).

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

The likely motion is **bottom-up adoption by a team, then expansion by the platform team** [Hypothesis]. Each step is useful by itself, and none needs a change of agent vendor. But the later steps need real integration work in the systems being protected. There is no smooth slide from watching to full enforcement. Rough effort per step [Hypothesis]:

1. **Watch.** Hours. Install the GitHub App, add an MCP line per agent, register agents.
2. **Require the merge check.** About a day. Set up the ruleset, bind agents to GitHub logins, agree a branch convention.
3. **Wrap migrations and deploys.** Days per system. Define resources and their order, change scripts or pipelines to run under a lease, and decide TTLs and what a conflict does.
4. **Fence downstream writes.** Weeks per system. The migration runner or deploy API must check the token when it writes. That is code in the protected system, not configuration.

## 4. Competition and the moat

**Coordination versus enforcement.** *Coordination* means agents agree to respect a shared lock, so it is only as good as their behaviour. *Enforcement* means the system that performs the operation independently checks authority before acting.
- Most alternatives below, and this project's leases on their own, are coordination.
- Enforcement exists here today at one point: the required merge check, which GitHub applies whatever an agent did [Fact].
- Fencing becomes enforcement only where a downstream system checks the token itself [Fact for the API; Plan for integrations].

The differentiation is the move from coordination toward enforcement, first at merge, then at deploy and migration systems.

| Alternative | What it does well | Where it falls short for this problem | Standing |
|---|---|---|---|
| **Worktrees plus merge-time resolution** (status quo) | Free, built into git, no new service | Isolates files only. Migrations, deploys and environments still collide. Overlaps are found late. | [Evidence] |
| **A shared claims service**: [coord](https://github.com/amittell/coord) | The closest alternative: one service that several machines reach, with file, module and symbol claims, a wait queue, a pre-push hook, and optional pull request comments. Supports several agent tools. | Code claims only. No fencing tokens and no required merge check described. | [Evidence], as of December 2026 |
| **Local or advisory tools**: [MCP Agent Mail](https://github.com/Dicklesworthstone/mcp_agent_mail_rust), [CoordinationHub](https://pypi.org/project/coordinationhub/), [mcp-lock-manager](https://glama.ai/mcp/servers/maxwellplanck/mcp-lock-manager) and others ([prior-art.md](prior-art.md)) | Free and quick to try. Messaging, dashboards, commit-time guards. | By their own descriptions: advisory or cooperative, mostly local by default, mostly about files, no fencing. One framework, [Helix Agents](https://agents-abf5c3.gitlab.io/guide/distributed-coordination.html), does issue fencing tokens, as a library. | [Evidence], as of December 2026 |
| **Agent vendors' built-in coordination** (for example Claude Code agent teams' task claiming; Copilot, Codex and Cursor's per-task isolation) | Zero setup inside one product | Covers that vendor's agents only. No coordination with other vendors, people or CI. | [Evidence] today; [Hypothesis] that it stays so |
| **GitHub building it in** (for example file reservations for Copilot agents) | Owns the merge point and wide agent distribution | Would cover GitHub's surface. It may not cover deploys, migrations, other runners, or downstream fencing. | [Hypothesis]: the most serious threat |
| **Build in-house** | Fits exactly | See [Build vs. buy](#5-build-vs-buy) | [Hypothesis] |

**The moat is a hypothesis to validate, not a claim.** It rests on three properties, each of which a vendor could copy, but none of which a single vendor is motivated to provide for its competitors:

1. **Cross-vendor, cross-machine authority.** One place where every agent, person and CI job claims, whoever built the agent. A shared service alone is not unique (coord is one). The combination with the next two is the bet, and it holds only if teams really mix vendors. *Validate:* count vendors per design-partner team.
2. **Non-file resources.** Deploys, migrations, environments and pipelines are outside the repository host's merge point. *Validate:* the share of leases on non-file resources.
3. **Fencing** that downstream systems check, so safety does not rest on agents behaving. It protects only systems that are wired to check. *Validate:* whether any partner wires a deploy or migration system to check tokens.

If teams standardise on one vendor with good-enough coordination, the thesis weakens sharply (a [kill signal](#validation-criteria-and-kill-signals)).

## 5. Build vs. buy

The pitch is **maintained coordination infrastructure**, not a locking algorithm. Simple internal solutions, such as a lock file, a lock row in an existing database or a pre-commit hook, are adequate for many teams, especially on one machine with one vendor. The product pays off once coordination crosses machines, vendors, resource types and enforcement boundaries, and someone has to own it for years.

| Capability | Build it yourself | Buy (proposed hosted service) |
|---|---|---|
| Cross-machine authority | Run and secure a reachable service for laptops, CI and vendor sandboxes | Hosted. One endpoint per workspace. |
| Agent integrations | Write and maintain an MCP server, CLI and client for each agent tool, and follow MCP's changes | MCP, CLI, client and HTTP included and kept current |
| Lease management | Heartbeats, expiry, clock handling, idempotent retries | Built and tested **[Fact]** |
| Crash recovery | Detect dead holders without stealing from slow ones | Expiry and stale-heartbeat takeover **[Fact]**; server-side probes **[Plan]** |
| Fencing | Tokens, plus a validation API for downstream systems | Built **[Fact]**; downstream systems must call it |
| GitHub integration | An App, webhook security, check runs, re-checks when leases change | Built **[Fact]** |
| Security and identity | Tokens, revocation, rate limits, prompt-injection hygiene, and later SSO | Tokens and hygiene built **[Fact]**, SSO planned **[Plan]** |
| Reliability and ownership | On-call, upgrades, incident response, audits | The vendor's job **[Plan]** |

**The evidence on scope** [Fact]: a first version of the core alone is about 5,300 lines and 692 tests. [Hypothesis]: the larger cost is years of upkeep, on-call and security review for a tool that is not the team's product. The pilots must test whether buyers accept this.

## 6. Pricing and business model

**All pricing below is an unvalidated hypothesis.** No price has been tested with a buyer.

- **Free for small teams** [Hypothesis]: one workspace and a small agent band, feeding bottom-up adoption.
- **Paid per workspace, with agent bands** [Hypothesis]: for example tiers that include up to 5, up to 25, and more active agents. A workspace is predictable, and the bands track value that grows with agent count.
- **Per agent for larger organisations** [Hypothesis]: where dozens of agents span many repositories, a per-active-agent price may match how they budget and avoid penalising many small workspaces.
- **Enterprise on request** [Hypothesis]: SSO, audit export, retention and an SLA.
- **Not billed:** lease-hours, which are hard to predict and penalise careful long holds.

**Operating costs: platform costs are not the business's costs.** The Cloudflare bill is likely small ([Appendix D](#appendix-d-platform-cost-notes)). The real costs of a SaaS are elsewhere [Hypothesis, to be estimated before launch]: support and onboarding; security (vulnerability management, penetration tests, buyers' security reviews); on-call incident response; billing, tax and invoicing; compliance such as SOC 2 and data processing agreements, which enterprise buyers are likely to expect; legal and insurance.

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

**End-of-pilot assessment.** Each partner's lead and budget owner answer six questions:
1. How many engineering hours were saved or avoided, and how was that estimated?
2. What was the severity and estimated cost of each collision prevented?
3. How often did agents or people bypass the service?
4. Would you keep using it if it were paid?
5. Who would authorise the purchase, and from which budget?
6. Would you sign a paid pilot at a stated price (set before the interview)?

**Installation and usage are not product-market fit.** They show interest, not need or willingness to pay.

| Dimension | What is assessed | What would count as proof |
|---|---|---|
| **Technical** | Correctness: no two conflicting holders ever, checked from the ledger. Reliability: uptime and claim latency from each partner's machines. Coverage: machines and vendors per team. | Zero safety violations. Latency low enough that agents don't route around it. Cross-machine use at every partner, and cross-vendor use at one or more. |
| **Operational** | Value of confirmed prevented conflicts, judged on frequency, severity of the potential consequence, engineering time saved, and operational or financial exposure avoided. Crash recoveries. Friction: waits, refused orders, false blocks, opt-outs. | Assessment answers 1–3 show prevented collisions worth more than the friction and bypasses, and most partners keep enforcement on. No single numeric threshold: a rare prevented incident can outweigh many small merge conflicts. |
| **Commercial** | Whether the customer would budget for that value: willingness-to-pay interviews with the budget owner, the budget line, purchasing intent. | Answers 4–6: a named budget owner at each partner, and **at least one yes to a paid pilot at the stated price**, or a signed purchase intent. |

**The pilot succeeds only if a partner with meaningful non-file contention meets the operational and commercial criteria.** File-only success would validate a merge tool, not the infrastructure thesis.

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
   - the demo;
   - measurement of the validation metrics;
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

### Security and reliability risks

Core product risks, not all solved before the pilots, which run on the project's own single-operator deployment.

- **Outage behaviour today** [Fact]:
  - The CLI and client fail closed. Without a grant the command does not start, and if heartbeats fail for longer than the lease's TTL, the CLI stops the command.
  - An agent using MCP gets a tool error, and whether it stops is up to the agent, which in practice may mean it carries on.
  - The merge check fails closed on a new push: if the Worker misses the webhook, GitHub does not redeliver it automatically [Evidence: [GitHub](https://docs.github.com/en/webhooks/using-webhooks/handling-failed-webhook-deliveries)], so a required check stays pending.
  - The merge check can fail open after a lease change: if posting to GitHub fails eight times, the last result posted stays, even a pass, until a later event retries it.
- **Recovery.** Each change commits with its ledger row, but there is no export, restore, or reconciliation against git yet.
- **Tenant boundaries.** Each workspace keeps its own tokens, but one operator secret spans every workspace. Multi-tenant isolation is not built.
- **Auditability of overrides.** Token issues and revocations are in the ledger, but the rows do not record which admin or operator acted.
- **The single operator secret is an architectural risk today.** One compromised secret controls every workspace: it can mint admin tokens, issue tokens for existing agents and act as them, revoke agents (releasing their leases), and read all state. Rotating the secret closes dashboard sockets opened with it, but tokens minted with it stay valid until they are revoked.

**Pilot scope.** The pilot deployment may protect only:
- development repositories;
- staging and test environments;
- non-production migrations and deploys.

Workspace data is limited to agent names, lease keys and purposes, and no secrets go in purposes. It is **not suitable for production-critical migrations or deploys** until per-tenant administrators and attributed admin actions replace the single secret.

## 10. Roadmap: validation before features

| Phase | Gate to pass | Work |
|---|---|---|
| **0. Prepare** (now to 2027-02-22) [Plan] | Demo recorded; three partners committed | Demo video; validation metrics; recruit partners |
| **1. Validate** (8–12 weeks) [Plan] | The proof criteria in section 8 are met and no more than one kill signal appears | History, watch-only, then enforcement; review of prevented conflicts; willingness-to-pay interviews; aim for one paid pilot |
| **2. Foundations** (only if phase 1 passes) [Plan] | Partners can be charged safely | Multi-tenancy, SSO and OAuth, merge queues, retention, billing |
| **3. Hosted beta** [Plan] | Paying teams beyond the partners | Free and paid tiers, status page, support process |
| **4. Expand** [Plan] | Evidence of demand for each feature | Features from section 9's third group, in the order pilots ask for them |

If phase 1 fails, the fallback is to keep the self-hosted project as a tool, not a business.

## 11. Vision (not built)

*Everything in this section is a possible future direction. None of it exists, and none is planned until validation succeeds.*

If coordination proves valuable, it could grow into a **control plane for how agents interact with shared engineering infrastructure**: policies on which agents may touch which resources, human approval for destructive operations, one audit trail across vendors, blackout windows, and deploy and release systems that check leases themselves.

Whether anyone wants this is unknown.

---

# Appendices

## Appendix A: What is built

Design invariants, condensed from [design.md](design.md#invariants):

1. **The lock is the safety property.** Messages, dashboards and the merge check are hints.
2. **Deadlock freedom by ordering.** Resources are totally ordered by `(rank, key)`. A claim must lie strictly after everything the agent holds. Path keys take up spans of the order. Shared-to-exclusive upgrades are refused unless they can be granted at once (#35). Takeovers pass the same ranking check (#34).
3. **Leases expire.** A lease is live while `heartbeatAt + ttlMs > now`. A lapsed lease blocks no one, even before the alarm sweeps it.
4. **Takeover needs two signals:** a heartbeat older than `staleFactor × interval` (3 × 60 s by default) and a probe confirming the resource is free. The probe result is a flag the client asserts (`probeConfirmedFree`); server-side probes are #16. The taker must also pass the ranking check.
5. **Fencing.** Every grant or takeover issues a strictly increasing token. `POST fence` is a read-only check: valid when a live lease with that token covers the key, including a covering path lease (#36). It protects a write only if the downstream system calls it at write time. Ideally that system also rejects tokens lower than the highest it has seen.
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

**How the figures were counted** (2026-12-20, on `main` at `dea49ad`):
- Tests: a fresh `npm run check` reported 692 tests in 31 files, all passing.
- Lines: `wc -l` over the 24 tracked `src/**/*.ts` files gives 5,278 lines, or 3,860 without blank and comment-only lines.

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
| Flaky merge check alarm test | #48 | Done (fixed in #52) |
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
- Admin and operator actions in the ledger do not record which credential acted. This was found during this review and has no issue yet.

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
