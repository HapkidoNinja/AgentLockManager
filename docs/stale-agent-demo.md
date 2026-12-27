# Stale-agent demo: the database says no

> **ALM decides who the owner is. PostgreSQL makes it count.**

Agent A freezes, loses its ownership to Agent B, wakes up, and writes. The demo runs this twice. The first time, PostgreSQL does not check ALM's signed grants, and Agent A's late write replaces Agent B's. The second time it checks them, and refuses the write.

**What it covers:** tables in PostgreSQL 16, with a prototype that is not for production. ALM cannot call a grant back: an old one works until a new owner enters the database, or until it expires. [More below](#what-it-does-not-show).

```
npm ci
npm run demo:stale-agent
```

| Command | What it does |
|---|---|
| `npm run demo:stale-agent` | About 70 seconds, paced for watching |
| `npm run demo:stale-agent -- --present` | Waits for Enter between the parts |
| `npm run demo:stale-agent -- --fast` | No pauses. This is what CI runs |

It exits 0 only if every check at the end passes. It needs Node 22.18 or newer, and PostgreSQL 16 or Docker. It uses the PostgreSQL programs on the machine if it finds them, and otherwise the `postgres:16` image (`--postgres local` or `--postgres docker` chooses). Linux, macOS or WSL 2: it stops a process with the operating system's signals, which Windows does not have. ALM and the database run on this machine only, and are deleted afterwards.

## The takeover timeout is shortened

> **Demo setting: ALM lets another agent take over after 6 seconds of silence. The normal setting is 3 minutes.**

The demo says so on screen, before anything starts and again in both runs. ALM has no option for this. The demo starts [its own copy of the Worker](../examples/stale-agent/worker.ts), which changes that one number, and nothing deploys it. Everything else is as shipped: the lease, the grant's five minutes, and every limit in the database.

## What is real

| Claim | How |
|---|---|
| Two agents | Two processes, each with its own ALM token and its own database login. The demo cannot tell them to stop, or that anything has changed |
| Agent A freezes | `SIGSTOP`: the operating system stops running it. It misses its heartbeats, and keeps its connection, password and grant |
| Agent A really resumes | `SIGCONT`. It goes on from the line where it stopped, with the database session it had. Between Agent B's takeover and Agent A's write, ALM's ledger must have no contact with Agent A |
| The late write reaches PostgreSQL | Agent A sends its grant and its `UPDATE` in one message. PostgreSQL's own log shows both, with the reason |
| PostgreSQL refuses, not a wrapper | The refusal is SQLSTATE `ALM01`, raised in the database. Then Agent A ignores it and sends a bare `UPDATE`, and that is refused too |

## Why the two runs can be compared

Only the database's checks differ.

- **The databases** are copies of one original: the same tables, logins, permissions and ALM schema, with the operator process running beside each. In the control run's copy, `alm.enter` accepts anything, and the triggers on the two tables are off. The demo compares every table, function, trigger and permission in the two, and fails if anything else differs.
- **The agents** run the same code and are not told which run they are in. Both times they get signed grants and send them. The demo compares what PostgreSQL received from each agent, message by message, and fails if the two runs differ in anything but the grants' contents and how often Agent B had to ask before it could take over.
- **The timing** comes from the same steps and the same pauses.

Each run has its own ALM workspace, so both begin at generation 1.

## Where the evidence comes from

The agents say how far they are, never how a write went. The demo's own code does not say it either:

| On screen | Read from |
|---|---|
| The generations ALM gave | ALM's ledger |
| The newest generation recorded | The database's own mark for the key |
| Accepted | The row, read by the database's administrator. PostgreSQL fills in who wrote it |
| Rejected, and why | PostgreSQL's log: the message it received, the grant in it, the SQLSTATE and the reason |
| How long the grant had left | The expiry in the grant that PostgreSQL received, and the time in its log |

## Three different refusals

| PostgreSQL says | It means | In the demo |
|---|---|---|
| `ALM superseded` | A newer generation has entered. The grant may have time left | Agent A's late write, with more than four minutes left on its grant |
| `ALM expired` | The grant's own time is over, whoever the owner is | Agent B, still the owner of a second key, uses an old grant |
| `ALM no_grant` | This transaction showed no grant | Agent A's bare `UPDATE` |

[guarantees.md](guarantees.md) has the others.

## Why a lease is not enough

ALM is right in both runs: Agent B is the owner, and holds the newer grant. In the first run that changes nothing, because ALM is not in the path of the write. Agent A could ask ALM before each write, but it can freeze between the answer and the write. The check has to happen where the write happens, in the same transaction.

## What it does not show

- **Other resources.** This is PostgreSQL 16 and its ordinary tables. A file, a cloud API or another database is as open as in the first run, unless it checks grants itself.
- **Something to put in production.** The enforcement is a prototype. It still needs a security, recovery and operational review.
- **Calling a grant back.** ALM cannot. Agent A is stopped because Agent B has entered the database. Until a new owner enters, an old grant works until it expires.
- **A known failure with expired grants.** If the database's clock steps back while the operator process hangs for longer than 2 seconds, **an expired grant can be accepted**. This is unresolved, and CI has a test that shows it happening ([open issue 1](guarantees.md#open-issues)). It concerns expiry only. The refusal in this demo compares generations, not times.
- **Agent A's mistakes while it was the owner.** Whatever it wrote before the takeover stays.
- **A deployed service.** ALM runs locally here.

The known gaps, such as a failover to an old primary, are in [guarantees.md](guarantees.md). How to protect a table is in [examples/postgres-enforcement](../examples/postgres-enforcement/README.md).
