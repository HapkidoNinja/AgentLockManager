# Restore a workspace to an earlier moment

Puts everything one workspace stores back to how it was at a moment in the last 30 days. Only the operator can do it. Design: [design.md](../design.md#restore).

Use it when a workspace's data is damaged or was changed by mistake, and the change cannot simply be made again. For one wrong setting, set it back instead.

**It cannot restore** a deleted workspace or tenant (deletion is final), the tenant registry itself (tenants, credentials, installation bindings), or anything older than 30 days.

## What it does to people working

| | After the restore |
| --- | --- |
| **Leases** | All end, both the ones held now and the ones held at that moment. Everyone claims again. |
| **Fencing tokens** | Continue above the highest ever handed out. No token is issued twice, and every token from before the restore stops validating. |
| **An agent in the middle of an edit** | Has lost its lease. It finds out at its next heartbeat, and until then another agent may be granted the same key. **Stop the agents first** (step 2). |
| **Requests during the restore** | Get `503 restoring`, usually for a few seconds. The client retries. |
| **Revoked tokens and agents** | Stay revoked. |
| **Keys that need an approval** | All are frozen: those marked at that moment and those marked just before the restore. No approval is in force. Every open freeze of both moments is open, once. A key whose record is damaged is closed too, and does not stop the restore. **This stops nothing yet:** no lease or grant is checked against an approval ([design.md](../design.md#approvals)). |
| **Tokens and agents created since that moment** | Are gone, and answer `401`. Register them again. |
| **Signing keys for grants** | Are as they were then. If one was replaced since, the resource refuses every new grant with `unknown_key_id`: issue, install and activate a new key ([design.md](../design.md#signed-grants)). |
| **Settings, resources, probes and the probe secret** | Are as they were then. If a setting was tightened, or the probe secret was rotated since, do it again. |
| **The ledger** | Rows written since that moment are gone. A `workspace_restored` row says which. |
| **Suspension and the tenant's limits** | Stay as they are now. A workspace that is over a limit loses nothing; more is refused. |
| **Open dashboards** | Close and reconnect by themselves. |
| **Merge checks** | Every watched pull request is fetched and its check posted again. The restore also runs a resync, to find pull requests opened since. If the reply has `github.skipped` above 0, the workspace was at its `watchesPerWorkspace`: resync again after a minute, when closed pull requests have made room. |

## Steps

1. **Choose the moment.** Find the last good state in the ledger or the logs, and use a time just before the damage. Ledger times (`ts`) are milliseconds, and `at` takes them as they are. The platform finds the *approximate* point, so leave a margin. A tenant's workspace can go back to 5 minutes after it was created, at the earliest.
2. **Stop the agents.** For a tenant, [suspend it](tenant-suspension.md) and tell its administrator. The `default` tenant cannot be suspended, so ask its users to stop.
3. **Restore**, with one of `minutesAgo` or `at`:

   ```bash
   curl -s -X POST $BASE/v1/tenants/$TENANT/workspaces/$WS/restore \
     -H "authorization: Bearer $OPERATOR" \
     -d '{"minutesAgo": 10, "reason": "settings overwritten by a script"}' | jq
   # or: {"at": 1769868000000, ...}   or: {"at": "2026-01-31T14:00:00Z", ...}
   ```

   The reply has `restored: true`, `durationMs`, `leasesEnded` and `fencingTokensAbove`. If `unreadableCredentials` is above 0, some stored credentials were too damaged to tell whether they had been revoked: have the workspace's administrator review `GET tokens`.
4. **If the reply is `503` or never came,** see below. Do not deploy or roll back until the restore has finished.
5. **Start again.** Resume the tenant. For a suspended tenant the restore could not run the resync, so its administrator runs it now: `POST /v1/tenants/$TENANT/github/resync` (or wait for the hourly one).
6. **Check.** The workspace's administrator calls `GET verify` and expects `ok: true`, then checks the settings and the tokens. Tell the agents to claim again.

The restore is on record: `GET /v1/tenants/$TENANT/events` (`default` too) and the workspace's ledger, each with the actor and the reason. The tenant's security webhook, if it has one, sends it too.

## If something goes wrong

| Reply | Meaning | Do |
| --- | --- | --- |
| `503`, "Nothing was restored" | It stopped before changing anything. The workspace is running. | Try again, or choose another moment. |
| `503`, "More must survive the restore than can be kept for it" | The workspace has too many revoked tokens and agents, or too many marked keys with open freezes (more than 1.9 MB). Nothing was restored, and the workspace is running. | Trying again does not help. Have people open or unmark keys with very many freezes. If that is not the cause, report it. |
| `503`, "The restore has not finished" | It was interrupted. The workspace answers `503` until it is finished: a safe stop. | Send `{"resume": true}`. Repeat until it answers `200`. |
| `409`, "interrupted" | An earlier restore was never finished. | Send `{"resume": true}`. You can undo it afterwards. |
| `409` on a deletion, "is being restored" | Same. | Finish the restore, then delete. |
| `400`, "was created at" | The moment is before this workspace existed, or too close to its creation. | Choose a later one. |
| `404` | No such workspace, or it was deleted. | It cannot be restored. |
| `429`, `tenant_limit` | The tenant is over its requests per minute. Nothing was done. | [Suspend the tenant](tenant-suspension.md): a restore is then not counted. Send the request again, `resume` too. |

If `resume` keeps failing, read the Worker's logs (`npx wrangler tail --env=""`) for lines starting `workspace:` or `registry:`.

**Undo.** `{"undo": true, "reason": "..."}` goes back to just before the last restore. It works for 30 days, ends all leases again, and can itself be undone.

## Staging drill

This is the acceptance test of issue #78: restore a corrupted workspace to T-10 minutes and record the time. It is also the only test of Cloudflare's own restore, which does not work in local development. Allow 30 minutes. Needs the staging Worker of issue #88, and the variables from [the conventions](README.md#conventions) set for **staging**.

**1. Set up a tenant and a healthy workspace (T-20).**

```bash
export TENANT=drill-$(date +%m%d%H%M) WS=main
T=$BASE/v1/tenants/$TENANT; W=$T/workspaces/$WS
CODE=$(curl -s -X POST $BASE/v1/tenants -H "authorization: Bearer $OPERATOR" -d "{\"id\":\"$TENANT\",\"reason\":\"staging drill\"}" | jq -r .enrollment.code)
CRED=$(curl -s -X POST $T/enroll -d "{\"code\":\"$CODE\"}" | jq -r .credential)
admin() { curl -s -H "authorization: Bearer $CRED" "$@"; }
admin -X POST $T/workspaces -d "{\"name\":\"$WS\"}" | jq -c
admin -X POST $W/resources -d '{"key":"db:good","rank":10}' | jq -c
AGENT=$(admin -X POST $W/agents -d '{"name":"drill-agent"}' | jq -r .token)
LEAKED=$(admin -X POST $W/tokens -d '{"role":"admin","label":"to-revoke"}' | jq -r .token)
agent() { curl -s -H "authorization: Bearer $AGENT" "$@"; }
claim() { agent -X POST $W/claim -d "{\"key\":\"$1\",\"nonce\":\"$RANDOM-$RANDOM\",\"ttlMs\":3600000}" | jq -r .lease.fencingToken; }
echo "token held before: $(claim db:good)"
admin $W/settings | jq -c '{pathCase, mergeGate}'
date -u +"healthy at %FT%TZ"
```

**2. Wait 20 minutes.** T-10 must be after the workspace was 5 minutes old and before the damage.

**3. Corrupt it (T).** Change what the restore must bring back, and hand out tokens the restore must not reuse.

```bash
date -u +"corrupted at %FT%TZ"
admin -X POST $W/settings -d '{"pathCase":"insensitive"}' | jq -c
for i in 1 2 3 4 5; do admin -X POST $W/resources -d "{\"key\":\"junk:$i\",\"rank\":$i}" > /dev/null; done
ID=$(admin $W/tokens | jq -r '.[] | select(.label=="to-revoke") | .id')
admin -X POST $W/revoke -d "{\"tokenId\":\"$ID\"}" > /dev/null
AGENT2=$(admin -X POST $W/agents -d '{"name":"second-agent"}' | jq -r .token)
HIGH=$(curl -s -X POST $W/claim -H "authorization: Bearer $AGENT2" -d '{"key":"path:drill.txt","nonce":"drill"}' | jq -r .lease.fencingToken)
echo "highest token handed out: $HIGH"
SEQ=$(admin "$W/ledger?since=0" | jq '[.[].seq] | max'); echo "highest ledger number: $SEQ"
```

**4. Restore to T-10.** Leave the agents connected: the drill must show that is safe.

```bash
time curl -s -X POST $W/restore -H "authorization: Bearer $OPERATOR" -d '{"minutesAgo":10,"reason":"staging drill"}' | tee restore.json | jq
```

**5. Check.** Every line must match.

```bash
admin $W/state | jq -c '[.resources[].key], (.leases | length)'     # ["db:good"] and 0
admin $W/settings | jq -r .pathCase                                  # as printed in step 1
jq -e ".fencingTokensAbove >= $HIGH" restore.json                    # true
NEW=$(claim db:good); echo "$NEW > $HIGH"; test "$NEW" -gt "$HIGH" && echo PASS   # PASS
admin $W/verify | jq -c '{ok, violations}'                           # {"ok":true,"violations":[]}
R=$(admin "$W/ledger?since=$SEQ" | jq '[.[] | select(.event=="workspace_restored") | .seq] | max'); echo "$R > $SEQ"   # see "Ledger numbers"
curl -s -o /dev/null -w '%{http_code}\n' $W/state -H "authorization: Bearer $LEAKED"   # 401: still revoked
curl -s -o /dev/null -w '%{http_code}\n' $W/state -H "authorization: Bearer $AGENT2"   # 401: created after T-10
admin $T/events | jq -c '.[] | select(.event=="workspace_restored") | {actor, detail}' # operator, with the reason
```

**Ledger numbers.** The `workspace_restored` row must have a number above `$SEQ`. How far above tells whether the platform lets the service read SQLite's own count, which local tests cannot show:

| `$R` minus `$SEQ` | Meaning |
| --- | --- |
| 1, or a few more if the service wrote rows in between | The count was read. Expected. |
| 10,000 or more | It could not be read, or was too low. The restore used the other sources and skipped numbers: safe, but report it on issue #173. If it could not be read, the logs have a line starting `workspace: SQLite's count of the ledger could not be read`. |
| 0 or less, or no row | **Failed.** Numbers can come twice. Do not use the restore in production. |

**6. Undo it, and check the tokens again.**

```bash
curl -s -X POST $W/restore -H "authorization: Bearer $OPERATOR" -d '{"undo":true,"reason":"staging drill: undo"}' | jq -c
admin $W/state | jq '.resources | length'                            # 6
LAST=$(claim db:good); test "$LAST" -gt "$NEW" && echo PASS          # PASS
```

**7. Once, after the update that brought approvals (issue #173): an empty ledger.** Step 5 cannot show this case, because there the highest number is still in a row. Here retention has removed every row, so only the other sources know it. It takes about 4 hours, nearly all of it waiting.

```bash
START=$(date +%s)                                                    # the restore goes back to here
sleep 180                                                            # the platform finds only an approximate point
for i in 1 2 3 4 5 6 7 8 9; do admin -X POST $W/resources -d "{\"key\":\"later:$i\",\"rank\":$i}" > /dev/null; done
admin -X POST $W/settings -d '{"retention":{"ledgerMaxAgeMs":3600000}}' | jq -c .retention
# The row of an agent that is silent is kept, so the agents have to go.
for id in $(admin $W/tokens | jq -r '[.[].agentId // empty] | unique | .[]'); do admin -X POST $W/revoke -d "{\"agentId\":\"$id\"}" > /dev/null; done
SEQ=$(admin "$W/ledger?since=0" | jq '[.[].seq] | max'); echo "highest ledger number: $SEQ"
```

Send nothing to the workspace for 3.5 hours. Then:

```bash
admin "$W/ledger?since=0" | jq length                                # 0. If not, wait another hour
AGO=$(( ($(date +%s) - START) / 60 ))
curl -s -X POST $W/restore -H "authorization: Bearer $OPERATOR" -d "{\"minutesAgo\":$AGO,\"reason\":\"staging drill: empty ledger\"}" | jq -c
R=$(admin "$W/ledger?since=0" | jq '[.[] | select(.event=="workspace_restored") | .seq] | max'); echo "$R > $SEQ"
admin $W/verify | jq -c '{ok, violations}'                           # {"ok":true,"violations":[]}
```

`$R` must be above `$SEQ`, and the table in step 5 applies. Retention's own rows used the next few numbers, so up to 20 above is as expected here.

**8. Record the result** below and on issue #78, then clean up: `curl -s -X DELETE $T -H "authorization: Bearer $OPERATOR" -d '{"reason":"staging drill done"}' | jq -c`.

If a check fails, keep the tenant, save `restore.json` and the logs, and do not use the restore in production.

| Date (UTC) | Version | Restored to | `durationMs` | `time` | Checks passed | By |
| --- | --- | --- | --- | --- | --- | --- |
| _not run yet: needs staging (#88)_ | | | | | | |
