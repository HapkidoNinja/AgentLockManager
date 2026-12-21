---
title: "GitHub installation lifecycle, webhook resync and merge-check alerts"
labels: [type:feature, area:github, priority:P1, lane:east, gate:partner-required]
milestone: "M4: Design-partner readiness"
---
The GitHub App does not react to uninstall, reinstall or repository removal, and a dropped webhook is never recovered.

**Do**
- Subscribe to `installation` and `installation_repositories` events. Uninstall unbinds and forgets watches. Reinstall shows as pending for the operator to bind. Repository removal forgets its PRs.
- `POST github/resync` (tenant admin) and an hourly resync that tracks unwatched open PRs.
- Alert when a watch reaches 8 failures, or signature failures exceed 10 an hour.

**Acceptance**
- Recorded payloads for uninstall, reinstall and repository removal.
- A dropped delivery is recovered by resync.
- A fake GitHub returning 500 fires exactly one alert.

**Gate:** C - required before design partners.

**Depends on:** #71, #75. Effort: 3 days.

**Related:** #49, #57.

Source: design-partner readiness audit (2026-12-21), workstream E2.
