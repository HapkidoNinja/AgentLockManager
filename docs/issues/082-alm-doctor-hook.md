---
title: "alm doctor and a fail-closed Claude Code hook"
labels: [type:feature, area:client, priority:P1, lane:south, gate:partner-required]
milestone: "M4: Design-partner readiness"
---
A partner needs a way to find a misconfiguration quickly, and an editor hook that fails closed. Claude Code is the only enforcement target.

**Do**
- `alm doctor` checks URL, TLS, token kind and role, workspace, MCP endpoint and GitHub binding, then claims and releases a canary key.
- A Claude Code `PreToolUse` hook blocks Edit and Write unless the agent holds a live lease covering the path, and blocks on any service error.
- Document Cursor as advisory-only.

**Acceptance**
- Doctor names each of 5 seeded misconfigurations.
- With the hook, an edit outside a lease is blocked, an unreachable service blocks edits, and a held lease lets the edit through.

**Gate:** B - required before design partners.

**Depends on:** #81. Effort: 3 days.

**Related:** #83, #86.

Source: design-partner readiness audit (2026-12-21), workstream S3.
