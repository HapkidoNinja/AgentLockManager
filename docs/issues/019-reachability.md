---
title: "Reachability: detect agents that have gone dark"
labels: [type:feature, area:do]
milestone: "M2: v1.1"
---
Distinguish "agent is slow" from "agent can't reach us".

- Track last contact per agent. Mark agents dark after N missed heartbeat intervals, shown on the dashboard.
- Dark is information only. Lease expiry and takeover rules don't change.
- Optional notification to a webhook when an agent goes dark while holding leases.
