---
title: "Workspace setting: require GitHub identity binding for the merge check"
labels: [type:security, area:github, priority:P1, lane:east, gate:partner-required]
milestone: "M4: Design-partner readiness"
---
The merge check matches a PR author to an agent by name. A tenant should be able to require a verified GitHub identity.

**Do**
- A `requireGithubBinding` workspace setting. An agent without `meta.github` is never recognised.
- This is an engine change: take the engine lock after #73.

**Acceptance**
With the setting on, a PR naming an unbound agent is blocked by that agent's leases.

**Gate:** A - required before design partners.

**Depends on:** #73. Effort: 1 day.

**Related:** #49, #18.

Source: design-partner readiness audit (2026-12-21), workstream E3.
