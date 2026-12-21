---
title: "Merge check: support merge queues (merge_group events)"
labels: [type:feature, area:github]
milestone: "M2: v1.1"
---
The merge check runs on pull request events and lease changes, not on `merge_group` events (docs/github-app.md, "Limitations"). A merge queue waits for required checks on the merge group's own commit, so making **Agent Lock Manager** required in a repository that uses a merge queue stalls the queue: the check is never posted there. Teams large enough to use merge queues are the ones most likely to run many agents.

**Do**
- Subscribe to `merge_group` (`checks_requested`, `destroyed`) and verify it like any webhook.
- For a merge group, check the union of the changed files of the pull requests in the group against live leases, with the same rules as `checkChange`. Use each pull request's own agent: a file is exempt only for the agent of the pull request that changes it.
- Post the check run on the merge group's head SHA. Re-check when an overlapping lease changes while the group is queued, as for pull requests.
- Decide what a lease granted after a group was checked means. The check lags lease changes by seconds and is a guard, not the safety property (design invariant 1). Document the window.
- Respect `ALM-Fence:` lines of the grouped pull requests.
- Tests with recorded `merge_group` payloads against the fake GitHub API, including a group of two pull requests from different agents.
- Update `docs/github-app.md` (events to subscribe, limitations) and the merge check section of `docs/design.md`.
