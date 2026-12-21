---
title: "Review logs for customer data and secrets"
labels: [type:security, area:worker, priority:P1, lane:east, gate:partner-required]
milestone: "M4: Design-partner readiness"
---
Logs must not hold customer data or credentials, and their retention must be stated.

**Do**
- Review all `console.*` sites and log ids rather than names. Keep error messages out: they can quote stored text, URLs or GitHub's replies.
- Move the dashboard token out of `Sec-WebSocket-Protocol`, which Cloudflare's invocation logs do not mask (found in #84).
- Document log retention and what logs can contain.

**Acceptance**
A test captures logs during the auth, tenancy, enrollment, deletion and dashboard suites and finds no `alm_` or `almt_` substrings and no secret issued in the test.

**Decisions**
- The page exchanges its token for a ticket (`POST live/ticket`): single use, 30 seconds, for the read-only socket only. Turning invocation logs off was the alternative. It would have hidden the token but not stopped sending it where a proxy or another log could record it, and would have cost the request log that operations and security reviews use.
- `redact_query_string` is on, so file paths and ids in query strings stay out of the request log too.
- The test guard is a setup file (`tests/log-guard.ts`) for every runtime test, not only the suites named above.

**Gate:** E - required before design partners.

**Depends on:** #74, #78 (it touches shared files, so it runs last). Effort: 1 day.

**Related:** #49, #84.

Source: design-partner readiness audit (2026-12-21), workstream E5.
