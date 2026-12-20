---
title: "Cloudflare account and first deploy to workers.dev"
labels: [type:chore, area:worker]
milestone: "M1: Week-1 MVP"
---
Nothing is deployed yet. The GitHub merge check (#7) cannot be tested live, and the demo (#8) cannot be recorded, until the Worker runs at a public URL. The owner deploys from Windows with wrangler, to a `workers.dev` subdomain.

**Do** (PowerShell, in a clone of the repository)
1. Create or sign in to a Cloudflare account. The free plan is enough: the Coordinator uses the SQLite storage backend for Durable Objects (`new_sqlite_classes` in `wrangler.jsonc`).
2. `npm ci`, then `npx wrangler login`. It opens a browser to authorize wrangler.
3. `npx wrangler deploy`. On the first deploy wrangler asks for a `workers.dev` subdomain. The Worker is then at `https://agent-lock-manager.<subdomain>.workers.dev`.
4. Set the operator secret. Generate one with `node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"`, run `npx wrangler secret put API_TOKEN` and paste it at the prompt. Keep it in a password manager. Without it the API is open to anyone.
5. Smoke test: `curl.exe https://<worker>/health`. Mint a workspace admin token with `POST /v1/workspaces/<workspace>/tokens` and body `{"role":"admin"}`, using the operator secret as the bearer token, then open `https://<worker>/dashboard/<workspace>`.
6. GitHub App: follow `docs/github-app.md`. Create the App, set the three `GITHUB_*` secrets, install it on the repository and require the check. Then test #7 live: hold a lease on a path, open a pull request that changes a file under it, and see the check fail; release the lease and see the check pass.

**Notes**
- Secrets go in with `wrangler secret put` (or `.dev.vars` for local development). Never commit them.
- In Windows PowerShell 5.1, `curl` is an alias for `Invoke-WebRequest`. Use `curl.exe`.

**Blocks**: the live test of #7, and #8.
