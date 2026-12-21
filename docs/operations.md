# Operations

Staging, the canary and correctness monitoring (issue 075; design in [design.md](design.md#monitoring)).

## Staging

`npx wrangler deploy --env staging` creates a second Worker, `agent-lock-manager-staging`, with its own Durable Objects. Nothing in it touches production data. Only this environment has the cron (`*/5 * * * *`), the canary settings and the Analytics Engine dataset `alm_canary`. Check the bundle with `npx wrangler deploy --dry-run --outdir dist --env staging`.

## Secrets and variables (set by the owner, never committed)

Set each secret with `npx wrangler secret put NAME --env staging`.

| Name | Kind | What |
| --- | --- | --- |
| `API_TOKEN` | secret | Staging operator secret. Needed to create the canary tenant. |
| `CANARY_TOKEN` | secret | An agent token of the canary workspace. Without it the cron logs `canary_result` with `failed: "not_configured"` and does nothing else. |
| `ALERT_WEBHOOK_URL` | secret | An https URL that accepts `POST {"text": "..."}` (a Slack incoming webhook works). Without it a failure is logged and counted but nobody is told. |
| `CANARY_TARGET_URL` | variable | Base URL of the deployment to watch, for example production's `https://<name>.<account>.workers.dev`. Empty: staging watches itself. |
| `CANARY_TENANT`, `CANARY_WORKSPACE` | variables | Default `canary` and `canary`. |

## Create the canary workspace

1. Create the tenant and workspace on the deployment the canary targets, with that deployment's operator secret: `POST /v1/tenants {"id":"canary"}`, then `POST /v1/tenants/canary/workspaces {"name":"canary"}` with the tenant administrator credential the first call returned (once).
2. As that administrator, `POST /v1/tenants/canary/workspaces/canary/agents {"name":"canary"}`. The reply's `token` is `CANARY_TOKEN`.

## Reading it

- Workers Logs: filter `type = "ops_event"` for canary results, `type = "security_event"` for tenant refusals. Alert on any `security_event`.
- Analytics Engine, dataset `alm_canary`: availability is `avg(double1)`, latency is `quantile(double2)`, grouped by `index1` (the target host).

## The staging drill (Gate C)

Done by the owner, with a log of the times:

1. With the canary running green, stop the target (for example point `CANARY_TARGET_URL` at a Worker you disabled). Note the time. An alert must arrive within 10 minutes.
2. Seed a violation in the canary workspace of staging (two exclusive leases for one key, written through the Durable Object's storage in a test deployment). The next run's `verify` step fails and alerts.
3. Send a request to a workspace stamped with another tenant. One `security_event` appears in Workers Logs.

## Verify by hand

`GET /v1/workspaces/<ws>/verify` (or the tenant path) with any workspace token returns `{ ok: true, ... }` or the violations.
