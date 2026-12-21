---
title: "Exclusive escalation for destructive operations"
labels: [type:feature, area:core]
milestone: "M2: v1.1"
---
Some operations (a force-push to main, dropping a table, a production deploy) need everyone else to stop.

- A workspace-wide escalation lease that waits for current leases to drain while blocking new grants.
- A required reason, a short maximum TTL, and a prominent ledger entry.
- Works with the queue (issue 013): escalation waits like any other claim but blocks those behind it.

**Decision** (as built): one lease on the reserved key `alm:escalation`, first in the acquisition order, so only an agent holding nothing may escalate (`rank_violation` otherwise). `POST escalate {reason, ttlMs?, etaAt?, nonce}` (MCP `escalate`, client `escalate`/`withEscalation`, `alm escalate`).
- **Pending** while other agents hold live leases (`waitingOn`, fencing token 0). Claims and takeovers by agents holding nothing are refused with `escalated`; agents holding leases may keep claiming in ranked order so they can finish. Blocking them too would deadlock (the escalation waits on them while they wait on it).
- **Active** when the escalator calls `escalate` again after the drain: same lease id, a new fencing token that covers every key in `fence`, and `escalation_granted`. Every other claim and takeover is refused, and the merge check fails every other agent's pull request. A pending escalation is shown in the check but blocks nothing.
- Required reason (stored as the lease's purpose, untrusted text). TTL at most 10 minutes, default 5; heartbeats keep it, release or expiry ends it, and it is never taken over (`escalation_lease`).
- One at a time, never queued: a second is refused with `escalation_conflict`.
- Ledger: `escalation_requested`, `escalation_granted`, `escalation_denied`, `escalation_ended`. The dashboard shows a banner.
- The queue (issue 013) is not built yet. When it is, a pending escalation is a queued claim on a lowest-ranked gate: agents holding nothing queue behind it, holders never wait on it. See docs/design.md, "Escalation".
