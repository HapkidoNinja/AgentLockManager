---
title: "Flaky test: merge check alarm brought forward for a due check"
labels: [type:bug, area:github]
milestone: "M1: Week-1 MVP"
---
`tests/runtime-operator/github.test.ts`, "brings a far-off expiry alarm forward for a due check, then goes back to the expiry plan (docs/issues/002)", failed once in CI on a docs-only pull request (#47). It passed on a re-run, passes locally, and passes on `main`.

```
AssertionError: expected 1797815939532 to be less than or equal to 1797812339540
```

**Analysis (likely cause, to confirm)**
- The failing assertion is the one right after the webhook: `expect(await alarm()).toBeLessThanOrEqual(Date.now()) // the check is due now, not in an hour`. The value read is about 3,600 s past `Date.now()`, which is the one-hour lease's due time (`dueAt`, TTL 60 min). So when the test read the alarm, it was set to the engine's expiry plan, not to the due merge check.
- The code path is synchronous up to that point. The Worker awaits `githubTrack` over RPC before it answers 202, and `githubTrack` calls `afterCommit`, which sets the alarm to the due time (now) because that is sooner than `dueAt` (`armAlarm` in `src/do/coordinator.ts`).
- But an alarm set to now is due at once, and workerd runs due alarms by itself, not only through `runDurableObjectAlarm`. If it fires between `send(...)` and the `getAlarm()` read, the alarm posts the check run to the fake GitHub, finds nothing else due, and re-arms to the engine's plan: `dueAt`. The test then reads exactly the value CI reported. The assertion checks a transient state that the runtime may already have moved past.
- The same race exists after `release` (`// the release makes the check due`). There a fired alarm would leave no leases and delete the alarm, so `getAlarm()` returns `null` and the assertion fails differently.
- `settle(stub)` and the `fake.latest()` assertions still hold in either order, which is why only the alarm-value assertions are flaky.

**Do**
- Make the assertions hold whichever runs first. For example, accept either an alarm at or before now, or an alarm already back at the expiry plan (`dueAt`, or `null` after the release) together with a check run already posted to the fake. Or assert on the watch's stored due time instead of the alarm.
- Keep what the test is for: the due check brings a far-off expiry alarm forward, and after the flush the alarm goes back to the engine's plan.
- Test-only change. The Coordinator's behaviour is correct either way: an alarm that fires early is the designed case (design.md, "Expiry and the alarm").
- Run the runtime-operator project repeatedly (for example 50 times) to confirm the flake is gone.
