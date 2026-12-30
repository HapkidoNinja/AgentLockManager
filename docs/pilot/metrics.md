# Pilot metrics

What the service counts for a design-partner pilot, and what each number is judged against ([memo](../memo.md) section 8). How it is computed: [design.md](../design.md#pilot-metrics).

## Read them

Use a workspace **admin** token. Agent tokens are refused.

```sh
export ALM_URL=https://<deployment>  ALM_WORKSPACE=<workspace>  ALM_TOKEN=<admin token>
alm metrics              # last 7 UTC days, by week
alm metrics --days 90    # the whole pilot so far
```

Add `ALM_TENANT=<tenant>` for a tenant's workspace. The dashboard's "Pilot metrics" panel shows the same when connected with an admin token, and `GET /v1/workspaces/<workspace>/metrics?days=N` returns it as JSON.

The claim and release that `alm doctor` makes to check a setup are not counted.

Counts are kept for 90 UTC days, today included, and then deleted, also in a workspace nobody uses. 90 days is the longest window a report can ask for, and covers a pilot of 8 to 12 weeks. If a pilot is extended, save a report before its first days pass that limit.

Read `coveredFrom` first: if it is later than `window.from`, the window is only partly measured.

## Metrics and targets

"Memo" targets come from the memo. "Proposed" targets are starting points, to agree with each partner before enforced operation. The memo sets **no numeric threshold for operational value**.

| Metric | Meaning | Memo section 8 | Target |
|---|---|---|---|
| `claimsGranted` | Claims granted, re-claims included | "Agents don't claim reliably" | Proposed: every agent working on a shared resource shows claims each week |
| `conflictsRefused` | Claims refused because another agent held the resource, or had waited longer for it | "Too little contention" | Memo: no number. Contention only; see below |
| `upgradeConflicts` | Shared-to-exclusive upgrades refused | "Friction outweighs benefit" | Proposed: near zero after the first week |
| `rankViolations` | Claims, takeovers or escalations refused for breaking the order | "Friction outweighs benefit" | Proposed: falling week on week |
| `takeovers.serverProbed` | Stale leases taken over after the service's probe | Operational: crash recoveries | Proposed: every takeover on migrations and deploys |
| `takeovers.clientAsserted` | Takeovers on the taker's word | Operational: crash recoveries | Proposed: zero on migrations and deploys |
| `escalations.requested`, `.granted` | Whole-workspace holds asked for and made active | Operational: value and friction on destructive work | No target |
| `mergeChecks.blockedByLeases` | Commits a lease stopped at the merge check | Contention; "only the merge check works" | Memo: no number. Review each with the team. Proposed: fewer than `conflictsRefused`, so that claims catch conflicts first |
| `mergeChecks.failedOther` | Commits failed for another reason, such as the gate | Friction | Proposed: only real gate failures |
| `mergeChecks.passed` | Commits the check passed | Enforced operation is in use | Proposed: above zero every week of enforced operation |
| `gateResults.passed`, `.failed`, `.pending` | Gate runs recorded | Friction | No target |
| `activeAgents` | Agents whose requests wrote to the ledger | Coverage; "status quo is good enough" | Memo: several agents per team. Proposed: no week-on-week fall without a reason |
| `holds`, `medianHoldMs` | Leases ended, and how long they were typically held | "Friction outweighs benefit" | No target |

The issue's list maps as: claims (`claimsGranted`), conflicts refused (`conflictsRefused`), takeovers server-probed or client-asserted (`takeovers`), merge checks blocked (`mergeChecks.blockedByLeases`), escalations (`escalations`), agents active (`activeAgents`).

## What the numbers do not show

- **A refused claim is not a prevented conflict.** The memo counts as value only a *confirmed prevented conflict*: one the team reviews and agrees would have collided. Review `claim_denied` rows (`GET ledger`) and blocked pull requests weekly, while the ledger still holds them (30 days by default).
- A client that polls while it waits adds one `conflictsRefused` per attempt. So does each attempt to claim a free resource that is kept for an agent that has waited longer. A batch claim of several keys that is refused adds one in all, and a granted one adds a `claimsGranted` for each key. Compare partners with care.
- Merge checks need the GitHub App, and are counted only from the version that added them.
- Not measured here: safety violations (`GET verify`, target zero, memo), uptime (the canary, [operations.md](../operations.md)), claim latency from partners' machines, machines and vendors per team (memo: cross-machine at every partner, cross-vendor at one or more), waiting time, opt-outs and false blocks (ask), whether an internal script covers the need, willingness to pay (memo: at least one concrete paid commitment), and a move to one vendor's coordination.

Two or more of the memo's kill signals across partners means stop or narrow the product.

## Staging run (Gate F)

After deploying this version to staging, let the canary and test traffic run, then run `alm metrics --days 7` against the canary workspace and a test workspace, and keep the output with the pilot records. Every field above is printed, zeros included.
