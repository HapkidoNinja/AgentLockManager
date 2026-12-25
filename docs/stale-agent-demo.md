# Stale-agent demo: the database says no

> **ALM decides who the owner is. PostgreSQL makes it count.**

Agent A freezes, loses its ownership to Agent B, wakes up, and writes. The demo runs this twice. The first time, the database knows nothing of ALM, and Agent A's late write replaces Agent B's. The second time, PostgreSQL checks ALM's signed grants, and refuses it.

```
npm ci
npm run demo:stale-agent
```

| Command | What it does |
|---|---|
| `npm run demo:stale-agent` | About 65 seconds, paced for watching |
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
| The control run | The same agents, the same freeze and the same code, without ALM's schema in the database |

## Three different refusals

| PostgreSQL says | It means | In the demo |
|---|---|---|
| `ALM superseded` | A newer generation has entered. The grant may have time left | Agent A's late write, with more than four minutes left on its grant |
| `ALM expired` | The grant's own time is over, whoever the owner is | Agent B, still the owner of a second key, uses an old grant |
| `ALM no_grant` | This transaction showed no grant | Agent A's bare `UPDATE` |

[guarantees.md](guarantees.md) has the others.

## Why a lease is not enough

ALM is right in both runs: Agent B is the owner. In the first run that changes nothing, because ALM is not in the path of the write. Agent A could ask ALM before each write, but it can freeze between the answer and the write. The check has to happen where the write happens, in the same transaction.

## What it does not show

- **Other resources.** This is PostgreSQL 16 and its ordinary tables. A file, a cloud API or another database is as open as in the first run, unless it checks grants itself.
- **Something to put in production.** The enforcement is a prototype. It still needs a security, recovery and operational review.
- **Calling a grant back.** ALM cannot. Agent A is stopped because Agent B has entered the database. Until a new owner enters, an old grant works until it expires.
- **Agent A's mistakes while it was the owner.** Whatever it wrote before the takeover stays.
- **A deployed service.** ALM runs locally here.

The known gaps, such as a failover to an old primary, are in [guarantees.md](guarantees.md). How to protect a table is in [examples/postgres-enforcement](../examples/postgres-enforcement/README.md).
