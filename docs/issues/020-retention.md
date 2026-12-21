---
title: "Ledger and nonce retention"
labels: [type:chore, area:do]
milestone: "M2: v1.1"
---
The nonce table and the ledger grow without bound.

Built (see [design.md](../design.md#retention)):

- Nonce results expire after a window (default 24 h), the documented retry window.
- Per-workspace retention policy, part of the workspace settings (`GET settings`, `POST settings {"retention": {...}}`, logged as `settings_changed`): ledger age limit (default 30 days), ledger row cap (default 100,000) and the nonce window. Changes are recorded as `retention_changed`.
- Pruning runs from the Durable Object alarm in small batches (500 rows), never on a request. It never deletes rows the merge check watcher has not read, rows that name a live lease, or nonce results inside their window. Each run that deletes ledger rows writes one `ledger_pruned` summary row.

Not built yet:

- Archive old ledger pages to R2 as JSONL, keeping a configurable tail in SQLite.
- Paginated ledger reads with a `next` cursor (`GET ledger` still returns at most 500 events a read).
