---
title: "Flaky test: MCP endpoint 429 test times out under parallel load"
labels: [type:bug, area:worker]
milestone: "M1: Week-1 MVP"
---
`tests/runtime/limits.test.ts` › "rate limits (open mode: one caller)" › "applies to the MCP endpoint too, as HTTP 429" times out intermittently when all three Vitest projects (`unit`, `runtime`, `runtime-operator`) run in parallel, as `npm run check` does. It failed about 1 in 3–4 full runs on unmodified `main` (seen by three agents), always passes when the file runs alone, and takes about 8–10 s even when it passes, against a 15 s limit.

**Do**
- Find out why the test is slow and sensitive to load.
- Make it fast and deterministic without just raising the timeout. It must still prove that the MCP endpoint answers a rate-limited caller with HTTP 429.
- Touch only tests, unless the cause is a real bug in `src/`.
- Prove it: 30 sequential runs of the file and several full `npm run check` runs with all three projects in parallel, with zero failures.
