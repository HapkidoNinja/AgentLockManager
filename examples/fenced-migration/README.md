# Fenced migration: a database that enforces fencing tokens

A migration runner whose database refuses writes from a stale lease holder.

**ALM's own fence check is advisory.** `alm fence` (or `validateFence`) answers "is this token valid right now?". The caller then writes, and between the answer and the write the answer can go stale: a process that pauses for a minute still believes it holds the lease. **This example is enforcement, because the database checks the token inside its own write.** The check and the write are one transaction, so no pause can fit between them. ALM is not asked at write time at all.

## How it works

`fenced-db.ts` keeps one table, `alm_fence(key, token)`. `fencedWrite(db, key, token, write)` runs, in ONE transaction:

```sql
BEGIN IMMEDIATE;
INSERT OR IGNORE INTO alm_fence (key, token) VALUES ($k, 0);
UPDATE alm_fence SET token = $t WHERE key = $k AND token < $t;   -- zero rows changed? ROLLBACK and refuse
-- ... the migration's own statements ...
COMMIT;
```

If the `UPDATE` changes no row, a newer (or the same) token has already written. The transaction rolls back, nothing the migration did survives, and the caller gets `StaleFenceError`. Fencing tokens strictly increase on every grant or takeover (see [design.md](../../docs/design.md#fencing-writes)), so the newest holder always wins and an older one never can.

One token fences one transaction (`<`, not `<=`), so `migrate.ts` applies all pending migrations in a single fenced transaction.

`migrate.ts` is the runner. `alm claim <key> -- <command>` gives the command `ALM_FENCING_TOKEN` and `ALM_RESOURCE_KEY`, and the runner passes them to `fencedWrite`. It uses `node:sqlite`, so there is nothing to install (Node 22.18 or newer).

## Try it against a live deployment

You need a deployment, a workspace and two agent tokens (see the [demo guide](../../docs/demo.md) for setup), and the `migrations` resource defined. In both shells, from the repo root:

```
export ALM_URL=https://<your-worker> ALM_WORKSPACE=my-repo
```

**Shell 1: agent A claims and stalls past its lease.**

```
export ALM_TOKEN=<agent A token>
npm run alm -- claim migrations --ttl 20s --heartbeat 1h -- \
  node examples/fenced-migration/migrate.ts --db demo.db --stall 45000
```

`--heartbeat 1h` stops the CLI from refreshing the lease, so A's 20 second lease lapses while it is paused. A prints `token 1: stalling 45000 ms ...`.

**Shell 2: while A is stalled (after 20 s), agent B claims and migrates.**

```
export ALM_TOKEN=<agent B token>
npm run alm -- claim migrations --ttl 20s -- \
  node examples/fenced-migration/migrate.ts --db demo.db
```

B is granted the next token (here `2`) and prints `token 2: applied 001-create-users, 002-add-email`.

**Back in shell 1:** A resumes and tries to write. The database refuses it:

```
token 1: REFUSED BY THE DATABASE. write refused by the database: token 1 for 'migrations' is not newer than 2. Nothing was written.
```

A exits with code 4. Check the result:

```
node -e "const {DatabaseSync}=require('node:sqlite');const d=new DatabaseSync('demo.db');console.log(d.prepare('select * from schema_migrations').all(), d.prepare('select * from alm_fence').all())"
```

Every migration row carries B's token, and `alm_fence` holds token 2. Delete `demo.db` to run it again.

## The test

`tests/fenced-migration.test.ts` runs the same story in CI with the real `CoordinationEngine` over `MemoryStore` and a controllable clock: A claims (token n) and stalls past its TTL, B claims (n+1) and migrates, A resumes and the database rejects its write. It spies on the engine's `fence` and `validateFence` and asserts they were never called, so the refusal is the database's, not ALM's.

## Using the idea elsewhere

Any store that can compare a number inside its own write can do this: a `WHERE token < $t` guard on the row you update, a conditional write in a key-value store, a version check in an object store. Keep the check in the store's own atomic operation, never in a read followed by a write.
