---
title: "Blackout windows for unmanaged actors"
labels: [type:feature, area:core]
milestone: "M3: Later"
---
Cron jobs, humans and legacy scripts don't take leases. Let a workspace declare scheduled windows during which a resource is treated as held by an external actor ("nightly backup 02:00–02:30 holds db:*").
