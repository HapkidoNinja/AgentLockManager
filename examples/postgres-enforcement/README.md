# PostgreSQL enforcement (prototype)

A PostgreSQL 16 database that refuses writes from an agent whose authority is missing, expired or superseded, or whose work is no longer approved. It is the test bed for [docs/guarantees.md](../../docs/guarantees.md), which says what is and is not guaranteed.

**Do not use this in production.** ALM issues the grants it checks ([design.md](../../docs/design.md#signed-grants)), but there is no upgrade path, no packaging and no security review.

| File | What it is |
|---|---|
| `schema.sql` | Everything inside the database: grant checks, marks, approvals, the guard triggers, the operator's and the recovery functions |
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

## Work that needs approval

A valid grant proves that the agent owns the work. It does not prove that the work may still go ahead. For a key that needs approval, the database also compares the grant, and what is written, with a row that only a person can change.

**ALM does not sign approvals yet** ([#175](https://github.com/HapkidoNinja/AgentLockManager/issues/175)). Until it does, a key that needs approval refuses every grant ALM issues, and only the tests sign one that passes. ALM gives no versions yet either: recording an approval there, and the `alm` commands below, come with [#173](https://github.com/HapkidoNinja/AgentLockManager/issues/173) and [#174](https://github.com/HapkidoNinja/AgentLockManager/issues/174).

**ALM does not reach this database, and the database does not reach ALM.** Every approval, freeze and version in ALM has to be copied here by a person, and every freeze made here has to be recorded in ALM by a person. Until that is done, the two do not agree, and the database goes by what it was told last. Carrying it over by a process is [#176](https://github.com/HapkidoNinja/AgentLockManager/issues/176), and does not exist.

As a superuser:

```sql
SELECT alm.protect('deployments', 'deploy:api');
SELECT alm.require_approval('deployments', 'release');     -- the text column that says which release a row deploys
SELECT * FROM alm.approvals;                               -- version 0, nothing approved
SELECT alm.apply('deploy:api', 511, 'r42', '{}');          -- ALM says: version 511, r42 is approved, no freeze is open. Returns 511
SELECT * FROM alm.check_setup();                           -- no rows: nothing found
```

**Only ALM makes versions.** This database stores them and never counts by itself, so one number cannot mean two things.

The grant must carry `approvalVersion` and `release`. The agent works as before: `alm.enter`, write, commit. It is refused with one of these:

| Reason | Meaning |
|---|---|
| `freeze_pending` | A freeze has begun and is not finished. At `alm.enter`, or at a write that starts more than 0.9 seconds after the freeze began |
| `approval_missing` | The grant does not carry both fields |
| `approval_frozen` | A freeze is open: one that ALM told, or one that was made here and is not lifted yet |
| `not_approved` | Nothing is approved under this key, as far as the database was told |
| `approval_changed` | The grant names another version than the one stored here. Either the grant is old, or nobody has told the database yet |
| `wrong_release` | The grant names another release than the approved one |
| `wrong_release_written` | The grant is right, but the row that was written holds another release |
| `column_not_allowed` | An `UPDATE` changed a column that is not listed |
| `insert_not_limited` | The agent's login may insert into a column that is not listed, or may create triggers on the table |
| `sequence_not_limited` | An agent's login, not necessarily this one, may set a sequence that the table uses |
| `removal_not_approved` | `DELETE` or `TRUNCATE`. Removing the newest row could bring an earlier release back |
| `release_not_checked` | This table is under the key, but `alm.require_approval` was not called for it, its trigger is off, or its release column is gone |

**Entering does not compare the approval.** It settles who owns the work. Every write statement checks the approval, and every row written must hold the approved release.

### What an agent may write

The agent must not decide which row is the current one. So it may write the release column and nothing else, unless you list more columns: first those it may change, then those it may fill in in a new row.

```sql
SELECT alm.require_approval('deployments', 'release', may_change => '{note}', may_fill => '{note}');
```

Calling it again replaces both lists. For new rows, the database cannot tell a value that the agent chose from a default, so you must limit the login with column privileges. The guard refuses every insert by a login that may do more, whether by a grant on the whole table, to `PUBLIC`, or to a role that it is a member of.

The lists go by column name. If a listed column is dropped and another one gets its name, the new one is allowed too. Call `alm.require_approval` again after you change the table.

One row for each deployment, where the highest number is the current one:

```sql
CREATE TABLE deployments (seq bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, release text, note text);
GRANT SELECT, INSERT (release, note) ON deployments TO agent_a;  -- not INSERT on the whole table, and no UPDATE
```

An identity column needs no grant on its sequence, so give none.

One row for each service, which is overwritten:

```sql
CREATE TABLE api_deployment (service text PRIMARY KEY, release text);
INSERT INTO api_deployment VALUES ('api', 'r41');                -- a person adds the row
GRANT SELECT, UPDATE (release) ON api_deployment TO agent_a;     -- no INSERT
```

- **Never list the column that decides what is current,** such as `seq` or `service`.
- **`setval` reorders rows too.** If any agent's login may set a sequence that the table uses, not only the one that writes, every write to the table is refused, and `alm.check_setup()` names the login. That counts from now on: a number that was set earlier stays, so look at the sequence after you take the privilege away.
- **A sequence with `CYCLE`, or with a `CACHE` above 1,** can give a later row a lower number. `alm.check_setup()` reports both. Nothing refuses the write.
- **The check cannot see these.** Do not decide the order by any of them:
  - a default of `now()`. That is when the transaction began, which the agent chooses
  - a `timestamp without time zone` that is filled in from the clock. The agent chooses its session's time zone, and so moves the time by hours
  - a generated column that is built from a listed column. In a new row, the agent chooses it through the listed one
  - a sequence that is named by a text value, as in `nextval('numbers'::text)`, or inside a function or a domain. PostgreSQL does not record that the table uses it. Write `nextval('numbers')`
- **Use one key and one table for each service.** With several services under one key, writing the approved release to the wrong one is not prevented.
- **Views and functions that write with their owner's rights** are not covered by the check of the login's privileges. Do not give an agent one that takes the columns above from it.

### Taking a privilege away

`REVOKE` does not stop a statement that is already running. PostgreSQL checked the privilege when the statement began, and the guard sees that it is gone and lets the write pass. So lock the table first, in the same transaction:

```sql
BEGIN;
LOCK TABLE deployments IN SHARE ROW EXCLUSIVE MODE;  -- waits for every transaction that has written, or is about to
REVOKE INSERT ON deployments FROM agent_a;           -- this also takes away the privileges on single columns
GRANT INSERT (release, note) ON deployments TO agent_a;
COMMIT;
```

This does not help for a sequence: a running statement goes on calling `setval` after the `REVOKE`, whatever is locked. End that login's sessions, and then look at the sequence.

### Freezing when work must stop now

A freeze in the database needs no contact with ALM. What follows is done by hand:

```sql
CALL alm.freeze('deploy:api', 'incident-7', 'errors rise');     -- 1. The key is closed. Returns the id of this freeze
```
```
alm freeze deploy:api --nonce <id> --reason "errors rise (incident-7 in the database)"
                                                                # 2. Record it in ALM. It answers with a version, say 512
```
```sql
SELECT alm.note_freeze('deploy:api', 'incident-7', 512);        -- 3. Tell the database that number. Returns 'open'
                                                                -- 4. Somebody approves in ALM, naming 512. It becomes, say, 530
SELECT alm.apply('deploy:api', 530, 'r42', '{}');               -- 5. Tell the database. The key is open again
```

**The key stays closed until all five are done.** Steps 3 and 5 can come in either order. To see what is still open here:

```sql
SELECT f.* FROM alm.freezes f WHERE NOT alm.is_over(f);         -- no `version`: step 3 is missing
```

- **A freeze has taken effect once `CALL` has succeeded,** and not before. It has two halves, each with its own commit. First it records that it is pending: from then on nobody enters the key. Then it locks the approval and marks the freeze as finished. It needs no operator process. Run it on its own, not inside a transaction.
- **A deployment that had already entered** has 0.9 seconds to finish. If it holds the approval for longer, its session is ended, and `alm.ended_sessions` records that as `approval_frozen`, also when the freeze then fails. A session that is not in the way is left alone, with one exception: an agent that has entered and only locked the table, with `LOCK TABLE` or `EXPLAIN`, looks like one that has written. It is ended too if someone else shares the approval at that moment.
- **It waits at most three times, 0.9 seconds each.** That limits the waits for locks, not the whole call: a loaded server can take much longer.
- **`freeze_not_done`** means that something else holds the approval, such as a person's open transaction, or that an ended session was slow to go. The freeze is then **pending and the key stays closed**. The same is true after a crash or a lost connection between the halves. A deployment that had written before can still commit until the freeze succeeds.
- **The way out is always the same:** call it again with the same name and reason until it succeeds. A freeze with another name finishes the pending one as well, and each keeps an id of its own. `alm.check_setup()` lists every pending freeze.
- **If the key is no longer marked, or its approval row is gone,** while a freeze is pending, the freeze is refused with `approval_not_checked` or `unknown_key`, and the key stays closed. Call `alm.require_approval` again, with the same lists, and then the same freeze. `alm.check_setup()` says so.
- **`approval_not_checked`:** the key is not marked as needing approval, so a freeze would stop nobody. `unknown_key`: it has no approval at all.

**The name is for people, and the id is for ALM.** Use the id as the nonce, and ALM records the freeze once, however often you send it.

| You call `alm.freeze` with a name that exists, and that freeze is | Answer |
|---|---|
| pending or open, and the reason is the same | The same id. This is what you do after a lost answer |
| pending or open, and the reason is another | Refused, `freeze_name_in_use`. The key is frozen already. To add your freeze, use a new name. That also finishes the pending one |
| lifted | Refused, `freeze_name_used`. **Nothing is frozen by this call.** Use a new name |

### Noting the number of a freeze

- **A freeze without its number is never lifted,** whatever ALM says later. ALM may not have heard of it.
- **`number_too_old`:** ALM's numbers rise, and it heard of this freeze after it began. So the number is above the version that the database had then. **`number_of_another_freeze`:** another freeze of this key has it already. **`freeze_pending`:** finish the freeze first.
- **A number can be corrected.** Call `alm.note_freeze` again with the right one. If one freeze got the number of another, first give it its own, and then the other. If each has the other's, leave it: an approval in ALM lifts both. What was lifted before stays lifted.
- **A wrong number that passes both checks is believed.** One that is too low can lift a freeze that nobody lifted in ALM. So copy it, and do not type it from memory.

### Telling the database what ALM says

`alm.apply(key, version, release, open_freezes)` stores a state. Copy all of it from one answer of ALM. The release is `NULL` when nothing is approved. The list has the versions of the freezes that are open in ALM, as in `'{512}'`.

- **It returns the version that is stored afterwards.** If that is higher than yours, yours was old news and has changed nothing. So states can come late, twice or out of order, and after a lost answer you call it again.
- **`version_conflict`:** this version is stored already, with another release or other freezes. One of the two was not copied right. Look in ALM. A higher version is always accepted.
- **It lifts a freeze that was made here** only if that freeze has its number, the new version is higher, and no freeze at all is open in ALM.
- **To close a key that is being written to, call `alm.freeze` first.** `alm.apply` ends nobody's session. If a deployment holds the approval, it gives up after 0.9 seconds with `approval_busy`, nothing is stored, and the key is as open as before.
- **`malformed_state`:** the version or the list is missing, or a freeze has a higher version than the state. **`approved_and_frozen`:** a release together with an open freeze, which ALM never says.
- **`isolation_not_allowed`:** the transaction must be `READ COMMITTED`. This holds for `alm.note_freeze` and `alm.waive_approval` too.
- **Do not delete a row of `alm.approvals`.** If one is lost, `alm.require_approval` makes a new one: closed, and at the last version that ALM told. Then call `alm.apply` with ALM's current state. This one time it accepts the version that it already has.

### Switching the check off

When a key no longer needs approval in ALM, a superuser calls `SELECT alm.waive_approval('deploy:api', 540)`, with the version that ALM gave to that decision. It covers every table under the key. After that, a grant without an approval is enough.

- **`version_not_newer`:** the database knows a version that is as high, or higher.
- **`freeze_open`:** a freeze that was made here is pending, has no number, or has a number that is not below this version. The message names it.
- **`approval_busy`:** someone uses the table or the key. Nothing has changed. Try again.
- **On again:** call `alm.require_approval` for every table under the key. It starts closed, and takes only a version that is at least as high.

### When ALM does not come back

**Nobody can sign grants any more.** Then lifting the freezes does not help, because the guard still asks for a grant. A superuser or the table's owner takes the table out of ALM's hands, once for each table under the key:

```sql
ALTER TABLE deployments DISABLE TRIGGER alm_guard, DISABLE TRIGGER alm_release;
-- and to put it back:
ALTER TABLE deployments ENABLE ALWAYS TRIGGER alm_guard, ENABLE ALWAYS TRIGGER alm_release;
```

After that **nothing is checked** for this table: no grant, no owner, no approval. `alm.check_setup()` reports it for as long as it is so.

**Somebody can still sign grants with the installed key,** and only the approval is stuck. Then a superuser opens the key by hand and keeps the other checks:

```sql
BEGIN;
UPDATE alm.approvals SET version = version + 1, release = 'r42', open_freezes = '{}', remade = false WHERE key = 'deploy:api';
UPDATE alm.freezes SET finished = coalesce(finished, now()), ended = coalesce(ended, now()) WHERE key = 'deploy:api';
COMMIT;
```

This makes a version that ALM does not know, and lifts freezes that nobody lifted there. So use it only for an ALM that will not come back.

### When the workspace was deleted and made again

The new workspace counts from 1, and the database refuses its numbers, because it remembers higher ones. You see it when `alm.apply` returns a version much higher than yours. A superuser makes the database forget the old numbers, for **all** keys. `operator-1` is the id of the operator process:

```sql
BEGIN;
UPDATE alm.marks SET generation = 0;
SELECT alm.reopen('operator-1');
UPDATE alm.approvals SET version = 0, release = NULL, open_freezes = '{}', remade = false;
DELETE FROM alm.approval_seen;
UPDATE alm.freezes SET began = 0, version = NULL WHERE ended IS NULL;
COMMIT;
```

Then start the operator process again. Every key that needs approval is closed, and no grant of the old workspace is accepted. Open freezes stay open: record each one in the new workspace under its id, and note its new number. The new workspace also needs the grant target, with a new signing key, and the approvals. **Never do this after a restore of ALM:** there the numbers go on.

### The setup check

`alm.check_setup()` reports, for keys that need approval: a table that does not check the release, a missing approval row, an approval that nothing checks because the key is no longer marked, a pending freeze, a login that may insert into a column that is not listed or create triggers, one that may set a sequence that the table uses, and such a sequence with `CYCLE` or a `CACHE` above 1. What it cannot see is listed under [what an agent may write](#what-an-agent-may-write). A finished freeze, also one without its number, or nothing being approved yet, is not a problem of the setup. It does not know what ALM says, so it cannot report that the two do not agree.

**Known limit:** if an agent enters a key while a person's transaction that has called `alm.protect` for the same key is still open, neither a freeze nor `alm.evict` can find that agent's session, so they do not end it. An agent cannot cause this alone. Make such changes while no agent works, or let the operator process end the session at its limit.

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
| Promotion, or a restored backup or snapshot | Everything is refused, and the process exits and says so | Check that it is the right database, and that `alm.freezes` has every freeze that was made here: the newest can be lost, and ALM knows only those that someone recorded there. Make a lost one again. Then `SELECT alm.reopen('<operator id>')` and start the process. Then tell `alm.apply` ALM's current state for every key that needs approval |
| The clock is wrong by more than 5 seconds | Everything is refused | Mend the clock, then `alm.reopen` |

The limits are in `alm.config`. Making one weaker than tested needs a reason in `weaker_because`, and `alm.check_setup()` then reports it.

**After a failover, shut the old primary off.** Nothing here stops it from accepting writes.

Keep the operator process's `--state` file off the database's disk, so that one snapshot does not take both back.
