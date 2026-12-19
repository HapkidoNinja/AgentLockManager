---
title: "Declared and tainting properties"
labels: [type:feature, area:core]
milestone: "M3: Later"
---
Let agents declare properties of their work (e.g. "touches auth", "requires elevated permissions"). Some properties taint: anything that touches a tainted resource inherits the property until reviewed. This gives reviewers and the merge check something to act on.
