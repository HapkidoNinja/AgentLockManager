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
