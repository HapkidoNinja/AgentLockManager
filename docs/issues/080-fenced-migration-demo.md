---
title: "Demo: a migration runner whose database enforces fencing tokens"
labels: [type:feature, area:demo, priority:P1, lane:south, gate:partner-required]
milestone: "M4: Design-partner readiness"
---
Fencing tokens only protect a resource whose store checks them. Show it end to end with a database that does.

**Do**
- `examples/fenced-migration`: the write runs in one transaction with `UPDATE alm_fence SET token=$t WHERE key=$k AND token < $t` and rolls back on zero rows.

**Acceptance**
A CI test: A claims (token n) and stalls past its TTL, B claims (n+1) and migrates, A resumes and the database rejects its write. The final state holds only B's change.

**Gate:** D - required before design partners.

**Depends on:** none. Effort: 2 days.

**Related:** #83, #36.

Source: design-partner readiness audit (2026-12-21), workstream S1.
