---
title: "Harden alarm-driven expiry"
labels: [type:feature, area:do]
milestone: "M1: Week-1 MVP"
---
Expiry re-arms the DO alarm for the earliest `heartbeatAt + ttlMs` after every mutation and on each alarm.

**Do**
- Test: an alarm fires and expires exactly the lapsed leases, then re-arms or clears.
- Avoid rewriting the alarm on every heartbeat when the earliest due time hasn't moved.
- Make an alarm failure safe to retry: expiry is idempotent, so log and rethrow so the platform retries.
- Expose `nextExpiryAt` in `GET state` for the dashboard.
