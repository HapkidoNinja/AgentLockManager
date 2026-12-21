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

**As built** (`src/client/doctor.ts`, `src/client/hook.ts`, [client.md](../client.md#alm-doctor))
- `alm doctor [--json]`: checks `url`, `tls`, `workspace`, `token`, `mcp`, `github` and `canary`. Each failure is one line naming the problem and the fix; any failure exits 1. An agent token cannot read its own `meta.github`, so the GitHub check covers the deployment's App (and fails only when the workspace requires the merge check) and reminds the user about the binding.
- `alm hook pretooluse`, for `Edit|Write|MultiEdit|NotebookEdit`: exit 0 only under a live **exclusive** lease of this agent covering the file (a shared lease does not allow a write), exit 2 with the reason on stderr otherwise, including missing settings, any service error, a timeout (`ALM_HOOK_TIMEOUT`, default 3 s) and a crash. One request (`POST heartbeat`). The documented hook entry sets `"onFailure": "block"`, so a hook that cannot start or times out also blocks.

**Acceptance**
- Doctor names each of 5 seeded misconfigurations.
- With the hook, an edit outside a lease is blocked, an unreachable service blocks edits, and a held lease lets the edit through.

**Gate:** B - required before design partners.

**Depends on:** #81. Effort: 3 days.

**Related:** #83, #86.

Source: design-partner readiness audit (2026-12-21), workstream S3.
