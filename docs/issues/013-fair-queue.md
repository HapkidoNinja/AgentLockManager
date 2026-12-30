---
title: "Fair wait queue with priority and anti-starvation"
labels: [type:feature, area:core]
milestone: "M2: v1.1"
---
Today a conflicting claim is refused and the caller retries. Add an opt-in queue.

**Rules**
- `claim(..., wait: true)` enqueues the request; release or expiry grants it to the head of the queue.
- Non-preemptive priority: a higher priority never evicts a holder, it only orders the queue.
- Anti-starvation: a waiter passed over 3 times is promoted to the head.
- Queued grants still obey ranked acquisition, re-checked at grant time.
- Waiters learn of grants via the WebSocket or MCP notification; that is a liveness hint, and the lease itself is the truth.

**Scope.** Planned together with issue 014. The approved plan, with its exact rules, is in three comments on the GitHub issue; the second replaces parts of the first, and the third changes one rule (from 30 minutes on, a blocked wait again keeps only what is fought over). It changes the rules above: there is no automatic grant (a freed key is kept for the first waiter for a short time, and that agent gets it by asking again), there are no priorities, and nothing counts how often a waiter was passed over. It builds on the waits of issue 143, in two parts:

1. **Batch waits.** `claim_batch` takes `wait`, as `claim` does: one wait for the whole set, still granted all or none. It keeps its age while the agent asks for the same or fewer keys. The keys in open waits are capped. See `docs/design.md`, "Waits". Built.
2. **The queue and its setting.** Whose turn it is follows from the leases and the waits at the moment of each claim. On by default; an admin can turn it off with `waitQueue`. A place is used once, a batch that can never be granted gets none, and an agent can always have one wait for a single key on record. The exact rules, and what they do not promise, are in `docs/design.md`, "The queue". Built, which closes this issue.

Showing the line to agents and people (the dashboard, messages, the finish times of those ahead) is issue 014.
