---
title: "Design-partner readiness: tracking"
labels: [type:chore, priority:P0, gate:partner-required]
milestone: "M4: Design-partner readiness"
---
**Goal:** make the service safe, credible and usable by three independent design-partner organizations on one shared hosted deployment. The goal is not feature-completeness.

**Gate:** A to F - required before design partners.

## The gate rule

The first partner may start when Gates A, B and D pass. All three partners need all six gates (A to F). A gate passes only with a merged PR and passing CI, a named test, or a signed run log, never docs alone.

## Gate A: Security

**Criteria:** no `API_TOKEN` and no `ALLOW_OPEN_MODE` means every route except `/health` returns 503; operator rotate returns 403 and the operator never receives a tenant credential; with hosted mode on, default-tenant routes return 404 and unbound installations return 403; the red-team suite has zero cross-tenant grants; expired tokens return 401 and close sockets; a flood against one tenant keeps another tenant's p95 within 20% of baseline; each operator action sends a signed tenant webhook within 60 s and requires a reason; with `requireGithubBinding` on, a PR naming an unbound agent is blocked.

**Depends on:**
- [ ] #69 W1 Fail closed without API_TOKEN, and a hosted mode without the default tenant
- [ ] #70 W2 Tenant enrollment and recovery codes; remove operator credential rotation
- [ ] #72 W4 Pre-auth and per-tenant rate limits, and per-tenant quotas
- [ ] #73 W5 Expiring workspace tokens
- [ ] #74 W6 Tenant security webhook and a required reason on operator actions
- [ ] #77 E3 Workspace setting: require GitHub identity binding for the merge check
- [ ] #85 S6 Red-team authorization test suite

## Gate B: Onboarding

**Criteria:** someone who is not the author onboards a fresh GitHub org from `docs/onboarding.md` in under 30 minutes, supervised; `alm doctor` names each of 5 seeded misconfigurations; revoking an agent stops its CLI command and fails its MCP calls; with the hook installed, Claude Code edits are blocked when the service is unreachable.

**Depends on:**
- [ ] #70 W2 Tenant enrollment and recovery codes; remove operator credential rotation
- [ ] #81 S2 Release the alm CLI as built JavaScript
- [ ] #82 S3 alm doctor and a fail-closed Claude Code hook
- [ ] #83 S4 Onboarding runbook and 10-minute quickstart
- [ ] #86 S7 Validate with real GitHub orgs and a timed onboarding dry run
- [ ] #88 MANUAL Shai: partner qualification and manual readiness steps

## Gate C: Operations

**Criteria:** the canary alerts within 10 minutes of an injected outage; a seeded invariant violation alerts; a watch stuck at 8 failures alerts once; a forced layer-2 tenant refusal emits a `security_event` alert; a staging restore drill to T-10 minutes is logged; runbooks exist.

**Depends on:**
- [ ] #75 E1 Staging environment, canary and correctness monitoring
- [ ] #76 E2 GitHub installation lifecycle, webhook resync and merge-check alerts
- [ ] #78 E4 Point-in-time restore and operator runbooks
- [ ] #88 MANUAL Shai: partner qualification and manual readiness steps
(#88 covers the staging secrets.)

## Gate D: Enforcement

**Criteria:** the fenced-migration CI test passes, with a stale write rejected by the database; fence and the merge check are called advisory everywhere else.

**Depends on:**
- [ ] #80 S1 Demo: a migration runner whose database enforces fencing tokens
- [ ] #83 S4 Onboarding runbook and 10-minute quickstart

## Gate E: Data governance

**Criteria:** data inventory published; deletion test passes; the privacy notice states the 30-day recovery window and log retention; no bearer substrings in logs.

**Depends on:**
- [ ] #71 W3 Delete a tenant or workspace, with verification
- [ ] #79 E5 Review logs for customer data and secrets
- [ ] #84 S5 Pilot pack: agreement, scope and limits, support, privacy notice, DPA, data inventory

## Gate F: Commercial

**Criteria:** pilot agreement, scope and limitations, support procedure and DPA reviewed by counsel; quickstart timed at 10 minutes or less; success metrics instrumented; merge-queue question asked in each partner interview.

**Depends on:**
- [ ] #83 S4 Onboarding runbook and 10-minute quickstart
- [ ] #84 S5 Pilot pack: agreement, scope and limits, support, privacy notice, DPA, data inventory
- [ ] #86 S7 Validate with real GitHub orgs and a timed onboarding dry run
- [ ] #87 S8 Instrument the pilot success metrics
- [ ] #88 MANUAL Shai: partner qualification and manual readiness steps

## Not required for design partners

- #89 Deferred P2 items from the readiness audit
- #50 OAuth and SSO for operators and agents
- #51 Merge check: support merge queues (workstream E6)
- #13 Fair wait queue with priority and anti-starvation
- #14 Surface ETAs to waiters
- #15 Sequence-number allocator
- #21 Blackout windows for unmanaged actors
- #22 Declared and tainting properties
- #23 Reconciler against git
- #24 Contention analytics

## Decisions recorded 2026-12-21

- Shared hosting for all partners.
- Merge queues are deferred (#51, P2).
- Tenant credential recovery policy: the operator cannot reset tenant credentials. Losing both the credential and the recovery code means deletion and re-onboarding.
- Claude Code is the only enforcement target. Cursor is advisory-only.

**Related:** #49.

Source: design-partner readiness audit (2026-12-21), workstream EPIC.
