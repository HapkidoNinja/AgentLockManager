---
title: "README polish and Deploy to Cloudflare button"
labels: [type:docs]
milestone: "M1: Week-1 MVP"
---
- Add the Deploy to Cloudflare button. The repo is set up for it: `wrangler.jsonc` carries the Durable Object binding and the `v1` migration (`new_sqlite_classes`), `package.json` has a `deploy` script (`wrangler deploy`) and a `cloudflare.bindings.API_TOKEN` description, and `.dev.vars.example` declares `API_TOKEN` so the setup page asks for it. Still to verify with a fresh account: that the deploy applies the migration and prompts for `API_TOKEN`. Cloudflare's docs do not describe migrations or empty secrets, so this needs one real deploy (issue #33).
- README rewritten as the front door: what and why, "Why not a lock file?" with a concrete cross-machine failure, features, quickstart, documentation links, known limitations. Includes a text architecture diagram.
- Moved out of this issue: the 60-second GIF and the demo section's content. They come from the demo (issue #8, `docs/demo.md`); the README's "Demo" heading links to it.
