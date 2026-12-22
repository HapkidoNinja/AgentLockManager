# Operations

Staging, the canary and correctness monitoring (issue 075; design in [design.md](design.md#monitoring)).

Procedures are in [runbooks/](runbooks/README.md): restoring a workspace, rotating secrets, suspending a tenant, revoking an agent, and deploying.

## Staging

`npx wrangler deploy --env staging` creates a second Worker, `agent-lock-manager-staging`, with its own Durable Objects. Nothing in it touches production data. Only this environment has the canary cron (`*/5 * * * *`), the canary settings and the Analytics Engine dataset `alm_canary`. Check the bundle with `npx wrangler deploy --dry-run --outdir dist --env staging`.

## Secrets and variables (set by the owner, never committed)

Set each secret with `npx wrangler secret put NAME --env staging`.

| Name | Kind | What |
| --- | --- | --- |
| `API_TOKEN` | secret | Staging operator secret. Needed to create the canary tenant. |
| `CANARY_TOKEN` | secret | An agent token of the canary workspace. Without it the cron logs `canary_result` with `failed: "not_configured"` and does nothing else. |
| `ALERT_WEBHOOK_URL` | secret | An https URL that accepts `POST {"text": "..."}` (a Slack incoming webhook works). Without it a failure is logged and counted but nobody is told. |
| `CANARY_TARGET_URL` | variable | Base URL of the deployment to watch, for example production's `https://<name>.<account>.workers.dev`, or staging's own URL. A `workers.dev` URL of the same account works only with the flag below. Empty: staging calls its own handler, which checks the service but cannot see an outage. |
| `CANARY_TENANT`, `CANARY_WORKSPACE` | variables | Default `canary` and `canary`. |

**The `global_fetch_strictly_public` flag.** Cloudflare refuses a `fetch` from one Worker to another on the same `workers.dev` subdomain with [error 1042](https://developers.cloudflare.com/workers/observability/errors/) unless the calling Worker has this [compatibility flag](https://developers.cloudflare.com/workers/configuration/compatibility-flags/#global-fetch-strictly-public). `wrangler.jsonc` sets it in `env.staging` only, because only staging runs the canary. An environment's `compatibility_flags` replace the top-level list, so a flag added at the top level must be added to `env.staging` too. The flag does nothing in local development, so only a deployed canary shows that it works.

**Production** takes one of these too: set `ALERT_WEBHOOK_URL` there as well (`npx wrangler secret put ALERT_WEBHOOK_URL`) to receive the merge-check alerts below. The canary's other settings stay in staging.

**Dashboard variables and deploys.** `wrangler deploy` deletes dashboard variables that are not in `wrangler.jsonc`, unless it runs with `--keep-vars`. `HOSTED_MODE` is not in that file: set it as a secret (`npx wrangler secret put HOSTED_MODE`), which a deploy never removes, or keep it as a dashboard variable and run every deploy as `npx wrangler deploy --keep-vars`. The `CANARY_TARGET_URL`, `CANARY_TENANT` and `CANARY_WORKSPACE` variables are in `wrangler.jsonc` (`env.staging.vars`), so each staging deploy sets them to the file's values, with or without the flag: change them there, or pass `--var NAME:value`.

## GitHub merge-check alerts

Issue 076. Both environments run an hourly GitHub resync (`7 * * * *`), which does nothing without the GitHub App's secrets. Alerts go to that Worker's `ALERT_WEBHOOK_URL`, and to its logs whether or not one is set.

| Alert | Log line | What to do |
| --- | --- | --- |
| A merge check failed to update 8 times in a row. One alert per run of failures. | `ops_event` `merge_check_stuck` | `npx wrangler tail` shows the `github:` errors. Check GitHub's status, the App's key, and whether the App is still installed on the repository. It retries every 15 minutes by itself. |
| More than 10 webhook deliveries in an hour failed signature verification. At most one alert an hour. | `security_event` `github_signature_failures` | Compare the App's webhook secret with `GITHUB_WEBHOOK_SECRET`. After fixing it, resync: `POST /v1/tenants/<tenant>/github/resync` (tenant administrator), or wait for the hourly run. If they match, someone is posting to the webhook; those requests are refused. |

`ops_event` `github_resync` reports each resync (`ok`, counts, `failures`), and `github_installation` each uninstall, install and repository removal. Pending installations: `GET /v1/github/installations/pending` with the operator secret. More in [github-app.md](github-app.md#lifecycle-and-resync).

## Tenant webhook notices

Issue 074. `ops_event` `tenant_webhook_failed`: a notice to a tenant's [security webhook](design.md#security-webhook) was given up, with the tenant id, the notice id, the event, an error code and the number of attempts. Nothing the tenant asked for was lost: the event is in `GET /v1/tenants/<t>/events`. If one tenant's notices keep failing, tell its administrator, who sees the cause in `GET /v1/tenants/<t>/webhook`. The operator can neither see nor change the address. `timeout` or `network` for several tenants at once points at our side: check Cloudflare's status.

## Create the canary workspace

1. With the deployment's operator secret, `POST /v1/tenants {"id":"canary","reason":"monitoring"}` on the deployment the canary targets. The reply holds a one-time enrollment code (valid 24 hours), not a credential. Redeem it with `POST /v1/tenants/canary/enroll {"code":"almenroll_..."}`: that reply holds the tenant administrator credential and the recovery code, once, so store both. Then, with the credential, `POST /v1/tenants/canary/workspaces {"name":"canary"}`.
2. As that administrator, `POST /v1/tenants/canary/workspaces/canary/agents {"name":"canary"}`. The reply's `token` is `CANARY_TOKEN`.

## Reading it

- Workers Logs: filter `type = "ops_event"` for canary results, `type = "security_event"` for tenant refusals. Alert on any `security_event`.
- Analytics Engine, dataset `alm_canary`: availability is `avg(double1)`, latency is `quantile(double2)`, grouped by `index1` (the target host).

## The staging drill (Gate C)

Done by the owner, with a log of the times:

1. Set `CANARY_TARGET_URL` first: with it empty the canary cannot see an outage. With the canary running green, stop the target (for example disable its `workers.dev` route in the dashboard, or point `CANARY_TARGET_URL` at a Worker you disabled). Note the time. An alert must arrive within 10 minutes.
2. Seed a violation in the canary workspace of staging (two exclusive leases for one key, written through the Durable Object's storage in a test deployment). The next run's `verify` step fails and alerts.
3. Send a request to a workspace stamped with another tenant. One `security_event` appears in Workers Logs.

## The flood drill (Gate A)

Done by the owner against staging, never production; staging has its own rate-limit namespaces. The tests (`tests/runtime-operator/tenant-limits.test.ts`) show that a flood stops before the registry. Only a real run can show the latency.

1. On staging, create two tenants, A and B, each with a workspace and an agent.
2. Baseline: for 5 minutes, have B's agent claim and release one key about 5 times a second from one machine. Note the claim p95.
3. From another machine with a different public address, send 2,000 requests a second to A's `claim` route, each with a new made-up bearer (`alm_<random>`), and repeat step 2 meanwhile.
4. Pass: B's p95 is within 20% of the baseline, B gets no `429`, and the attacker gets `429` for nearly everything. Up to about 600 requests per 10 seconds and Cloudflare location get `401` instead, a little more while counts settle.

## Verify by hand

`GET /v1/workspaces/<ws>/verify` (or the tenant path) with any workspace token returns `{ ok: true, ... }` or the violations. If a workspace's data is damaged, see [runbooks/restore.md](runbooks/restore.md).
