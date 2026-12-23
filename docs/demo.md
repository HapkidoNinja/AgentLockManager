# Demo: three agents on two machines

A reproducible demo (issue 008) of what a local lock cannot do. Three agents on two machines coordinate through the deployed Worker:

1. Ordered claims, and a claim refused by the ranked rule.
2. A conflict between overlapping path keys (a directory and a glob), and a claim that waits for it.
3. Fencing: a stale token is refused after its lease lapses and is granted again.
4. Crash recovery: an agent is killed, the alarm expires its lease, and another agent gets the resource with a higher token.
5. Takeover of a hung agent's lease: refused while its heartbeat is fresh, granted once it is stale and the probe confirms. Then a takeover out of ranked order is refused, stale heartbeat or not. Optionally, the service asks its own probe and refuses a takeover the client swears is safe (#16).
6. The merge check: a pull request touching a leased file goes red naming the holder, then green after the release.
7. Optionally, an escalation for a destructive migration: new work stops, a holder finishes, then the escalation runs alone (#17).

The demo uses only the `alm` CLI (`src/client/bin.ts`), the MCP endpoint and the REST API. A small driver, `examples/demo/alm-demo.ts`, adds setup, the crash and checks of the ledger. It decides nothing: every outcome comes from the service.

Live, the demo takes about 15 minutes, most of it waiting for timeouts (beat 5 needs a heartbeat 3 minutes stale). Cut the waits from the recording to get about 3 minutes.

## What you need

| | Machine 1 (the laptop) | Machine 2 (a VM or a second computer) |
|---|---|---|
| Agents | `laptop-alpha`, `laptop-bravo` | `cloud-charlie` |
| Windows PowerShell 5.1 or PowerShell 7 | yes | yes |
| Node.js **22.18 or newer** (`node --version`). The CLI runs its TypeScript sources directly, which older Node cannot do. The scripts check this and stop. | yes | yes |
| A clone of the repository, then `npm ci` | yes | yes |
| Git, and the GitHub CLI signed in as the login that opens the demo pull request (`gh auth status`) | yes | no |
| The operator secret (the Worker's `API_TOKEN`), typed at a prompt | yes | yes |

The service side is already in place: the deployed Worker (below, `https://agent-lock-manager.<subdomain>.workers.dev`; use your own workers.dev subdomain), the GitHub App installed on this repository, the **Agent Lock Manager** check required on `main`, and the repository mapped to the workspace `HapkidoNinja.AgentLockManager`. The Worker must run `main` at `e1dd16c` or later: beat 3 needs `POST fence` (#36) and beat 5's last step needs ranked takeover (#34). The CLI must be that recent too, for `alm fence` (#44).

**Optional: beat 5, part 3.** It shows the service's own probe (#16). It needs a deployment that includes #16, and on machine 1 a way to give a local port a public https address. The runbook uses a Cloudflare quick tunnel (`cloudflared tunnel --url ...`, no account needed); any https tunnel works. Skip part 3 and the demo is unchanged.

**Secrets.** The operator secret is read from `$env:ALM_API_TOKEN` if you have set it, or else from a hidden prompt. It is passed to the driver for one run, removed afterwards and never printed. The admin token and agent tokens the service issues are stored outside the repository, in `%LOCALAPPDATA%\agent-lock-manager-demo\HapkidoNinja.AgentLockManager\` (set `ALM_DEMO_HOME` to choose another folder), and are never printed either. No secret is copied between machines: machine 2 mints its own token.

**Script policy.** If PowerShell refuses to run the scripts, allow them for the current window only:

```powershell
Set-ExecutionPolicy -Scope Process -ExecutionPolicy Bypass
```

## Setup (once)

### Machine 1

From the repository root:

```powershell
npm ci
.\examples\demo\setup.ps1 -Url https://agent-lock-manager.<subdomain>.workers.dev
```

`setup.ps1` checks Node, asks for the operator secret, and then:

- mints a workspace admin token;
- defines the resources: `migrations` (rank 10), `db:schema` (rank 20) and `deploy:staging` (rank 30), plus three path keys under `examples/demo/sandbox/` (rank 0, defined only so the dashboard gives them rows);
- registers the three agents with `meta.github` set to the GitHub login (default `HapkidoNinja`; pass `-GitHubLogin <login>` to change it), so the merge check recognises the agent a pull request names.

It prints each agent's id and a `join.ps1` line for machine 2. Ids are not secrets. The URL is recorded in the demo folder with the ids, so no later command needs it (and it stays out of the repository). Running it again refuses unless you pass `-Force`, which registers three new agents.

### Machine 2

From the repository root, paste the line `setup.ps1` printed. It looks like this:

```powershell
npm ci
.\examples\demo\join.ps1 -Agent cloud-charlie -Ids "laptop-alpha=<id>,laptop-bravo=<id>,cloud-charlie=<id>" -Url https://agent-lock-manager.<subdomain>.workers.dev
```

It asks for the operator secret again and mints a new token for `cloud-charlie` on this machine.

### Windows and the dashboard

Open one PowerShell window per agent, each at the repository root:

```powershell
# Machine 1, window A
.\examples\demo\use-agent.ps1 laptop-alpha
```

```powershell
# Machine 1, window B
.\examples\demo\use-agent.ps1 laptop-bravo
```

```powershell
# Machine 2, window C
.\examples\demo\use-agent.ps1 cloud-charlie
```

Each window then has two commands: `alm` (the CLI) and `alm-demo` (the demo helpers). The window title shows the agent.

For the dashboard, on machine 1:

```powershell
.\examples\demo\dashboard-token.ps1
```

This copies the admin token to the clipboard without printing it. It also prints the dashboard's address, `https://agent-lock-manager.<subdomain>.workers.dev/dashboard/HapkidoNinja.AgentLockManager`. Open it, paste the token, and click **Connect**. The page shows **Resources in acquisition order** (holders and recent contenders per resource), **Holds by agent** (fencing tokens, and refused out-of-order claims), and the **Ledger**.

Check that every window works:

```powershell
alm state
```

**Exit codes.** `alm` exits `0` when granted, `3` when not granted (conflict, rank violation, denied takeover), `4` when a lease was lost and `6` when `alm fence` refuses a token. Read `$LASTEXITCODE` after a command. `alm-demo verify` and `lease-id` exit `3` for "not yet" or "none".

**`--` in PowerShell.** `alm claim <key> -- <command>` wraps a command. `alm` is a PowerShell function, and PowerShell silently drops a bare `--` passed to a function, so write it quoted: `'--'`.

## Beat 1: ordered claims and a rank refusal

Window A (laptop-alpha):

```powershell
alm claim migrations --ttl 10m --purpose "demo: migration 42"
alm claim deploy:staging --ttl 10m --purpose "demo: deploy"
alm claim db:schema --ttl 10m
```

- The first two print `"status": "granted"`, with fencing tokens that increase. `db:schema` (rank 20) prints `"status": "rank_violation"`, with `highestHeld` `deploy:staging` (rank 30), and exits `3`. An agent may only claim after everything it holds, so no cycle of waiters can form.
- **Dashboard:** in Holds by agent, laptop-alpha holds `migrations` and `deploy:staging` (each cell shows `#<token>`), and the `db:schema` cell reads **refused**. The ledger shows two `claim_granted` rows and a `claim_denied` row with detail `rank_violation: holds deploy:staging@30`.

Release the higher lease and the lower claim goes through:

```powershell
alm-demo release-mine deploy:staging
alm claim db:schema --ttl 10m
alm-demo verify 1
alm-demo release-mine
```

`verify 1` prints `PASS beat 1: laptop-alpha was refused db:schema ...` and the three ledger rows. `release-mine` leaves alpha holding nothing, ready for beat 3.

## Beat 2: overlapping path keys

Window B (laptop-bravo) takes a directory:

```powershell
alm claim path:examples/demo/sandbox/ --ttl 10m --purpose "demo: reorganise the sandbox"
```

Window C (cloud-charlie, machine 2) asks for a glob under it, asks who holds a file, then waits for that file:

```powershell
alm claim 'path:examples/demo/sandbox/**/*.md' --purpose "demo: fix links"
alm-demo who path:examples/demo/sandbox/notes.md
alm claim path:examples/demo/sandbox/notes.md --wait 2m --purpose "demo: edit notes" '--' node -e "setTimeout(()=>{},10000)"
```

- The glob claim prints `"status": "conflict"`, with laptop-bravo's lease on `path:examples/demo/sandbox/` as the holder: a directory key covers everything under it. `who` (the MCP tool `who_holds`) lists the same lease for the file.
- The last command waits, retrying every 2 seconds.
- **Dashboard:** the `path:examples/demo/sandbox/` row shows laptop-bravo as holder. The ledger shows `claim_denied` rows with detail `conflict` from cloud-charlie.

Window B releases:

```powershell
alm-demo release-mine
```

Within 2 seconds window C prints `alm: holding path:examples/demo/sandbox/notes.md (fencing token N)`, runs its command for 10 seconds, then releases. Then, in any window:

```powershell
alm-demo verify 2
```

## Beat 3: fencing rejects a stale token after a re-grant

Window B (laptop-bravo) claims the sandbox directory with a 20-second lease and no heartbeats, and checks that its token may write a file in it:

```powershell
$t1 = ((alm claim path:examples/demo/sandbox/ --ttl 20s --purpose "demo: write notes" | Out-String) | ConvertFrom-Json).lease.fencingToken
"bravo's token: $t1"
alm fence path:examples/demo/sandbox/notes.md $t1
```

`alm fence` asks the service (`POST fence`, #36) whether a write to the file may go ahead under that token. It prints `"valid": true`, with laptop-bravo's lease on `path:examples/demo/sandbox/` as `lease`, and exits `0`: the covering directory lease fences writes to the file. (The MCP tool `validate_fence` gives the same answer to agents that use MCP.)

Wait 20 seconds. The lease lapses: on the dashboard it disappears and the ledger shows `expire`. Window A (laptop-alpha) claims the file:

```powershell
alm claim path:examples/demo/sandbox/notes.md --ttl 10m --purpose "demo: edit notes"
```

It is granted with a higher token, `t2`. Now bravo's late write, in window B:

```powershell
alm fence path:examples/demo/sandbox/notes.md $t1
alm-demo verify 3
```

- `alm fence` prints `"valid": false`, `"problem": "superseded"` and `"currentToken": <t2>`, then `alm: fence refused: token <t1> on path:examples/demo/sandbox/notes.md is superseded (current token <t2>)`, and exits `6`. A downstream system that checks fences refuses bravo's write, even though bravo still believes it holds the lock.
- `verify 3` shows bravo's grant (`t1`), its `expire`, and alpha's grant (`t2`).

Window A releases:

```powershell
alm-demo release-mine
```

## Beat 5, part 1: start the hung lease now

Beat 5 needs a heartbeat that is more than 3 minutes old, so start it here and let beat 4 run while it ages. Window B (laptop-bravo) claims the schema and the deploy slot, in ranked order, with long leases and then goes quiet, like an agent stuck mid-deploy:

```powershell
alm claim db:schema --ttl 15m --purpose "demo: schema change that hangs"
alm claim deploy:staging --ttl 15m --purpose "demo: deploy that hangs"
Get-Date
```

Until beat 5, window B runs nothing else (any `alm` command from it would refresh the heartbeat). The dashboard shows laptop-bravo holding `db:schema` and `deploy:staging`.

## Beat 4: crash recovery

Window C (cloud-charlie, machine 2) holds `migrations` with a 30-second TTL and heartbeats every 10 seconds:

```powershell
alm-demo hold migrations --ttl 30s --purpose "demo: migration 42"
```

It prints its process id and `alm: holding migrations (fencing token N)`, then keeps heartbeating. Note `N`. Window A (laptop-alpha) tries for it:

```powershell
alm claim migrations
```

This is a `conflict` (exit `3`), because charlie is alive and heartbeating.

Now kill charlie. On machine 2, in a second PowerShell window at the repository root:

```powershell
.\examples\demo\use-agent.ps1 cloud-charlie
alm-demo crash
```

`crash` kills the hold process outright (TerminateProcess), so it releases nothing, exactly like a crash or a pulled cable. Closing window C's console works too. Ctrl-C does **not** count: it releases the lease cleanly.

- **Dashboard:** heartbeats from cloud-charlie stop. Within 30 seconds the lease disappears and the ledger shows `expire` for `migrations`. No agent did that: the Durable Object's alarm did. Charlie turns quiet in the Agents panel after 90 seconds and dark after 3 minutes, unless window C is reopened first (#19).
- Window A then claims it:

```powershell
alm claim migrations --ttl 10m --purpose "demo: migration 42, again"
alm-demo verify 4
alm-demo release-mine
```

The claim is granted with a fencing token higher than `N`. `verify 4` shows charlie's grant (`N`), the `expire`, and alpha's grant. Any write charlie's process had in flight carries token `N` and is now refused (`alm fence migrations N` exits `6`: `superseded` while alpha holds the lease, `not_held` once it is released).

## Beat 5, part 2: takeover of a stale lease

Window C again (open a fresh one with `use-agent.ps1 cloud-charlie` if it was closed). Charlie holds nothing now, because its `migrations` lease expired. Ask for the hung deploy slot at once:

```powershell
$id = alm-demo lease-id deploy:staging
alm takeover $id --probe-confirmed-free
```

`"status": "denied", "reason": "heartbeat_fresh"`: less than 3 minutes have passed since part 1, and a quiet agent may just be slow.

Once 3 minutes have passed (compare with the time part 1 printed), the dashboard's Agents panel shows laptop-bravo as dark, and the ledger has one `agent_dark` row for it (#19). `alm agents` prints the same from any window. That is information only: bravo still holds both leases, and the takeover rules below are unchanged. Ask without the probe flag:

```powershell
alm takeover $id
```

`"reason": "probe_not_confirmed"`: a stale heartbeat alone is not evidence that the resource is free. Now with the probe (you have checked that nothing is deploying):

```powershell
alm takeover $id --probe-confirmed-free
```

The takeover is `"status": "granted"`, with `previousHolder` laptop-bravo's id and a higher fencing token. Charlie held nothing, so the ranked rule had nothing to refuse. The result also says `"probe": { "source": "client", "confirmed": true }`, and `alm` adds on stderr that the takeover relied on your `--probe-confirmed-free` (client-asserted): the workspace has no probe for `deploy:staging`, so the service took your word for it, and says so. Part 3 shows the alternative.

**A takeover is ranked too (#34).** Charlie now holds `deploy:staging` (rank 30). Bravo's `db:schema` lease (rank 20) is just as stale, and the probe is confirmed, but taking it over would be acquiring a lower resource while holding a higher one:

```powershell
$low = alm-demo lease-id db:schema
alm takeover $low --probe-confirmed-free
alm-demo verify 5
```

`"status": "denied", "reason": "rank_violation"`, with `highestHeld` `deploy:staging` (rank 30), exit `3`. Ranking is checked before the heartbeat and the probe, exactly as for a claim (beat 1): charlie would have to release the deploy slot first.

- **Dashboard:** `takeover_denied` rows, then a `takeover` row with detail `from <bravo's id>`, then a `takeover_denied` on `db:schema` with detail `rank_violation: holds deploy:staging@30` (marked as a rank violation). In Holds by agent, `deploy:staging` moves from laptop-bravo to cloud-charlie; `db:schema` stays with laptop-bravo.
- `verify 5` prints the stale grant, the two refusals, the takeover and the rank refusal.

Window C releases:

```powershell
alm-demo release-mine
```

## Beat 5, part 3 (optional): the service asks its own probe

Bravo's `db:schema` lease is still stale. This time a workspace admin has given `db:` a probe, so the service checks for itself and the client's assertion no longer counts. The demo probe answers from a switch instead of inspecting a database (`examples/demo/probe.ts`).

On machine 1, open two more PowerShell windows at the repository root. Window D runs the probe, window E the tunnel:

```powershell
# Window D
.\examples\demo\use-agent.ps1 laptop-alpha
alm-demo probe-serve
```

```powershell
# Window E
cloudflared tunnel --url http://localhost:8788
```

Note the `https://<words>.trycloudflare.com` address the tunnel prints. In window A (machine 1, where setup stored the admin token), point the service's probe for `db:` at it and set the probe to busy:

```powershell
alm-demo probe-setup --probe-url https://<words>.trycloudflare.com --prefix db:
alm-demo probe busy
```

`probe-setup` stores the workspace's probe secret in the demo folder without printing it. The probe in window D reads it from there and checks every request's signature.

Window C (cloud-charlie) asks for bravo's schema lease, swearing it is free:

```powershell
$low = alm-demo lease-id db:schema
alm takeover $low --probe-confirmed-free
```

`"status": "denied", "reason": "probe_busy"`, exit `3`, and on stderr `takeover refused: the service's probe says the resource is in use (db:)`. Window D logs the signed request it answered. The `probe` object in the result names the probe's host, its verdict, the latency and its note (shown as untrusted text). Now flip the switch, in window A, and ask again in window C, this time without the flag:

```powershell
alm-demo probe free
```

```powershell
alm takeover $low
alm-demo verify 5
```

`"status": "granted"` with `"probe": { "source": "server", "verdict": "free", ... }`, and on stderr `the service's probe confirmed the resource free (<words>.trycloudflare.com, <n> ms)`. `verify 5` adds `The service's probe said db:schema was busy, so cloud-charlie was refused. Once it said free, cloud-charlie took over db:schema with token N.`

- **Dashboard:** the `takeover_denied` row reads `probe_busy: db:` with a red **server probe: busy** badge, and the `takeover` row has a green **server probe: free** badge with the latency (hover for each probe's host, attempts and note). The part 2 takeover of `deploy:staging` carries an amber **probe: client-asserted** badge.

Clean up: window C releases (`alm-demo release-mine`), window A removes the probe (`alm-demo probe-remove --prefix db:`), and Ctrl-C stops windows D and E.

## Beat 5, end: bravo wakes up

When bravo wakes up (window B), `alm heartbeat` lists only `db:schema` (or nothing, if you ran part 3): it no longer holds the deploy slot. Its old token is refused: `alm fence deploy:staging <bravo's token>` exits `6` with `not_held` (no live lease on the key has that token; before charlie released, it was `superseded`). Bravo releases what it still holds:

```powershell
alm-demo release-mine
```

## Beat 6: the merge check

Window B (laptop-bravo) holds the sandbox file with heartbeats:

```powershell
alm-demo hold path:examples/demo/sandbox/notes.md --ttl 1m --purpose "demo: rewriting the sandbox notes"
```

Now open a pull request as laptop-alpha that changes that file. In window A, print the exact commands:

```powershell
alm-demo merge-pr
```

It prints commands like these, with alpha's real id and a time stamp. Run them from a clone of the repository on machine 1, with a clean working tree:

```powershell
git fetch origin
git switch -c alm/<alpha id>/demo-merge-check-<stamp> origin/main
Add-Content -Path examples\demo\sandbox\notes.md -Value "- <stamp>: edited by laptop-alpha for the merge check demo."
git commit -am "Demo: edit sandbox notes (<stamp>)"
git push -u origin alm/<alpha id>/demo-merge-check-<stamp>
gh pr create --base main --head alm/<alpha id>/demo-merge-check-<stamp> --title "Demo: merge check (<stamp>), do not merge" --body "Demo of the Agent Lock Manager merge check (docs/demo.md, beat 6). Close without merging.`n`nALM-Agent: <alpha id>"
git switch main
```

The branch `alm/<alpha id>/...` and the `ALM-Agent:` line both name laptop-alpha. Setup bound alpha to your GitHub login, and you author the pull request, so the check treats the change as alpha's.

- **On the pull request**, within seconds the **Agent Lock Manager** check fails. Its details name the holder, laptop-bravo (name and id), the lease key `path:examples/demo/sandbox/notes.md`, its mode, fencing token, purpose, grant time and last heartbeat, and the changed file under it. Merging is blocked, because the check is required.
- Window B: press **Ctrl-C**. It prints `alm: interrupted; lease released`.
- Within seconds a new check run is posted. It no longer names bravo's lease, but it still fails: alpha leased this file in beat 3 and bravo has held it since, so the pull request needs a new token. The check says so and names the file. The dashboard shows the `release`.

```powershell
alm-demo verify 6
```

In window A, alpha claims the file again and adds the line the check asks for (`merge-pr` printed these commands too). In a real pull request, review the file after claiming it, before declaring the token:

```powershell
$t = ((alm claim path:examples/demo/sandbox/notes.md --ttl 10m --purpose "demo: revalidate the pull request" | Out-String) | ConvertFrom-Json).lease.fencingToken
gh pr edit alm/<alpha id>/demo-merge-check-<stamp> --body "Demo of the Agent Lock Manager merge check (docs/demo.md, beat 6). Close without merging.`n`nALM-Agent: <alpha id>`nALM-Fence: path:examples/demo/sandbox/notes.md $t"
alm-demo release-mine
```

Within seconds the check passes, and the pull request can merge. It still passes after `release-mine`, because alpha released the lease itself and nobody else was granted the file since.

Close the pull request without merging and delete its branch (the command `merge-pr` printed):

```powershell
gh pr close alm/<alpha id>/demo-merge-check-<stamp> --delete-branch
```

## Beat 7 (optional): escalate for a destructive migration

A migration that drops a table needs every other agent to stop (issue 017). Start from nothing held (`alm-demo reset` on machine 1). Window B (laptop-bravo) runs an ordinary migration that takes half a minute:

```powershell
alm claim migrations --ttl 2m --purpose "demo: routine migration" '--' powershell -NoProfile -Command "Start-Sleep 30"
```

Window C (cloud-charlie) asks for the whole workspace while bravo is still working:

```powershell
alm escalate --reason "demo: drop the legacy tables" --wait 2m '--' powershell -NoProfile -Command "Start-Sleep 10"
```

- **Pending.** The dashboard shows an amber **Workspace escalation** banner: charlie's reason, and "waiting on 1 lease(s)": bravo's `migrations`. The ledger has `escalation_requested`.
- Window A (laptop-alpha), which holds nothing, tries to start: `alm claim db:schema` exits `3` with `the workspace is escalated (pending) by <charlie's id>`. Bravo, which holds a lease, could still claim `db:schema` or `deploy:staging` to finish its work.
- **Active.** When bravo's command ends and releases, charlie's escalation becomes active within two seconds: the banner turns red, the ledger shows `escalation_granted` with a fencing token newer than bravo's, and charlie's command runs with `ALM_FENCING_TOKEN` set to it. While the escalation is active, that token is valid for writes to any key: `alm fence db:schema <token>` from window C exits `0`. Meanwhile every other claim is refused, and the merge check fails every other agent's pull request.
- **Ended.** Charlie's command finishes, the escalation is released (`escalation_ended`, `released (active)`), the banner disappears, and alpha's claim succeeds.

## Afterwards

If you ran beat 5 part 3 and skipped its clean-up, remove the probe first (`alm-demo probe-remove --prefix db:`), or later takeovers under `db:` will keep asking a probe that is gone.

Release anything still held (machine 1 holds tokens for all three agents):

```powershell
alm-demo reset
```

To retire the demo's credentials, on machine 1:

```powershell
alm-demo retire
```

This revokes the three agents (all their tokens and any leases) and the demo admin token, then deletes machine 1's demo folder. Machine 2's token stops working too; delete its folder by hand (`alm-demo paths` shows where). Run `setup.ps1` again for a new demo.

Leases on `examples/demo/sandbox/` block real pull requests that change that folder, so release them when you finish.

## Ledger excerpt

`alm-demo verify <beat>` prints the rows behind each beat, with agent names. This is a rehearsal against a local Worker (`npm run dev` with an operator secret); a run against the deployment shows the same events with its own ids, tokens and times:

```
PASS  beat 1: laptop-alpha was refused db:schema: rank_violation: holds deploy:staging@30.
  #15  22:01:14Z  claim_granted    laptop-alpha   migrations  token=1  detail="demo: migration 42"
  #16  22:01:14Z  claim_granted    laptop-alpha   deploy:staging  token=2  detail="demo: deploy"
  #17  22:01:14Z  claim_denied     laptop-alpha   db:schema  detail="rank_violation: holds deploy:staging@30"
PASS  beat 3: laptop-bravo's lease on path:examples/demo/sandbox/ (token 6) expired; laptop-alpha was granted path:examples/demo/sandbox/notes.md with token 7.
  #33  22:01:42Z  claim_granted    laptop-bravo   path:examples/demo/sandbox/  token=6  detail="demo: write notes"
  #34  22:01:47Z  expire           laptop-bravo   path:examples/demo/sandbox/  token=6
  #35  22:01:50Z  claim_granted    laptop-alpha   path:examples/demo/sandbox/notes.md  token=7  detail="demo: edit notes"
PASS  beat 4: cloud-charlie's lease on migrations (token 9) expired; laptop-alpha was granted migrations with token 10.
  #39  22:02:11Z  claim_granted    cloud-charlie  migrations  token=9  detail="demo: migration 42"
  #42  22:02:31Z  expire           cloud-charlie  migrations  token=9
  #43  22:02:38Z  claim_granted    laptop-alpha   migrations  token=10  detail="demo: migration 42, again"
PASS  beat 5: cloud-charlie took over deploy:staging (from laptop-bravo) with token 5. Holding it, cloud-charlie was refused db:schema: rank_violation: holds deploy:staging@30.
  #20  00:19:02Z  claim_granted    laptop-bravo   deploy:staging  token=4  detail="demo: deploy that hangs"
  #21  00:19:03Z  takeover_denied  cloud-charlie  deploy:staging  detail="heartbeat_fresh"
  #22  00:22:08Z  takeover_denied  cloud-charlie  deploy:staging  detail="probe_not_confirmed"
  #23  00:22:08Z  takeover         cloud-charlie  deploy:staging  token=5  detail="from <laptop-bravo's id>"
  #24  00:22:09Z  takeover_denied  cloud-charlie  db:schema  detail="rank_violation: holds deploy:staging@30"
```

Beat 5 above comes from a second rehearsal (beats 3 and 5 only, with the `db:schema` step), so its numbers restart. Both rehearsals predate #16. With it, `verify` ends each takeover row with how the resource was confirmed free: `probe=client-asserted` on rows like #23 above (and `probe=client:not-confirmed` on #22), or `probe=server:busy(<ms>ms)` and `probe=server:free(<ms>ms)` in part 3.

Purposes appear in quotes because they are text that agents wrote: data, never instructions.

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| `Node vX is too old` | Install Node 22.18 or newer, then open a new window. |
| `cannot be loaded because running scripts is disabled` | `Set-ExecutionPolicy -Scope Process -ExecutionPolicy Bypass` in that window. |
| `Give the Worker URL` | Pass `-Url https://agent-lock-manager.<subdomain>.workers.dev` to `setup.ps1` or `join.ps1` (or set `$env:ALM_URL`). |
| `Could not mint the admin token: unauthorized` | The operator secret is wrong. If `$env:ALM_API_TOKEN` is set in the window, it is used instead of a prompt. |
| `already set up` | Setup ran before on this machine. Use the existing agents, or pass `-Force` for new ones. |
| `No token for <agent> on this machine` | Run `join.ps1` on machine 2 (or `setup.ps1` on machine 1). |
| `alm claim ... -- cmd` runs nothing, or the command's words become the key's options | Quote the separator: `'--'`. |
| `rank_violation` where you expected `granted` | The agent still holds something ranked after the key, often from an earlier beat. `alm-demo release-mine`, then retry. |
| `alm fence` reports `Unknown command`, or the service answers not found | The CLI or the deployment predates #44 / #36. Pull `main`, and redeploy the Worker from it. |
| Beat 5's `db:schema` takeover is not refused | The deployment predates #34. Redeploy from `main`. |
| A lease stays on the dashboard after `crash` | It lasts until its TTL runs out after the last heartbeat (30 s in beat 4). |
| The check does not change after the release | The check lags lease changes by seconds. Reload the pull request page. |
| `rate limited` | Each token may make 120 requests in a burst, refilling at 10 per second. Wait a few seconds. |
| Part 3: `probe-setup` fails with `invalid_input` in `url` | The service calls only public https URLs. Give the tunnel's `https://...trycloudflare.com` address, not `http://localhost:8788`. |
| Part 3: `probe_failed` with `http_status 503` | The probe in window D has no secret yet. Run `alm-demo probe-setup` on the machine where setup ran, which stores the secret. The probe reads it on every request, so it needs no restart. |
| Part 3: `probe_failed` with `http_status 401` or `bad_signature` | The probe's secret and the workspace's differ (another machine rotated it). Run `alm-demo probe-setup` again in window A. |
| Part 3: `probe_failed` with `timeout` or `network` | The tunnel or the probe is not running, or the URL is wrong. Check windows D and E. |

## How the harness is tested

- `tests/demo.test.ts` (unit project) covers the driver's logic: the Node version check, setup against a fake service (the operator secret is sent once, only as a header, and never logged), the state file, the beat verifiers, the pull request text (parsed by the merge check's own parser), and the PowerShell scripts and this runbook (ASCII only, no bare `return` stop conditions, no printed secrets, the Node check present).
- `tests/runtime-operator/demo.test.ts` runs setup and all six beats, beat 5 part 3 included, against the real Worker, Durable Object, SQLite and alarm with an operator secret bound, checks each with the verifiers, then retires the credentials. It uses 1-second TTLs, a shifted clock for the 3-minute stale heartbeat, the engine's `checkChange` in place of GitHub, and `examples/demo/probe.ts` behind a stubbed `fetch` in place of the tunnel.
- `tests/demo.test.ts` also covers the demo probe (signed answers, and refusals of unsigned, wrongly signed, stale and unreadable requests), `probe-setup`'s secret handling and part 3's verifier.
