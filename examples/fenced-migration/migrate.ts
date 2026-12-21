/// <reference types="node" />
// A migration runner whose database enforces the fencing token (docs/issues/080).
//
// Run it under a lease so the token comes from ALM:
//   alm claim migrations --ttl 20s -- node examples/fenced-migration/migrate.ts --db demo.db
// `alm claim ... -- command` sets ALM_RESOURCE_KEY and ALM_FENCING_TOKEN for the command.

import { pathToFileURL } from "node:url";
import type { DatabaseSync } from "node:sqlite";
import { fencedWrite, openFencedDb, StaleFenceError } from "./fenced-db.ts";

export interface Migration {
  id: string;
  sql: string;
}

export const MIGRATIONS: Migration[] = [
  { id: "001-create-users", sql: "CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT NOT NULL)" },
  { id: "002-add-email", sql: "ALTER TABLE users ADD COLUMN email TEXT" },
];

/**
 * Applies every migration not yet recorded, all in one fenced transaction. `beforeWrite` runs
 * before the transaction starts: the demo and the test use it to stall, as a paused process would.
 * Returns the ids applied.
 */
export async function runMigrations(opts: {
  db: DatabaseSync;
  key: string;
  token: number;
  migrations?: Migration[];
  beforeWrite?: () => void | Promise<void>;
}): Promise<string[]> {
  await opts.beforeWrite?.();
  return fencedWrite(opts.db, opts.key, opts.token, (db) => {
    db.exec("CREATE TABLE IF NOT EXISTS schema_migrations (id TEXT PRIMARY KEY, token INTEGER NOT NULL)");
    const done = new Set((db.prepare("SELECT id FROM schema_migrations").all() as { id: string }[]).map((r) => r.id));
    const applied: string[] = [];
    for (const m of opts.migrations ?? MIGRATIONS) {
      if (done.has(m.id)) continue;
      db.exec(m.sql);
      db.prepare("INSERT INTO schema_migrations (id, token) VALUES ($id, $t)").run({ $id: m.id, $t: opts.token });
      applied.push(m.id);
    }
    return applied;
  });
}

async function main(argv: string[], env: NodeJS.ProcessEnv): Promise<number> {
  const arg = (name: string) => {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const dbPath = arg("--db") ?? "fenced-migration.db";
  const key = env.ALM_RESOURCE_KEY ?? arg("--key") ?? "migrations";
  const token = Number(env.ALM_FENCING_TOKEN ?? arg("--token"));
  const stallMs = Number(arg("--stall") ?? 0);
  if (!Number.isSafeInteger(token) || token < 1) {
    console.error("No fencing token. Run under `alm claim <key> -- node ...`, or pass --token N.");
    return 2;
  }
  const db = openFencedDb(dbPath);
  try {
    const applied = await runMigrations({
      db,
      key,
      token,
      beforeWrite: async () => {
        if (stallMs > 0) {
          console.log(`token ${token}: stalling ${stallMs} ms before writing (simulating a paused process)`);
          await new Promise((r) => setTimeout(r, stallMs));
        }
      },
    });
    console.log(`token ${token}: applied ${applied.length ? applied.join(", ") : "nothing (already up to date)"}`);
    return 0;
  } catch (e) {
    if (e instanceof StaleFenceError) {
      console.error(`token ${token}: REFUSED BY THE DATABASE. ${e.message}. Nothing was written.`);
      return 4;
    }
    throw e;
  } finally {
    db.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2), process.env);
}
