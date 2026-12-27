# Revoke an agent or a token

The workspace's administrator does this: an admin token, or the tenant's credential. The operator can do it only in the `default` tenant's workspaces. If a tenant's administrator cannot be reached and it is urgent, [suspend the tenant](tenant-suspension.md).

```bash
W=$BASE/v1/tenants/$TENANT/workspaces/$WS     # default tenant: $BASE/v1/workspaces/$WS
read -rs ADMIN; admin() { curl -s -H "authorization: Bearer $ADMIN" "$@"; }
```

## Which one

| Situation | Revoke |
| --- | --- |
| A token leaked, and the agent goes on | The **token**, after issuing a new one |
| The agent is retired, misbehaves, or its machine is lost | The **agent** |

**An agent's revocation is for good.** All its tokens and leases go, and it can never claim again. To bring it back, register a new agent.

## Revoke a token

```bash
admin $W/tokens | jq -c '.[] | {id, role, agentId, label, revokedAt, expiresAt}'
admin -X POST $W/tokens -d '{"role":"agent","agentId":"<agent id>"}' | jq -r .token      # the replacement, shown once
admin -X POST $W/revoke -d '{"tokenId":"<old token id>"}' | jq
```

Issue the new token **first**. When an agent's last token is revoked, its leases are released at once, and it may be in the middle of an edit.

## Revoke an agent

### From the dashboard

Open `/dashboard/<workspace>` with an administrator's token and use **Revoke** in the Agents list. It needs an admin token or the operator's: with an agent's token there is no button, and the service refuses the request. A tenant's credential cannot open the dashboard; use the command below.

1. The dialog shows the agent's name and full id, and the leases and waits that end with it. If the agent holds a lease or was heard from recently, type its name. If another agent has the same name, type the first 8 characters of the id instead.
2. **Stop its process first if you can.** Revoking frees its files at once, but the process can still write to anything that does not check with ALM.
3. If it has an open pull request, merge it or hand it over first. Afterwards the merge check fails, because the agent's `ALM-Fence` lines stop passing. The dashboard cannot see pull requests.
4. If it holds the active escalation, revoking it lets every other agent start again at once. Make sure that its operation is over.
5. Read the result. If the agent changed after you opened the dialog, nothing is sent and you are asked again. If the answer was lost, the dialog says whether the agent is still there. Trying again is safe.

To clear old agents, select those that are **dark** and neither hold a lease nor wait for one, then **Revoke selected**. The dialog lists each by name and id, and asks you to type how many will be revoked. Each one is checked again just before its turn, and an agent that came back is left alone.

Close the tab when you are done: it keeps the token until then, and anyone at that tab can revoke agents.

### From the command line

```bash
admin -X POST $W/revoke -d '{"agentId":"<agent id>"}' | jq '{agent: .agent.name, released: [.released[].key]}'
```

`released` lists the keys that just became free. **Look at them before anyone claims them:** the agent may still be running, and nothing but the lease stopped it from writing. Stop its process, and check its branch for half-finished work.

## Check

```bash
admin $W/state | jq -c '.leases[] | select(.agentId=="<agent id>")'                       # nothing
admin $W/ledger | jq -c '.[] | select(.event=="agent_revoked" or .event=="token_revoked")' # who revoked it, and when
```

- The revoked token answers `401` from now on.
- The agent's pull requests lose their exemption for its own leases. Its gate results stop counting.
- A leaked **admin** token could have issued others. Check the ledger's `token_issued` rows for its id under `actor`, and revoke those too.
- Revocations survive a [restore](restore.md).
