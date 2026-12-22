/// <reference types="node" />
// One agent of the contention demo: a process of its own, with its own token. contention.ts starts
// five and sends them commands over Node's IPC channel. Agents never talk to each other. All they
// share is the lock service and the "staging database", a SQLite file.

import { DatabaseSync } from "node:sqlite";
import { AlmClient, type Lease } from "../../src/client/client.ts";
import { fencedWrite, openFencedDb, StaleFenceError } from "../fenced-migration/fenced-db.ts";

export type Command =
  | { cmd: "claim"; key: string; ttlMs: number; purpose: string }
  | { cmd: "release" }
  | { cmd: "jobs"; count: number; key?: string }
  | { cmd: "hold"; key: string; ttlMs: number; purpose: string }
  | { cmd: "write"; key: string };

const { ALM_URL, ALM_WORKSPACE, ALM_TOKEN, DEMO_DB } = process.env;
if (!ALM_URL || !ALM_WORKSPACE || !ALM_TOKEN || !DEMO_DB || !process.send) {
  console.error("This is a helper process. Run `npm run demo:contention` instead.");
  process.exit(2);
}

const client = new AlmClient({ baseUrl: ALM_URL, workspace: ALM_WORKSPACE, token: ALM_TOKEN });
const db: DatabaseSync = openFencedDb(DEMO_DB);
db.exec("PRAGMA busy_timeout = 5000");
let lease: Lease | undefined;

const work = () => new Promise((r) => setTimeout(r, 40 + Math.random() * 60));
const read = () => (db.prepare("SELECT n FROM changes").get() as { n: number }).n;
const write = (n: number) => void db.prepare("UPDATE changes SET n = $n").run({ $n: n });

/** One change to the shared database: read it, work for a moment, write the result back. */
async function change(fence?: { key: string; token: number }): Promise<void> {
  const n = read();
  await work();
  if (fence) fencedWrite(db, fence.key, fence.token, () => write(n + 1));
  else write(n + 1);
}

async function run(c: Command): Promise<unknown> {
  switch (c.cmd) {
    case "claim": {
      const result = await client.claim(c.key, { ttlMs: c.ttlMs, purpose: c.purpose });
      if (result.status === "granted") lease = result.lease;
      return result;
    }
    case "release": {
      if (!lease) return false;
      const released = await client.release(lease.id);
      lease = undefined;
      return released;
    }
    case "jobs": {
      const { key } = c;
      for (let i = 0; i < c.count; i++) {
        if (key) {
          await client.withLease(key, (h) => change({ key, token: h.fencingToken }), { ttlMs: 10_000, waitMs: 120_000, pollMs: 150, purpose: "demo: staging change" });
        } else await change();
      }
      return c.count;
    }
    case "hold":
      // Heartbeats until this process is killed. Resolves the command as soon as the lease is granted.
      return new Promise((resolve, reject) => {
        client
          .withLease(c.key, (h) => {
            resolve(h.lease);
            return new Promise(() => {});
          }, { ttlMs: c.ttlMs, purpose: c.purpose })
          .catch(reject);
      });
    case "write": {
      // Writes under the lease claimed earlier, without asking the service whether it is still held.
      if (!lease) throw new Error("no lease was claimed");
      try {
        await change({ key: c.key, token: lease.fencingToken });
        return { written: true };
      } catch (e) {
        if (!(e instanceof StaleFenceError)) throw e;
        return { written: false, message: e.message, service: await client.fence(c.key, lease.fencingToken) };
      }
    }
  }
}

process.on("message", async ({ id, command }: { id: number; command: Command }) => {
  try {
    process.send?.({ id, ok: await run(command) });
  } catch (e) {
    process.send?.({ id, error: e instanceof Error ? e.message : String(e) });
  }
});
// The demo ended or died: do not outlive it.
process.on("disconnect", () => process.exit(0));
