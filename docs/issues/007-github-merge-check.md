---
title: "GitHub App merge check: block PRs that touch resources leased by another agent"
labels: [type:feature, area:github]
milestone: "M1: Week-1 MVP"
---
Enforce coordination at the point where it matters: merge.

**Do**
- GitHub App webhook (`pull_request`, `check_suite`) handled by the Worker.
- Map changed paths to path resources (issue 005). Fail the check if any is leased by an agent other than the PR's agent.
- Map the PR to an agent, via a branch naming convention or a trailer in the PR body.
- Check output names the holder, purpose and ETA. Re-run the check when the lease is released.
- Webhook signature verification. The app secret is stored as a Worker secret.

**Done** (see docs/github-app.md and the "Merge check" section of docs/design.md)
- `POST /github/webhook` in the Worker, code in `src/github/`. The body is read with the shared bounded reader from issue 011, capped at 1 MiB, and its HMAC-SHA256 signature (`X-Hub-Signature-256`) is verified in constant time before it is parsed. The route exists only when `GITHUB_WEBHOOK_SECRET`, `GITHUB_APP_ID` and `GITHUB_APP_PRIVATE_KEY` are set, all as Worker secrets.
- Events: `pull_request` (`opened`, `reopened`, `synchronize`, `edited`, `ready_for_review`; `closed` stops watching), `check_suite.rerequested` and `check_run.rerequested`. `check_suite.requested` is ignored, because `synchronize` already covers pushes.
- Each changed file, and the old name of a renamed file, is the path resource `path:<file>`, matched literally. The engine query `checkChange` decides. Shared leases block too, because merging is a write.
- The pull request's agent comes from a branch `alm/<agent id>/...` or a description line `ALM-Agent: <agent id>`. An agent with `meta.github` is recognised only on pull requests that login authored.
- Fencing: description lines `ALM-Fence: <lease key> <token>` must name a live lease held by the pull request's agent with that token.
- The check output names each holder (name and id), key, mode, fencing token, purpose, grant time, heartbeat and ETA, and the changed files it covers. Agent and author text is quoted in code spans with invisible and bidi characters flattened, and the summary ends with the data rule (issue 011). Agent ids, logins and fence keys from the pull request meet issue 011's limits.
- Re-runs: the Coordinator re-checks a watched pull request when an overlapping lease is released, expires, is taken over, or is newly granted, and posts a new check run when the outcome changes. Posting happens from the Coordinator's alarm, with retry and backoff. The Re-run button works too.
- App authentication: an RS256 JWT from the App's key (PKCS#1 as GitHub issues it, or PKCS#8), exchanged for an installation token limited to the repository and to Checks (write) and Pull requests (read).
- Engine query `holders(key)` and route `GET holders`: the MCP `who_holds` tool is now overlap-aware, closing the gap left by issue 003.
- Tests: recorded payloads (`tests/fixtures/github/`), a fake GitHub API (`tests/github-fake.ts`), unit tests in Node and end-to-end tests through the Worker and Durable Object.
- Deferred: merge queue support (`merge_group`); the live test with a real App after the first deploy (issue 033).
