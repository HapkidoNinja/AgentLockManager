---
title: "Demo: three agents on two machines"
labels: [type:docs, area:demo]
milestone: "M1: Week-1 MVP"
---
A recorded demo (about 3 minutes) that shows what local tools can't do.

**Script**
1. Two agents on a laptop and one on a cloud VM share one workspace.
2. Two agents want the migrations resource; one waits and sees the holder's ETA.
3. An agent tries to take a lower-ranked resource and is refused (deadlock avoided).
4. Kill one agent: its lease expires on the alarm and work continues. Show the fencing token rejecting a late write.
5. A PR touching a leased path is blocked by the merge check.

**Deliverables**: video, a reproducible `examples/demo/` script, and a ledger excerpt.
