# Deploy safely

## The command

Production, always exactly this:

```bash
npx wrangler deploy --env="" --keep-vars
```

- `--env=""` names the top-level (production) configuration. Without it Wrangler guesses, because `wrangler.jsonc` also has a `staging` environment.
- `--keep-vars` keeps variables set in the Cloudflare dashboard. Without it Wrangler deletes the ones that are not in `wrangler.jsonc`. If one of them was `HOSTED_MODE` or `GITHUB_REQUIRE_TENANT`, a hosted deployment would quietly start to serve the `default` tenant. Secrets are always kept.

Staging: `npx wrangler deploy --env staging`.

## Before

1. You are on the commit to release, with nothing uncommitted: `git status --short` prints nothing, and CI is green on it.
2. `npm ci && npm run check`.
3. `npx wrangler deploy --dry-run --outdir dist --env=""` bundles. Read the list of bindings.
4. If `migrations` in `wrangler.jsonc` changed, stop and think: **a Durable Object migration cannot be rolled back.**
5. **No restore is unfinished.** If one is, finish it first ([restore.md](restore.md#if-something-goes-wrong)).
6. Note the version now running, in case you must go back: `npx wrangler deployments list --env=""`.
7. Deploy to staging, and wait for two green canary runs (10 minutes).

## Deploy and check

A deploy restarts every workspace. Requests in flight can fail, and the client retries. Leases and data are kept.

```bash
npx wrangler deploy --env="" --keep-vars
curl -s $BASE/health | jq                                                           # "secured": true
curl -s -o /dev/null -w '%{http_code}\n' $BASE/v1/workspaces/x/state                 # hosted deployment: 404
curl -s -o /dev/null -w '%{http_code}\n' $BASE/v1/tenants -H "authorization: Bearer $OPERATOR"   # 200
npx wrangler tail --env="" --format json                                            # a few minutes: no new errors
```

If GitHub is connected, open the App's **Recent Deliveries**, redeliver one and expect `202`.

## Roll back

```bash
npx wrangler deployments list --env=""
npx wrangler rollback <version id> --env=""
```

- **Only the code and its settings go back.** Stored data does not. Rows a newer version wrote stay.
- **Secrets go back too.** A version includes the secrets it ran with, so rotate again any that changed since ([secret-rotation.md](secret-rotation.md)).
- Cloudflare refuses a rollback across a Durable Object migration. Fix forward instead.
- **Never roll back to a version older than issue 078 while a restore is unfinished.** That version does not ask the registry when a workspace starts, so it could hand out fencing tokens again. Finish the restore first.
- **Rolling back to a version from before approval rows were kept longer (issue #173) loses nothing that was moved already:** that version does not know the table and leaves it alone, and the limits for approval rows stay stored. But it does not show those rows in the ledger, and it deletes approval rows that reach the general limits in the meantime.
