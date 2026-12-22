# Suspend a tenant

Stops everything a tenant does at once, and keeps its data. The operator does it. The `default` tenant cannot be suspended.

Use it when a tenant's credential has leaked, for abuse, or to quiet its agents before a [restore](restore.md).

## Suspend

```bash
curl -s -X POST $BASE/v1/tenants/$TENANT/suspend -H "authorization: Bearer $OPERATOR" \
  -d '{"reason": "credential leaked, call us"}' | jq
```

- **Look at `notifyFailed`.** It lists workspaces that could not be told. Routing to them stops anyway within 5 seconds, but their open dashboards may stay connected. Repeat the call until it is empty.
- Every request from the tenant now gets `403 tenant_suspended`: API, MCP and dashboard.
- **Leases are not released.** They lapse after their TTL, because nobody can heartbeat them.
- **Merge checks stop.** GitHub's deliveries are accepted and ignored. A pull request that already has a passing check keeps it, and a new commit gets none. If the check is required, new commits cannot merge; tell the tenant.

The tenant reads the reason in its events, and its security webhook, if it has one (`securityWebhook` in `GET /v1/tenants/<t>`), sends it. Still tell its administrator what has to happen before you resume.

## While it is suspended

- **The tenant's credential leaked:** the operator cannot replace it. Resume the tenant at a time agreed with its administrator, who then at once uses the recovery code (`POST /v1/tenants/<t>/recover`). That ends the old credential within 5 seconds. An ordinary `rotate` would leave it working for 24 hours. Then they check `GET tokens` in each workspace and [revoke](agent-revocation.md) what is not theirs.
- **The tenant must go:** `DELETE /v1/tenants/<t>` with a `{"reason"}` works while it is suspended. It is final.

## Resume

```bash
curl -s -X POST $BASE/v1/tenants/$TENANT/resume -H "authorization: Bearer $OPERATOR" \
  -d '{"reason": "credential replaced"}' | jq
```

1. Repeat until `notifyFailed` is empty. A workspace that was not told goes on refusing.
2. The tenant's administrator runs `POST /v1/tenants/<t>/github/resync`, because pull request events were ignored meanwhile.
3. Agents claim again. Leases that lapsed are gone.

Check with `GET /v1/tenants/<t>/events`: `tenant_suspended` and `tenant_resumed`, each with the actor and the reason.
