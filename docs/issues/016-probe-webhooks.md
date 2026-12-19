---
title: "Probe webhooks: server-side verification before takeover"
labels: [type:feature, area:do, type:security]
milestone: "M2: v1.1"
---
Takeover requires an independent probe confirming the resource is free. Today the client asserts it (`probeConfirmedFree`).

- Per-resource probe config: a URL the service calls (signed request), or a built-in check such as "no commits on branch X since T".
- Takeover calls the probe itself. The client's assertion is ignored when a probe is configured.
- Probe results are recorded in the ledger.
