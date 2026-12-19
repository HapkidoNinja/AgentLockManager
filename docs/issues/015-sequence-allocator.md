---
title: "Sequence-number allocator"
labels: [type:feature, area:core]
milestone: "M2: v1.1"
---
Agents often need unique, ordered numbers: migration IDs, release numbers, port numbers.

- `allocate(sequenceName)` returns the next value, logged in the ledger.
- Optional reservation with release, so unused numbers can be reclaimed, with a choice between gap-free and gap-tolerant modes.
- Idempotent by nonce.
