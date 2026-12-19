---
title: "File and path resources with prefix and glob overlap"
labels: [type:feature, area:core]
milestone: "M1: Week-1 MVP"
---
Today a claim on `src/` and a claim on `src/a.ts` don't conflict, because keys are compared exactly.

**Do**
- Hierarchical keys such as `path:src/api/` and `path:src/api/user.ts`. A lease on a prefix conflicts with any lease beneath it and the reverse.
- Optional globs (`path:src/**/*.test.ts`) with a precise overlap test, or reject globs that can't be decided.
- Ranking for implicit path resources (e.g. rank by depth, then key) so ordering still holds.
- Tests for overlap in both directions, plus shared/exclusive combinations.
