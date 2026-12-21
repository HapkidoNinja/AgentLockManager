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

**Notes**
- Waiting is not queued until issue 013, so "waiters" are shown as recent contenders: agents refused for a conflict on a held resource in the last 10 minutes who have not since been granted it.
- Agent names come from `agent_registered` events in the ledger tail. Agents registered before the tail show a short id.
- Browsers cannot set `Authorization` on a WebSocket, so the page swaps its token for a single-use ticket (`POST live/ticket`) and opens the socket with that (issue 079; it first sent the token as a subprotocol, which request logs record). The Coordinator then authorizes the stream as the `read` operation (issue 004), so any valid token for the workspace may watch. A socket whose token or agent is revoked is closed with code 1008.
