---
title: "Validate with real GitHub orgs and a timed onboarding dry run"
labels: [type:test, area:github, priority:P1, lane:south, gate:partner-required]
milestone: "M4: Design-partner readiness"
---
Check the whole path on real GitHub organizations before a partner does it.

**Do**
- On two throwaway orgs against staging: install, binding, branch protection with the required check, webhook failure, reinstall, uninstall.
- A timed onboarding dry run and a timed quickstart.
- A timed run of `docs/first-test.md` by the owner on staging, and then by the first outside tester. The aim is 20 minutes from the code to the Slack message. This part needs no GitHub organization.
- Check that revoking an agent stops its CLI command and fails its MCP calls.

**Acceptance**
A signed run log in `docs/pilot/validation-log.md` covering Gate B, the quickstart time and the time of the first test.

**Gate:** B and F - required before design partners.

**Depends on:** #69 to #72, #75, #76, #80 to #83, and the App and org steps in #88. Effort: 2 days.

**Related:** #87, #88.

Source: design-partner readiness audit (2026-12-21), workstream S7.
