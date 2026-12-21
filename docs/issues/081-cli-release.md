---
title: "Release the alm CLI as built JavaScript"
labels: [type:chore, area:client, priority:P1, lane:south, gate:partner-required]
milestone: "M4: Design-partner readiness"
---
The `alm` CLI runs from TypeScript sources. A partner needs a built, versioned artefact.

**Do**
- Build `alm` to JavaScript (`tsconfig.bin.json`) and publish a versioned tarball through a release workflow.

**Acceptance**
The tarball runs `alm --version` on a clean machine with Node 20 or newer, and `alm claim` round-trips against staging.

**Gate:** B - required before design partners.

**Depends on:** none. Effort: 1 day.

**Related:** #82, #87, #12.

Source: design-partner readiness audit (2026-12-21), workstream S2.
