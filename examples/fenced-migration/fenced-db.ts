/// <reference types="node" />
// A database that enforces fencing tokens itself (docs/issues/080, docs/design.md "Fencing writes").
//
// ALM's own `fence` check is advisory: a client asks, gets an answer, and then writes. A pause
// between the answer and the write (a GC stall, a suspended laptop) leaves a window in which the
// answer is stale. This is enforcement instead: the database checks the token inside the same
// transaction as the write, so a stale holder cannot get a write in, whatever it believed.
//
// Nothing here talks to ALM. It only compares numbers the lease holder passes in, which is all a
// downstream system needs to do.

import { DatabaseSync } from "node:sqlite";

/** Thrown when the database refuses a write because a newer token has already written. */
export class StaleFenceError extends Error {
  readonly key: string;
  readonly token: number;
  /** The newest token the database has accepted for `key`. */
  readonly currentToken: number;
  constructor(key: string, token: number, currentToken: number) {
    super(`write refused by the database: token ${token} for '${key}' is not newer than ${currentToken}`);
    this.name = "StaleFenceError";
    this.key = key;
    this.token = token;
    this.currentToken = currentToken;
  }
}

/** Opens (and if needed creates) a database with the fence table. `path` may be ":memory:". */
export function openFencedDb(path: string): DatabaseSync {
  const db = new DatabaseSync(path);
  db.exec("CREATE TABLE IF NOT EXISTS alm_fence (key TEXT PRIMARY KEY, token INTEGER NOT NULL)");
  return db;
}

/** The newest token accepted for `key`, or 0 when none has been. */
export function currentToken(db: DatabaseSync, key: string): number {
  const row = db.prepare("SELECT token FROM alm_fence WHERE key = $k").get({ $k: key }) as { token: number } | undefined;
  return row?.token ?? 0;
}

/**
 * Runs `write` in ONE transaction together with the fence update. The fence update changes a row
 * only when the token is strictly newer than the stored one. Zero rows changed means a newer (or
 * equal) token got here first: the transaction rolls back, nothing `write` did survives, and the
 * call throws StaleFenceError.
 *
 * A token fences one transaction: a second write under the same token is refused too (`<`, not
 * `<=`). Put everything a lease holder does to this database in a single `write`.
 */
export function fencedWrite<T>(db: DatabaseSync, key: string, token: number, write: (db: DatabaseSync) => T): T {
  if (!Number.isSafeInteger(token) || token < 1) throw new RangeError("fencing token must be a positive integer");
  db.exec("BEGIN IMMEDIATE");
  try {
    db.prepare("INSERT OR IGNORE INTO alm_fence (key, token) VALUES ($k, 0)").run({ $k: key });
    const fence = db.prepare("UPDATE alm_fence SET token = $t WHERE key = $k AND token < $t").run({ $k: key, $t: token });
    if (Number(fence.changes) === 0) throw new StaleFenceError(key, token, currentToken(db, key));
    const result = write(db);
    db.exec("COMMIT");
    return result;
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}
