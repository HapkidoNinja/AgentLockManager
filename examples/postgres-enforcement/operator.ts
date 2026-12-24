/// <reference types="node" />
// The operator process of the prototype (docs/guarantees.md): keeps the time mark, and ends agent transactions that are
// open for too long. Run it beside the database, under a login no agent has:
//
//   DATABASE_URL=postgres://... node examples/postgres-enforcement/operator.ts --id op1 --state /var/lib/alm/op1.json
//
// If it stops, protected writes are refused within a few seconds, and it is safe to start it again. It never reopens a
// database that was restored or promoted: a person does that, with alm.reopen().
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import pg from "pg";

export interface OperatorOptions {
  id: string;
  connect: pg.ClientConfig;
  /** Holds the last confirmed tick. Keep it off the database's disk, or a snapshot takes both back together. */
  stateFile: string;
  intervalMs?: number;
  log?: (line: string) => void;
}

/** A tick that takes longer is given up, and the session with it. Below M, and well below S. */
const TICK_LIMIT_MS = 1_000;

const reason = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function readSeq(file: string): number {
  try {
    return Number(JSON.parse(readFileSync(file, "utf8")).seq);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return 0;
    throw e;
  }
}

function writeSeq(file: string, seq: number): void {
  writeFileSync(`${file}.tmp`, JSON.stringify({ seq }));
  renameSync(`${file}.tmp`, file);
}

/** Runs until `signal` aborts. Throws when a person has to decide (`recovery_required`), and retries everything else. */
export async function runOperator(o: OperatorOptions, signal: AbortSignal): Promise<void> {
  const interval = o.intervalMs ?? 500;
  const log = o.log ?? (() => {});
  while (!signal.aborted) {
    // A tick that hangs is given up well within the time the mark may go without one.
    const client = new pg.Client({ ...o.connect, connectionTimeoutMillis: TICK_LIMIT_MS, query_timeout: TICK_LIMIT_MS, statement_timeout: TICK_LIMIT_MS });
    client.on("error", () => {}); // reported by the query that fails
    try {
      await client.connect();
      let last = performance.now();
      const start = await client.query("SELECT alm.operator_start($1, $2) AS seq", [o.id, readSeq(o.stateFile)]);
      if (performance.now() - last > TICK_LIMIT_MS) throw new Error("suspended while starting"); // as for a tick, below
      writeSeq(o.stateFile, Number(start.rows[0].seq));
      log("started");
      const { rows: limits } = await client.query("SELECT alm.weakened() AS w");
      if (limits[0].w) log(`WARNING: ${limits[0].w}`);
      while (!signal.aborted) {
        // From the start of one tick to the start of the next, on the monotonic clock: a slow tick is counted, never lost.
        const now = performance.now();
        const tick = await client.query("SELECT alm.tick($1, $2) AS seq", [o.id, now - last]);
        // This process was suspended somewhere inside the tick. The database may have read its clock after the pause, and
        // the next tick would count the pause again, so the mark would run ahead of the clock until every write is refused.
        // A new session counts from now, and its new epoch covers what was not counted.
        if (performance.now() - now > TICK_LIMIT_MS) throw new Error("suspended during a tick");
        last = now;
        writeSeq(o.stateFile, Number(tick.rows[0].seq));
        const { rows } = await client.query("SELECT alm.enforce_limit() AS ended");
        if (rows[0].ended) log(`ended ${rows[0].ended} session(s) over the transaction limit`);
        await new Promise((r) => setTimeout(r, Math.max(0, interval - (performance.now() - now))));
      }
    } catch (e) {
      if (reason(e).includes("recovery_required")) throw e;
      log(`retrying: ${reason(e)}`);
      await new Promise((r) => setTimeout(r, interval));
    } finally {
      await client.end().catch(() => {});
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const arg = (name: string) => (process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : undefined);
  const id = arg("--id");
  const stateFile = arg("--state");
  if (!id || !stateFile || !process.env.DATABASE_URL) {
    console.error("Usage: DATABASE_URL=... node operator.ts --id <id> --state <file>");
    process.exit(2);
  }
  const stop = new AbortController();
  for (const s of ["SIGINT", "SIGTERM"] as const) process.on(s, () => stop.abort());
  runOperator({ id, stateFile, connect: { connectionString: process.env.DATABASE_URL }, log: (l) => console.log(`${new Date().toISOString()} ${l}`) }, stop.signal).catch((e) => {
    console.error(`A person must check this database and call alm.reopen(): ${reason(e)}`);
    process.exitCode = 3;
  });
}
