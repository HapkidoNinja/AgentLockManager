---
title: "Ledger and nonce retention"
labels: [type:chore, area:do]
milestone: "M2: v1.1"
---
The nonce table and the ledger grow without bound.

- Expire nonce results after a window (e.g. 24 h), documented as the retry window.
- Archive old ledger pages to R2 as JSONL, keeping a configurable tail in SQLite.
- Paginated ledger reads with a `next` cursor.
