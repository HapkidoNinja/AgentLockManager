---
title: "Harden alarm-driven expiry"
labels: [type:feature, area:do]
milestone: "M1: Week-1 MVP"
---
Expiry re-arms the DO alarm for the earliest `heartbeatAt + ttlMs` after every mutation and on each alarm. Make expiry exactly once in effect, and make it survive crashes, retries and evictions. The rules stay in the engine. The DO only schedules alarms and calls the engine. See `docs/design.md` (Expiry and the alarm).

**Do**
- Test: an alarm fires and expires exactly the lapsed leases, then re-arms or clears.
- Avoid rewriting the alarm on every heartbeat when the earliest due time hasn't moved. Keep an alarm that is already early enough.
- Make an alarm failure safe to retry: expiry is idempotent, so log and rethrow so the platform retries. Re-arm even after a throw, with a backstop alarm in case the platform stops retrying.
- Plan the alarm from the leases as they are after the last await, so a lease granted, renewed or released while an alarm runs is never missed. Also wake for a lease that lapsed after the sweep.
- Compare only against the service clock. One rule decides both liveness and expiry. An early or duplicate alarm is harmless. A malformed due time counts as lapsed, so it never stalls the alarm.
- Keep fencing tokens strictly increasing across expiry, takeover and eviction.
- Broadcast each expiry to the live dashboard exactly once, across retries.
- Expose `nextExpiryAt` in `GET state` for the dashboard.
- Runtime tests drive the alarm directly: a throw mid-alarm, a crash before re-arming, requests that commit mid-alarm, eviction, and the ledger rows and dashboard frames that result.
