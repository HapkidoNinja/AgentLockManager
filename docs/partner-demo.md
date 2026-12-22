# Partner demo: one command, no account

For showing a prospective partner what the service does, before any pilot. Five agent processes contend for one shared resource, one is killed, and one wakes up late. Everything is synthetic and runs on the presenter's machine: no deployment, no account, no tokens to prepare, and no customer data.

| Demo | Shows | Needs |
|---|---|---|
| **This one** | Contention, acquisition, release, expiration, fencing, crash recovery | A clone and Node 22.18 or newer |
| [10-minute pilot script](pilot/demo-script.md) | A refused claim, fencing and escalation, typed by hand | A deployment and a demo tenant |
| [Two machines](demo.md) | Also ranked order, takeover and the GitHub merge check | A deployment, two machines, the GitHub App |

## Run it

```
npm ci
npm run demo:partner
```

It takes about half a minute and exits 0 only if all 10 checks pass. **Do this once before every call.** To present:

```
npm run demo:partner -- --present
```

This waits for Enter before each part and at the end. It also prints the address of the live dashboard and a token for it: open it beside the terminal, paste the token and click **Connect**. The token works only for this run, on this machine.

The command starts its own copy of the service on 127.0.0.1 with an empty database in a temporary folder, and deletes it at the end. It ignores `.dev.vars` and touches no deployment, so it can run at the same time as anything else.

## What to say (about 6 minutes)

**Opening.** "You run several coding agents. Git worktrees keep their files apart, but they still share your staging database, your deploys and your migrations. This is the one place every agent asks first."

**1. One agent holds, another is refused.** Ana holds a folder, so Ben is refused a file inside it, and is told who has it. "Ben did not need to know that Ana exists."

**2. Five agents at once.** Each makes four changes to one database. Without the service most are overwritten, and nothing reports an error. With it, all 20 survive. "Same agents, same work. The only difference is that they asked first."

> *If they say a database transaction would fix that:* yes, for a single database. It stands in for shared work that has no transaction around it, such as a deploy, a migration run or an environment reset.

**3. A crash.** Cleo holds the lock and keeps renewing it, so Dev is refused even after the lease's original five seconds. Then Cleo's process is killed. "Nothing was released and nobody cleaned up. The lease ran out, and Dev finished the work."

**4. A late write.** Eli freezes and its lease expires. Ana gets the lock and writes. Eli wakes up and writes too. "Every grant carries a number that only goes up. The database remembers the highest one it has seen and refuses anything older. That is your database refusing, not our service. You add one check to the system that does the writing."

**The ledger.** The last checks read the service's own record of the run: never two holders, tokens always rising.

## Say this too

- **It is cooperative.** An agent that never asks is not stopped, except where something enforces the answer: a database that checks tokens, the Claude Code hook for its edit tools, or a required GitHub merge check. See [what enforces what](pilot/scope-and-limits.md#what-enforces-and-what-only-advises).
- **The agents here are scripts, not language models.** They use the same client and API that real agents use. The point is the coordination, and scripts make it repeatable.
- **This run is on one machine.** The hosted service does the same across machines: [demo.md](demo.md) shows it.
- **It is an early prototype.** There are no customers and no uptime promise.

## Ask them

Write the answers down.

1. How many agents run at the same time, from which vendors, on how many machines?
2. What do they share that is not a file? When did two last collide there, and what did it cost?
3. What do you do about it today?
4. Where would this have to plug in: Claude Code, Cursor, CI, your deploy tool? Do you use a merge queue?
5. What would stop you from trying it on one non-production repository?

## If something goes wrong

| What you see | Do |
|---|---|
| `The local service did not start` | The lines after it are the service's own log. Run `npm ci` again |
| `This demo needs Node 22.18 or newer` | Install a newer Node |
| A check says `FAIL` | Do not present. Run it again on an idle machine, and keep the output if it repeats |

The checks are in `examples/partner-demo/lib.ts` and tested in `tests/partner-demo.test.ts`.
