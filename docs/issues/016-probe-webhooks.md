---
title: "Probe webhooks: server-side verification before takeover"
labels: [type:feature, area:do, type:security]
milestone: "M2: v1.1"
---
Takeover requires an independent probe confirming the resource is free. Today the client asserts it (`probeConfirmedFree`).

- Per-resource probe config: a URL the service calls (signed request), set by a workspace admin for a key prefix or a path key.
- Takeover calls the probe itself. The client's assertion is ignored when a probe is configured. Where none is, the takeover result and ledger label the assertion client-asserted.
- Probe results (verdict, latency, attempts, errors) are recorded in the takeover result, the ledger and the dashboard.
- Guard against SSRF (public https only, no redirects, size and time limits) and treat probe answers as untrusted (signed, strictly parsed).

Built-in checks such as "no commits on branch X since T" are left for a later issue.
