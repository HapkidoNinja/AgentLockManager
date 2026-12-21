---
title: "Review logs for customer data and secrets"
labels: [type:security, area:worker, priority:P1, lane:east, gate:partner-required]
milestone: "M4: Design-partner readiness"
---
Logs must not hold customer data or credentials, and their retention must be stated.

**Do**
- Review all `console.*` sites and log ids rather than names.
- Document log retention.

**Acceptance**
A test captures logs during the auth suite and finds no `alm_` or `almt_` substrings.

**Gate:** E - required before design partners.

**Depends on:** #74, #78 (it touches shared files, so it runs last). Effort: 1 day.

**Related:** #49, #84.

Source: design-partner readiness audit (2026-12-21), workstream E5.
