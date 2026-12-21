---
title: "Merge check fails open when posting keeps failing"
labels: [type:bug, area:github]
milestone: "M1: Week-1 MVP"
---
In `src/github/watcher.ts`, after `MAX_FAILURES` failed attempts to sync a pull request the watch stops retrying (`due_at = NULL`) until a later webhook or lease change. The check run GitHub last received stays as it is, so if it was `success`, a pull request whose state has since changed (a lease released or taken over, a new head SHA whose run never posted) can still merge on that stale pass. The merge check fails open.

**Do**
- When a watch gives up, the check must not be left at `success` for the current state: keep retrying at the maximum backoff, and/or post (best effort) a non-success result for the head SHA so a stale pass cannot merge.
- Log the give-up as today.
- Tests (runtime operator, fake GitHub API): posting keeps failing after a passing run; the pull request does not stay mergeable on the old pass; a later success recovers.
