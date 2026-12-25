# PostgreSQL enforcement (prototype)

A PostgreSQL 16 database that refuses writes from an agent whose authority is missing, expired or superseded. It is the test bed for [docs/guarantees.md](../../docs/guarantees.md), which says what is and is not guaranteed.

**Do not use this in production.** ALM does not issue signed grants yet: `grant.ts` stands in for it, in tests only. There is no upgrade path, no packaging and no security review.

| File | What it is |
|---|---|
| `schema.sql` | Everything inside the database: grant checks, marks, the guard trigger, the operator's and the recovery functions |
| `operator.ts` | The operator process: keeps the time mark and ends transactions that are open too long |
| `grant.ts` | Signs grants the way ALM would |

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

## How an agent uses it

```sql
SELECT alm.epoch();            -- pass this to ALM when asking for a grant or a renewal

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
