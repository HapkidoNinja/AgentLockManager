---
title: "Live dashboard over WebSocket hibernation"
labels: [type:feature, area:dashboard]
milestone: "M1: Week-1 MVP"
---
A page per workspace showing live leases (holder, purpose, age, ETA, fencing token), waiters, and the ledger tail.

**Do**
- WebSocket endpoint on the DO using the hibernation API. Broadcast ledger events after each committed transaction.
- A static page served by the Worker. No framework needed.
- Read-only. Escape all agent-provided text (issue 011).
- Show the rank order visually so ordering violations are obvious.
