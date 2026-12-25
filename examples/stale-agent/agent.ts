/// <reference types="node" />
// One agent of the stale-agent demo: a process of its own, with its own ALM token and its own database login. run.ts starts
// two and reads what they print. It cannot tell them what to do, except to try the extra writes at the end.
//
//   first       claims production, deploys one version, then works on the next one for a few seconds and deploys that
//   successor   asks for production until ALM lets it take over, then deploys its own version
//
// The agent is honest but not careful: when its work is done it writes, without asking ALM again. Asking would not help. It
// could freeze just after the answer.
//
// It does not know which of the two runs it is in. It says how far it is, and never how a write went: run.ts reads that from
// PostgreSQL.

import { writeSync } from "node:fs";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import pg from "pg";
import { AlmClient, type Lease } from "../../src/client/client.ts";
import { DEMO_HEARTBEAT_MS, KEY, NOTES_KEY, type AgentLine, type Step } from "./lib.ts";

/** Synchronous, so a line is out before the process can be frozen. */
const print = (line: AgentLine) => void writeSync(1, `${JSON.stringify(line)}\n`);
const say = (step: Step) => print({ step });

const { ALM_URL, ALM_WORKSPACE, ALM_TOKEN, DATABASE_URL } = process.env;
if (!ALM_URL || !ALM_WORKSPACE || !ALM_TOKEN || !DATABASE_URL) {
  console.error("This is a helper process. Run `npm run demo:stale-agent` instead.");
  process.exit(2);
}
const alm = new AlmClient({ baseUrl: ALM_URL, workspace: ALM_WORKSPACE, token: ALM_TOKEN });
const db = new pg.Client({ connectionString: DATABASE_URL });
db.on("error", () => {});

interface Grant {
  text: string;
  expiresAt: number;
}

/** Reads the database's epoch and gets a signed grant from ALM. */
async function getGrant(lease: Lease): Promise<Grant> {
  const { epoch } = (await db.query("SELECT alm.epoch() AS epoch")).rows[0];
  const r = await alm.grant({ leaseId: lease.id, resource: "production-db", epoch });
  if (r.status !== "granted") throw new Error(`no grant: ${r.reason}`);
  return { text: r.grant, expiresAt: r.expiresAt };
}

/**
 * One transaction, sent as one message: the grant and the write reach PostgreSQL together, and nothing on this side waits for
 * an answer in between. PostgreSQL decides, and its log has the message and the decision.
 */
async function transaction(grant: Grant | undefined, write?: string): Promise<void> {
  const enter = grant ? [`SELECT alm.enter(${db.escapeLiteral(grant.text)})`] : [];
  try {
    await db.query(["BEGIN", ...enter, ...(write ? [write] : []), "COMMIT"].join("; "));
  } catch (e) {
    if ((e as { code?: string }).code === undefined) throw e; // not PostgreSQL's answer
    await db.query("ROLLBACK");
  }
}

/** `current_user`: the database fills in who is writing. */
const deploy = (version: string) => `UPDATE production SET version = ${db.escapeLiteral(version)}, written_by = current_user`;

async function first(): Promise<void> {
  const claim = await alm.claim(KEY, { purpose: "deploy to production" });
  if (claim.status !== "granted") throw new Error(`claim: ${claim.status}`);
  const { lease } = claim;
  const grant = await getGrant(lease);
  say("owner");
  await transaction(grant, deploy("v41"));
  say("wrote");

  // The next version takes a few seconds to build. The agent heartbeats meanwhile, and writes as soon as it is ready.
  await alm.heartbeat();
  say("working");
  const ready = performance.now() + 5_000;
  for (;;) {
    await sleep(DEMO_HEARTBEAT_MS);
    // It is here that a frozen agent wakes up, and finds its work long finished.
    if (performance.now() >= ready) break;
    await alm.heartbeat();
  }
  await transaction(grant, deploy("v42"));
  say("wrote_late");

  await command();
  await transaction(undefined, deploy("v42"));
  await getGrant(lease).catch(() => {}); // ALM's ledger has the answer
  say("done");
}

/** The second signal a takeover needs: is anyone in the middle of a write? PostgreSQL's row lock says so. */
const nobodyIsWriting = () => db.query("SELECT 1 FROM production FOR UPDATE NOWAIT").then(() => true, () => false);

async function successor(): Promise<void> {
  const refused = await alm.claim(KEY, { purpose: "deploy to production" });
  if (refused.status !== "conflict") throw new Error(`claim: ${refused.status}`);
  say("waiting");
  const held = (await alm.state()).leases.find((l) => l.key === KEY)!;
  let lease: Lease | undefined;
  while (!lease) {
    const r = await alm.takeover({ leaseId: held.id, probeConfirmedFree: await nobodyIsWriting() });
    if (r.status === "granted") lease = r.lease;
    else if (r.reason !== "heartbeat_fresh" && r.reason !== "probe_not_confirmed") throw new Error(`takeover: ${r.reason}`);
    else await sleep(1_000);
  }
  const beat = setInterval(() => void alm.heartbeat().catch(() => {}), DEMO_HEARTBEAT_MS);
  const grant = await getGrant(lease);
  say("owner");
  // Before anything else, a new owner enters: from this commit on, a database that checks refuses every older generation.
  await transaction(grant);
  say("entered");
  await transaction(grant, deploy("v43"));
  say("wrote");
  // For the end of the demo: a second key, held with a lease so short that its grant soon expires.
  const notes = await alm.claim(NOTES_KEY, { ttlMs: 10_000 });
  if (notes.status !== "granted") throw new Error(`claim: ${notes.status}`);
  const short = await getGrant(notes.lease);
  await transaction(short, "UPDATE release_notes SET body = 'v43: fixes checkout'");
  say("ready");

  await command();
  await sleep(Math.max(0, short.expiresAt + 100 - Date.now()));
  await transaction(short, "UPDATE release_notes SET body = 'late'");
  clearInterval(beat);
  say("done");
}

const lines = createInterface({ input: process.stdin });
const told = new Promise<void>((resolve) => lines.once("line", () => resolve()));
lines.once("close", () => process.exit(0)); // the demo ended or died: do not outlive it
/** The one thing run.ts can say: go on to the extra writes at the end. */
const command = () => told;

try {
  await db.connect();
  await (process.argv[2] === "successor" ? successor() : first());
} catch (e) {
  print({ error: e instanceof Error ? e.message : String(e) });
  process.exitCode = 1;
}
await db.end().catch(() => {});
lines.removeAllListeners("close");
process.stdin.destroy();
