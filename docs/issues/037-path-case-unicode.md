---
title: "Path keys are case-sensitive and not Unicode-normalized"
labels: [type:bug, area:core]
milestone: "M2: v1.1"
---
Path keys compare as exact strings (`src/core/paths.ts`; see the known limitations in `docs/design.md`). On a case-insensitive file system, the default on Windows and macOS, `path:src/Api.ts` and `path:src/api.ts` name the same file but do not conflict. Likewise `é` written as one code point (NFC) or as `e` plus a combining accent (NFD) gives two keys for one name, and some macOS tools produce NFD. Two agents on different machines can each hold their own spelling and edit the same file. The merge check (#7) inherits this: a pull request that changes `src/Api.ts` is not blocked by a lease on `path:src/api.ts`.

**Do**
- Normalize every path key, and every file path the merge check reads, to NFC when parsing.
- Add a per-workspace setting for case: `sensitive` (the default, as git compares) or `insensitive`. An insensitive workspace compares case-folded segments, folded without regard to locale.
- Overlap (`pathsOverlap`, `coversPath`) and ordering (`comparePathKeys`, `subtreeBefore`) must use the same normalized form, or the span argument for deadlock freedom breaks. Keep the original spelling for display and in the ledger.
- Tests for overlap and ordering under both settings, including NFC/NFD pairs.
- Update the known limitation in `docs/design.md`.

Related: key syntax refuses `[`, `]`, `{`, `}` and `\`, so a file whose name contains them, such as a Next.js route `app/[slug]/page.tsx`, can be locked only through a parent directory or a glob (`path:app/*/page.tsx`). The merge check reads changed file names literally, so it still matches them against such keys.
