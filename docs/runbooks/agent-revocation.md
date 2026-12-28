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

Open `/dashboard/<workspace>` with an administrator's token. It needs an admin token or the operator's: with an agent's token there is nothing to tick, and the service refuses the request. A tenant's credential cannot open the dashboard; use the command below.

1. Tick the agents in the list and press **Revoke**. Nothing is ticked for you. The page says *inactive* for the state that the API calls `dark`. From top to bottom the list has the agents that are active, quiet, inactive, unseen (registered, but no request yet) and signed off.
2. The dialog lists each agent with its short id, its state, and what it holds or waits for. Those that are active or hold something come first.
   Agents that signed off are at the end of the list, and **Select all** ticks them too. They have finished and hold nothing, so the dialog puts them last and does not warn about them.
3. **Stop the process of an active agent first if you can.** Revoking frees its files at once, but the process can still write to anything that does not check with ALM.
4. If an agent has an open pull request, merge it or hand it over first. Afterwards the merge check fails, because the agent's `ALM-Fence` lines stop passing. The dashboard cannot see pull requests.
5. If one holds the active escalation, revoking it lets every other agent start again at once. Make sure that its operation is over.
6. Read the result for each agent. If one changed after you opened the dialog, nothing is sent and you are asked again. One that changes just before its turn is left alone. If an answer was lost, the result says whether the agent is still there.

Agents that were not revoked stay ticked. Trying again is safe. Cancel, or Escape, keeps every tick.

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
