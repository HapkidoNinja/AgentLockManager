---
title: "Exclusive escalation for destructive operations"
labels: [type:feature, area:core]
milestone: "M2: v1.1"
---
Some operations (a force-push to main, dropping a table, a production deploy) need everyone else to stop.

- A workspace-wide escalation lease that waits for current leases to drain while blocking new grants.
- A required reason, a short maximum TTL, and a prominent ledger entry.
- Works with the queue (issue 013): escalation waits like any other claim but blocks those behind it.
