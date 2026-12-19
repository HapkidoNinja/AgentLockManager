---
title: "Reconciler against git"
labels: [type:feature, area:github]
milestone: "M3: Later"
---
Periodically compare leases with reality: path leases with no branch activity, branches touching leased paths without a lease, merged PRs whose leases were never released. Report the drift. Fix it only on explicit approval.
