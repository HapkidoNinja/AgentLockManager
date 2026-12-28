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

The tarball is a GitHub Release asset, not an npm package. `scripts/smoke-cli.mjs` checks the acceptance: CI runs it on Linux, macOS and Windows with Node 20 and 24, and `--live` runs the claim against staging. After a release, the workflow `release-check.yml`, started by hand, installs the published file from its address on fresh Linux, macOS and Windows machines with Node 20, without a clone, and runs `alm --version`, `alm help` and both hooks. Publish steps: [client.md](../client.md#publish-a-release).

**Gate:** B - required before design partners.

**Depends on:** none. Effort: 1 day.

**Related:** #82, #87, #12.

Source: design-partner readiness audit (2026-12-21), workstream S2.
