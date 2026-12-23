# Partner demo: an agent that lost ownership wakes up

> **A protected resource that checks the token can refuse an agent that has lost ownership.**

Agent A freezes halfway through a deployment to a shared staging environment. Its ownership runs out and Agent B takes over. Then Agent A wakes up and tries to finish. The demo shows staging refusing it, and the record that explains why.

Everything is synthetic and runs on the presenter's machine: no deployment, no account, no customer data.

| Command | What it is |
|---|---|
| `npm run demo:partner` | **The main demo.** Without options it is a 15-second rehearsal that exits 0 only if every check passes |
| `npm run demo:contention` | The technical backup: five agents on one database, a killed process, a late write |
| `npm run demo:history` | Counts from a real workspace's ledger, for the closing part |

The [10-minute pilot script](pilot/demo-script.md) and the [two-machine demo](demo.md) run against a deployment and show more: escalation, ranked order, takeover, the GitHub merge check.

## Before the call

You need a clone, Node 22.18 or newer, and `npm ci` done.

1. Rehearse: `npm run demo:partner`. If any check says `FAIL`, do not present.
2. Record one good run of the presenter mode, as a backup.
3. Run `npm run demo:history` against ALM's own workspace and note the numbers ([below](#our-own-history)).
4. Start `npm run demo:partner -- --present`. It prints two addresses to open beside the terminal: staging's own timeline, and ALM's dashboard with a token to paste. Scroll the dashboard to **Refused writes**. Each Enter starts the next part.

## The five minutes

| Time | Part | On screen |
|---|---|---|
| 0:00 | The opening | The terminal, waiting for the first Enter |
| 0:45 | 1. Agent A takes ownership and starts deploying | Agent B is refused, and told who owns staging |
| 1:20 | 2. Agent A freezes, Agent B takes over | The lease expires, and a new owner has a higher token |
| 2:00 | 3. Agent A wakes up | **Staging refuses the old token** |
| 2:50 | 4. The record | Owner, expiry, new owner and refusal on one page, then the refusal on ALM's dashboard |
| 3:45 | 5. The same sequence without ALM | Staging ends up as a mix of two releases |
| 4:10 | Our own history, and their resource | Real counts, then a lock on what they name |

The opening takes 45 seconds to say. The other times are a plan. Nobody has timed the whole demo with a presenter yet.

**0:00 The opening.** Say it word for word:

> AI agents are moving beyond assistants. Organizations are beginning to deploy fleets of autonomous agents, working in parallel across software, infrastructure, data, and business operations.
>
> But there's a problem: the more agents you run, the more likely they are to collide.
>
> Two agents can act on the same resource, each believing they have control. One can lose ownership, another can take over, and the first can continue operating without realizing its authority has expired.
>
> That's not just a coordination problem. It's a reliability problem.
>
> Agent Lock Manager provides coordination infrastructure for autonomous agents. It manages ownership of shared resources and helps ensure that agents cannot act on authority that has been superseded.
>
> Let's show you what that looks like.
>
> We're going to have one agent lose ownership, another take over, and then wake the first agent up and let it try to act.
>
> Watch what happens.

Press Enter on "Watch what happens."

**0:45 Ownership.** "The shared resource is a staging environment. Agent A owns it and has a token. Agent B asks, is refused, and knows who to wait for."

**1:20 Expiry.** "Agent A has stopped completely. Nothing was released and nobody cleans up. Without a heartbeat its lease runs out, and Agent B becomes the owner with a higher token."

**2:00 The late write. Slow down here.** "Agent A does not know any of this. It carries on exactly where it stopped, with its old token." Wait for the red line.

> "Lease expiration transfers ownership. Fencing prevents former owners from acting on it."

Then say who refused: "That was staging, not our service. It compared the two tokens inside the same transaction as the write. Checking the lock first and writing afterwards leaves a gap, and an agent can freeze in that gap."

If they ask how Agent A could change the database before it was refused: "That write came first, while Agent A still owned staging and its token was valid. Then it froze, its lease expired, and Agent B deployed all three parts. The first write Agent A tried after that was refused, and nothing of it reached staging."

**2:50 The record.** Point at the timeline, top to bottom: owner, expiry, new owner, refusal. "This is the answer to who changed staging, and why the other one could not."

Then switch to ALM's dashboard, **Refused writes**. Staging reported the refusal, and ALM adds what its own records say: the token was Agent A's, its lease had expired, and so the report is **Verified by ALM**. "One place to see every refused write, from every resource that reports them."

**3:45 Without ALM. Keep it short.** "Here is the same sequence with nothing in the way. Agent A froze, Agent B deployed, Agent A woke up and carried on. Staging is now a mix that nobody deployed, and neither agent saw an error."

**4:10 Ours and theirs.** Give the numbers from our own history. Then ask **"What do your agents fight over?"**, type the answer, and it becomes a lock both agents ask for. Close with the sentence at the top of this page, and offer a pilot around that one resource.

## With real coding agents

`npm run demo:partner -- --present --live` adds a part after the run without ALM, so allow a few more minutes. It prints settings for two terminals and one task to give to both agents, for example Claude Code in one and Codex in the other. They run the same deploy command, one is refused, and the ledger shows what happened.

The freeze always uses the scripted agents, because it has to happen at the right moment. **Rehearse the live part with your own agents first.** It has been tested by running the commands by hand, not yet with an agent. If it misbehaves, leave out `--live`.

## Our own history

ALM's own agents coordinate through ALM. To count what the ledger shows, set `ALM_URL`, `ALM_WORKSPACE` and `ALM_TOKEN` (any token of that workspace), then run `npm run demo:history`. It only reads, and prints counts only.

- **Say** how many agents, how many resources of which kind, and how many leases were granted, refused and expired.
- **Do not say** that ALM prevented incidents. A refused claim shows contention. Nobody has reviewed which ones would have collided.
- **Refused writes** count only resources that report them. If the number is 0, say that nothing of ours reports yet, not that nothing was refused.

## How to position it

**The coordination and enforcement layer for autonomous agents.** Agents work independently, but shared resources need coordinated ownership.

If they know file-locking tools: "They coordinate access to files. ALM coordinates authority over shared resources." Do not say that other tools cannot do this, only that this is what ALM is for. Leases and fencing tokens are established techniques, credited in [prior-art.md](prior-art.md). Do not call them new.

If they ask where it goes: "air traffic control for agent fleets", meaning any exclusive resource, such as cloud infrastructure, databases, test environments, pipelines and lab hardware. **That is the direction, not today's product.** Today any of them can be a named lock. Enforcement needs a check in the resource.

## Be exact about the limits

- **Fencing needs the resource's help.** ALM issues the tokens. A late write is refused only where the database, deploy script or other system checks them. Adding that check to one resource is a good pilot.
- **A resource refuses an old token once it has seen a newer one.** If the lease expired but nobody has written since, the old holder's write still goes through.
- **It is cooperative.** An agent with its own credentials to staging can go around it, and one that invents a token is not caught. See [what enforces what](pilot/scope-and-limits.md#what-enforces-and-what-only-advises).
- **"Verified by ALM" is about the token.** ALM did not see the write. Staging is registered as a trusted resource, and ALM's records confirm that the token was no longer valid. A report changes no lease ([design](design.md#refused-writes)).
- **The timeline page belongs to the demo.** It joins ALM's ledger with staging's own log. The dashboard is the product.
- **The agents are scripts**, unless you use `--live`, and this run is on one machine. The hosted service does the same across machines.
- **It is an early prototype.** There are no customers and no uptime promise.

## Ask them

Write the answers down.

1. What do your agents fight over, apart from files? When did it last go wrong, and what did it cost?
2. How many agents run at the same time, from which vendors, on how many machines?
3. What do you do about it today?
4. Which one system could check a token before it writes?
5. What would stop you from trying that on one non-production environment?

## If something goes wrong

| What you see | Do |
|---|---|
| `The local service did not start` | The lines after it are the service's own log. Run `npm ci` again |
| `This demo needs Node 22.18 or newer` | Install a newer Node |
| A check says `FAIL` | Use the recording. Afterwards run it again on an idle machine, and keep the output if it repeats |

The service copy, its database and staging live in a temporary folder that is deleted at the end. `.dev.vars` is ignored. The code is in `examples/partner-demo/`: `staging.ts` holds the token check, `deploy.ts` is what the agents run, and `tests/partner-demo.test.ts` tests the checks.
