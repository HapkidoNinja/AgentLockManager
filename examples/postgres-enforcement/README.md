# PostgreSQL enforcement (prototype)

A PostgreSQL 16 database that refuses writes from an agent whose authority is missing, expired or superseded. It is the test bed for [docs/guarantees.md](../../docs/guarantees.md), which says what is and is not guaranteed.

**Do not use this in production.** ALM issues the grants it checks ([design.md](../../docs/design.md#signed-grants)), but there is no upgrade path, no packaging and no security review.

| File | What it is |
|---|---|
| `schema.sql` | Everything inside the database: grant checks, marks, the guard trigger, the operator's and the recovery functions |
| `operator.ts` | The operator process: keeps the time mark and ends transactions that are open too long |
| `grant.ts` | Signs grants in ALM's format, also ones ALM would never issue. Only the tests use it |

To see it work, run the [stale-agent demo](../../docs/stale-agent-demo.md): `npm run demo:stale-agent`.

## Run the tests

You need Node 22.18 or newer and PostgreSQL 16's server programs (`ALM_PG_BIN` if they are not in `/usr/lib/postgresql/16/bin`).

```
npm ci
npm run test:postgres
```

Each test file starts its own servers in a temporary folder and removes them. The results, expected beside actual, are printed and written to `postgres-results/results.md`.

- **Time is simulated.** The database's clock moves only when a test moves it, so no result depends on the machine's speed. The one exception is the operator process, which is tested as a real process in real time.
- **Races are arranged, not hoped for.** Each round holds the row until PostgreSQL reports that all 8 sessions are waiting for it.
- **CONTROL** checks remove a protection and show that the same test then catches the failure.
- **KNOWN LIMIT** checks show a failure that is not prevented.

## Connect it to ALM

An admin defines the database as a grant target, and gets the signing key once:

```
POST grant-targets {"resource": "db1", "keys": ["backfill"]}
-> {"target": {"workspace": "my-repo", "kid": "k...", ...}, "secret": "almgrant_..."}
```

In the database, as a superuser, with the `workspace` and `kid` from that reply:

```sql
SELECT alm.setup('my-repo', 'db1');
SELECT alm.protect('accounts', 'backfill');
SELECT alm.add_agent('agent_a', '<agent id in ALM>');
INSERT INTO alm.signing_keys VALUES ('k...', convert_to('almgrant_...', 'UTF8'));
```

The secret can appear in the server's statement log and the client's history. To replace a key, install the next one here before you activate it in ALM.

## How an agent uses it

```sql
SELECT alm.epoch();            -- pass this to ALM: POST grant {leaseId, resource, epoch}

BEGIN;
SELECT alm.enter('<grant>');   -- checks the grant, raises the mark, holds the key until the end
UPDATE accounts SET ...;
COMMIT;
```

- **Enter first.** A new owner should enter, and commit, before it reads or plans anything. Until then the old owner can still write.
- **Commit in batches.** One grant generation covers any number of transactions, each shorter than the limit.
- **Wait in short attempts.** Set a `lock_timeout` and retry. Time spent waiting for the key counts towards your own transaction limit.
- **If the key stays blocked,** call `alm.evict('<grant>')`. It ends the holder's session if that is over the limit, and does not need the operator process.
- **Renew early.** A grant is refused 7 seconds before it expires. That margin is a provisional bound, not proof that an expired grant can never work: see open issue 1 in the guarantees.

## When the resource is opened again

**Every opening ends the agents' open protected transactions. This is intended.** It happens each time an operator process starts, and when a person reopens the resource. An agent should expect it and recover by itself:

1. **What it sees:** the connection is closed, with SQLSTATE `57P01` if the message still arrives. An agent that was between transactions sees `ALM issued_before_recovery` at its next `enter`. A transaction that was refused a moment ago can still count as open, so the connection can close after a refusal too.
2. **What was kept:** nothing of a transaction that had not reached `COMMIT`. If the connection was lost *during* `COMMIT`, the agent cannot know: it must look in the database before it repeats the work.
3. **What to do:** connect again, read `alm.epoch()`, get a renewed grant from ALM, enter, and run the whole batch again. Never repeat it with the old grant.
4. **If ALM does not renew,** the agent is no longer the owner, and must stop.
5. **While it is refused** with `operator_absent`, `time_mark_stale` or `instance_changed`, the resource is not open yet. Wait, longer each time, and try again. If `instance_changed` or `clock_untrusted` lasts, a person has to act.

So keep batches short, and make each one safe to run again. Restarting the operator process during work costs every agent its current batch.

## What the operator does

| Event | What happens | What a person does |
|---|---|---|
| The operator process stops | New protected writes are refused: at once if it died, within 2 seconds if it hangs | Start it again |
| It starts, or PostgreSQL restarts | Open protected transactions are ended, and every earlier grant is refused. Agents go on once ALM has renewed theirs | Nothing |
| Promotion, or a restored backup or snapshot | Everything is refused, and the process exits and says so | Check that it is the right database, then `SELECT alm.reopen('<operator id>')` and start the process |
| The clock is wrong by more than 5 seconds | Everything is refused | Mend the clock, then `alm.reopen` |

The limits are in `alm.config`. Making one weaker than tested needs a reason in `weaker_because`, and `alm.check_setup()` then reports it.

**After a failover, shut the old primary off.** Nothing here stops it from accepting writes.

Keep the operator process's `--state` file off the database's disk, so that one snapshot does not take both back.
