# 10-minute demo script

For showing a prospective design partner what the service does, and what it does not. It uses three shells, the [fenced migration example](../../examples/fenced-migration/README.md) and a workspace [escalation](../design.md#escalation). For the longer demo on two machines, with takeover and the merge check, see [demo.md](../demo.md). For a first call, with nothing to set up, use the [partner demo](../partner-demo.md).

**Status.** The commands were rehearsed by script against a local Worker on 2026-12-21, and the outputs below are from that. The 10 minutes is a plan. Nobody has timed it with a presenter yet.

| Time | Part | The point |
|---|---|---|
| 0:00 | [The problem](#000-the-problem-1-minute) | Agents share more than files |
| 1:00 | [A refused claim](#100-a-refused-claim-2-minutes) | One authority, whichever machine or vendor |
| 3:00 | [The fenced migration](#300-the-fenced-migration-3-minutes) | A paused agent cannot write late |
| 6:00 | [Escalation](#600-escalation-2-minutes) | Everyone else stops for a destructive step |
| 8:00 | [What it does not do](#800-what-it-does-not-do-1-minute) | Say it before they ask |
| 9:00 | [Questions](#900-questions-1-minute) | Theirs, and yours |

## Before the call

You need Node 22.18 or newer, a clone of the repository with `npm ci` done, and a tenant with its administrator credential ([quickstart](../quickstart.md), step 1). Use a demo tenant, never a partner's. Run everything in bash, from the root of the clone (on Windows, Git Bash).

**1. Create the workspace, two resources and three agents.** Do this off screen, because it prints tokens.

```bash
export ALM_URL=https://<the deployment> ALM_TENANT=<demo tenant> ALM_WORKSPACE=pilot-demo
T=$ALM_URL/v1/tenants/$ALM_TENANT; W=$T/workspaces/$ALM_WORKSPACE
read -rs CRED            # paste the tenant credential

curl -X POST $T/workspaces -H "authorization: Bearer $CRED" -d '{"name":"pilot-demo"}'
curl -X POST $W/resources -H "authorization: Bearer $CRED" -d '{"key":"migrations","rank":10}'
curl -X POST $W/resources -H "authorization: Bearer $CRED" -d '{"key":"db:schema","rank":20}'
for name in agent-a agent-b agent-c; do
  curl -X POST $W/agents -H "authorization: Bearer $CRED" -d "{\"name\":\"$name\"}"; echo
done
```

**2. Open three shells, A, B and C.** In each, from the root of the clone:

```bash
export ALM_URL=https://<the deployment> ALM_TENANT=<demo tenant> ALM_WORKSPACE=pilot-demo
export DEMO_DIR=<an empty folder, the same in all three>
read -rs ALM_TOKEN; export ALM_TOKEN     # paste this agent's token
alm() { node src/client/bin.ts "$@"; }
alm doctor                               # no line may say FAIL
```

**3. Open the dashboard** at `$ALM_URL/dashboard/<demo tenant>/pilot-demo` with agent C's token. Clear the shells before you share your screen.

## 0:00 The problem (1 minute)

> "You run several coding agents. Git worktrees keep their files apart, but they still share your database, your staging environment and your deploys. When two of them run a migration at once, that is an incident, not a merge conflict. This service is the one place where every agent asks first, whichever vendor built it and whichever machine it runs on."

## 1:00 A refused claim (2 minutes)

**A** takes a directory:

```bash
alm claim path:src/ --ttl 5m --purpose "demo: refactor"
```

It prints `"status": "granted"` with a `fencingToken`. **B** wants one file inside it:

```bash
alm claim path:src/app.ts
```

`"status": "conflict"`, naming A's lease on `path:src/`. The exit code is 3.

> "B did not need to know that A exists. Every lease expires, so if A crashes, nobody has to clean up a lock file."

Point at the holder and purpose on the dashboard. **A** releases, with the `id` it was given:

```bash
alm release <lease id>
```

## 3:00 The fenced migration (3 minutes)

> "Expiry has a catch. What if A is not dead, only paused? It wakes up, still believes it holds the lock, and writes."

**A** starts a migration and stalls for 45 seconds. Its lease lasts 20, and the long heartbeat interval stops the CLI from renewing it:

```bash
alm claim migrations --ttl 20s --heartbeat 1h -- \
  node examples/fenced-migration/migrate.ts --db "$DEMO_DIR/demo.db" --stall 45000
```

**B**, straight away, waits its turn:

```bash
alm claim migrations --ttl 20s --wait 60s -- \
  node examples/fenced-migration/migrate.ts --db "$DEMO_DIR/demo.db"
```

While you wait, explain:

> "Each grant carries a number that only goes up. A has one, and B will get a higher one. The database remembers the highest it has seen, and checks it inside the same transaction as the write."

After about 20 seconds B is granted and migrates:

```
alm: holding migrations (fencing token 3)
token 3: applied 001-create-users, 002-add-email
```

Then A wakes up:

```
token 2: REFUSED BY THE DATABASE. write refused by the database: token 2 for 'migrations' is not newer than 3. Nothing was written.
```

> "The database refused it, not our service. That is the honest version of this feature: our own fence check is advisory, because its answer can be out of date by the time you write. You get enforcement by adding this one check to the system that does the writing."

Your token numbers will differ. What matters is that B's is higher.

## 6:00 Escalation (2 minutes)

> "Some steps need everyone to stop: dropping tables, a force-push, a production deploy."

**A** is in the middle of routine work:

```bash
alm claim migrations --ttl 2m --purpose "demo: routine migration" -- node -e "setTimeout(()=>{},15000)"
```

**B** asks for the whole workspace, while A is still working:

```bash
alm escalate --reason "demo: drop the legacy tables" --wait 2m -- \
  node examples/fenced-migration/migrate.ts --db "$DEMO_DIR/demo2.db" --stall 15000
```

The dashboard shows a banner with the reason, waiting for A. **C** tries to start something new:

```bash
alm claim db:schema
```

`"status": "escalated"`, exit code 3, with B's reason.

> "A is not interrupted. It finishes, and nobody new may start. When A is done, B has the workspace to itself."

A finishes, and B prints `alm: workspace escalated (fencing token ...)`. The banner turns red. When B is done, C runs its claim again and is granted.

> "It lapses within ten minutes if B dies, so a crashed agent cannot freeze your team."

## 8:00 What it does not do (1 minute)

Say all of these. They are in [scope and limits](scope-and-limits.md).

- "Over MCP it is **advisory**. An agent that does not ask is not stopped. For Claude Code there is a hook that blocks its edit tools without a lease, and it fails closed: if we are down, those edits stop. It does not cover shell commands. **Cursor is advisory only.**"
- "The GitHub merge check is a guard, not a guarantee, and it **does not work with merge queues**."
- "**We run the platform, so we can technically reach the stored data.** We do not store source code. We do store file paths, branch names and the text agents write."
- "This is a pilot. There is no uptime promise."

## 9:00 Questions (1 minute)

Ask, and write the answers down:

1. Do you use a **merge queue**? (Ask every partner.)
2. What do your agents share that is not a file, and what did the last collision cost?
3. Which editors and agent vendors do your teams use?
4. Are there repositories whose names or paths you could not let us store?

## Afterwards

```bash
curl -X DELETE $W -H "authorization: Bearer $CRED"     # the demo workspace, with its agents and tokens
rm "$DEMO_DIR"/demo.db "$DEMO_DIR"/demo2.db
```

The reply has `"deleted": true` and `"coordinatorRows": 0`. If a partner asks about deletion, this is a good thing to show: add that the platform keeps a recovery history for 30 days.

**To run it again**, delete the two database files first. Otherwise the migrations report `nothing (already up to date)`, and in a new workspace the old database refuses the new, lower tokens.

## If something goes wrong

| What you see | Do |
|---|---|
| `alm doctor` says `FAIL` | It names the fix. If the service is unreachable, use a local Worker or the [recorded output](../../examples/fenced-migration/README.md) |
| B migrates only after A has failed | A's stall was shorter than its lease. Use `--ttl 20s` and `--stall 45000` |
| A prints `applied ...` instead of being refused | B did not run in time. Delete `demo.db` and start B sooner |
| `rank_violation` | That shell still holds something. `alm state`, then release it |
| `unknown_resource` | `migrations` or `db:schema` was not defined in this workspace |
