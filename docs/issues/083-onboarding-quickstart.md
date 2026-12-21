---
title: "Onboarding runbook and 10-minute quickstart"
labels: [type:docs, priority:P1, lane:south, gate:partner-required]
milestone: "M4: Design-partner readiness"
---
A partner who did not write the service must be able to start with documents alone.

**Do**
- `docs/onboarding.md`: enrollment handoff, App install and binding, workspace, agent tokens and revocation, Claude Code MCP config, CLI, first claim and release, troubleshooting.
- The difference between MCP and CLI failure behaviour, including fail-closed.
- Describe fence and the merge check as advisory.
- A 10-minute quickstart.
- Reword "never file contents" to "source code is not stored; diff text passes through memory when file names are listed".

**Acceptance**
- The wording matches the code.
- The quickstart is timed at 10 minutes or less in the #86 run.

**Gate:** B, D and F - required before design partners.

**Depends on:** #70. Effort: 2 days.

**Related:** #82, #84, #86.

Source: design-partner readiness audit (2026-12-21), workstream S4.
