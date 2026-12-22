# Rotate a deployment secret

`wrangler secret put` deploys at once: the new value is live as soon as the command returns. For production add `--env=""`, for staging `--env staging`. Never paste a secret on a command line, where the shell keeps it in its history: let Wrangler ask for it, or pipe it in.

After any rotation, **do not roll back to a version from before it**. A Worker version includes its secrets, so a rollback brings the old value back. If you must, rotate again afterwards ([deploy.md](deploy.md#roll-back)).

| Secret | Overlap of old and new? | What breaks in between |
| --- | --- | --- |
| [`API_TOKEN`](#operator-secret-api_token) | No | Whoever still uses the old one gets `401` |
| [`GITHUB_WEBHOOK_SECRET`](#github-webhook-secret-github_webhook_secret) | No | Deliveries are refused; a resync recovers them |
| [`GITHUB_APP_PRIVATE_KEY`](#github-app-private-key-github_app_private_key) | Yes | Nothing |
| [`ALERT_WEBHOOK_URL`](#alert-webhook-alert_webhook_url) | Yes | Nothing |

The signing secret of a tenant's security webhook is the tenant's, not the deployment's. Only its administrator can change it ([onboarding](../onboarding.md#security-webhook)).

## Operator secret (`API_TOKEN`)

It creates, suspends, deletes and restores tenants and workspaces, and administers the `default` tenant's workspaces. It does not open another tenant's workspaces.

1. Make a new value and save it in the password manager first: `openssl rand -hex 32`.
2. `npx wrangler secret put API_TOKEN --env=""`, and paste it.
3. Check both:

   ```bash
   curl -s -o /dev/null -w '%{http_code}\n' $BASE/v1/tenants -H "authorization: Bearer $OPERATOR"   # the old one: 401
   read -rs OPERATOR; export OPERATOR                                                              # paste the new one
   curl -s -o /dev/null -w '%{http_code}\n' $BASE/v1/tenants -H "authorization: Bearer $OPERATOR"   # 200
   ```

4. Update everything that used the old one. Dashboards opened with it are closed.

**If it leaked,** do steps 1 and 2 first, then look at what its holder did. In each tenant's events (`GET /v1/tenants/<t>/events`, and `default`), look for actions by `"role":"operator"` that were not yours: tenants suspended, installations bound, workspaces restored. Do not go by the `reason`: its holder wrote that too. Tenants with a security webhook were told of each action, so ask them. In the `default` tenant's workspaces it can do anything an admin can, so also check each ledger for operator rows, and `GET tokens` for tokens you did not issue. **Those tokens outlive the rotation: revoke them.**

## GitHub webhook secret (`GITHUB_WEBHOOK_SECRET`)

The App has one webhook secret, so the two sides differ for a moment. Deliveries in between are refused with `401`.

1. Make a new value: `openssl rand -hex 32`.
2. Open the App's settings on GitHub, paste it into **Webhook secret**, and do not save yet.
3. `npx wrangler secret put GITHUB_WEBHOOK_SECRET --env=""`, paste the same value, then press **Save changes** on GitHub straight away.
4. On GitHub, under **Advanced → Recent Deliveries**, redeliver one. Expect `202`. A `401` means the values differ.
5. Recover what was refused: `POST /v1/tenants/<t>/github/resync`, by each tenant's administrator (the operator for `default`), or wait for the hourly resync.

More than 10 refusals in an hour send an alert. After a rotation, one is expected if the App is busy.

**If it leaked,** someone could have sent forged deliveries. They cannot release a lease or make a check pass that should not, because the check is decided from GitHub's API and the leases. They could make the service forget a pull request or unbind an installation: look for `installation_deleted` in the tenants' events, and run the resync.

## GitHub App private key (`GITHUB_APP_PRIVATE_KEY`)

GitHub accepts several keys at once, so nothing is interrupted.

1. In the App's settings, under **Private keys**, click **Generate a private key**.
2. Pipe the downloaded file in, because the key has several lines:

   ```bash
   npx wrangler secret put GITHUB_APP_PRIVATE_KEY --env="" < ~/Downloads/<app-name>.<date>.private-key.pem
   ```

3. Check that the new key works **before** you delete the old one: run a resync (as above) and expect `ok: true`. `502` means GitHub refused the key.
4. Delete the old key on GitHub, and the downloaded file.

**If it leaked,** delete the old key first. Merge checks fail until step 2 is done, and catch up by themselves. The key can act for every installation of the App with the App's permissions: write checks, read pull requests.

## Alert webhook (`ALERT_WEBHOOK_URL`)

The URL is itself the secret: whoever has it can post to the channel.

1. Create a new webhook in the chat tool, and test it:

   ```bash
   read -rs URL; curl -s -X POST "$URL" -H 'content-type: application/json' -d '{"text":"Agent Lock Manager: test of a new alert webhook"}'
   ```

2. `npx wrangler secret put ALERT_WEBHOOK_URL --env=""`, and the same with `--env staging` if staging uses it.
3. When the test message has arrived, delete the old webhook.

A wrong URL fails quietly: alerts are then only in the logs, as `canary_alert_failed`.
