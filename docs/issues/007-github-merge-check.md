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
