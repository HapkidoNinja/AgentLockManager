/// <reference types="node" />
// One agent of the stale-agent demo: a process of its own, with its own ALM token and its own database login. run.ts starts
// two and reads what they print. It cannot tell them what to do, except to try the extra writes at the end.
//
//   first       claims production, deploys one version, then works on the next one for a few seconds and deploys that
//   successor   asks for production until ALM lets it take over, then deploys its own version
//
// The agent is honest but not careful: when its work is done it writes, without asking ALM again. Asking would not help. It
// could freeze just after the answer.

import { writeSync } from "node:fs";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import pg from "pg";
import { AlmClient, type Lease } from "../../src/client/client.ts";
import { DEMO_HEARTBEAT_MS, KEY, NOTES_KEY, type AgentEvent, type WriteResult } from "./lib.ts";

type Said = AgentEvent extends infer E ? (E extends AgentEvent ? Omit<E, "at"> & { at?: number } : never) : never;
/** Synchronous, so a line is out before the process can be frozen. */
const say = (e: Said) => void writeSync(1, `${JSON.stringify({ at: Date.now(), ...e })}\n`);

const { ALM_URL, ALM_WORKSPACE, ALM_TOKEN, DATABASE_URL, DEMO_NAME, DEMO_ENFORCED } = process.env;
if (!ALM_URL || !ALM_WORKSPACE || !ALM_TOKEN || !DATABASE_URL || !DEMO_NAME) {
  console.error("This is a helper process. Run `npm run demo:stale-agent` instead.");
  process.exit(2);
}
const enforced = DEMO_ENFORCED === "1";
const alm = new AlmClient({ baseUrl: ALM_URL, workspace: ALM_WORKSPACE, token: ALM_TOKEN });
const db = new pg.Client({ connectionString: DATABASE_URL });
db.on("error", () => {});

interface Grant {
  text: string;
  id: string;
  generation: number;
  issuedAt: number;
  expiresAt: number;
}

/** With enforcement on: reads the database's epoch and gets a signed grant from ALM. */
async function getGrant(lease: Lease): Promise<Grant> {
  const { epoch } = (await db.query("SELECT alm.epoch() AS epoch")).rows[0];
  const r = await alm.grant({ leaseId: lease.id, resource: "production-db", epoch });
  if (r.status !== "granted") throw new Error(`no grant: ${r.reason}`);
  return { text: r.grant, id: r.grant.split(".")[3].slice(0, 8), generation: r.fencingToken, issuedAt: r.issuedAt, expiresAt: r.expiresAt };
}

/**
 * One transaction, sent as one message: the grant and the write reach PostgreSQL together, and nothing on this side waits for
 * an answer in between. PostgreSQL decides. This only passes on what it said.
 */
async function transaction(grant: Grant | undefined, write?: string): Promise<WriteResult> {
  const enter = grant ? [`SELECT alm.enter(${db.escapeLiteral(grant.text)})`] : [];
  try {
    await db.query(["BEGIN", ...enter, ...(write ? [write] : []), "COMMIT"].join("; "));
    return { accepted: true };
  } catch (e) {
    await db.query("ROLLBACK").catch(() => {});
    const { code, message } = e as { code?: string; message: string };
    if (code === undefined) throw e; // not PostgreSQL's answer
    return { accepted: false, code, message };
  }
}

const update = (version: string) => `UPDATE production SET version = ${db.escapeLiteral(version)}, written_by = ${db.escapeLiteral(DEMO_NAME!)}`;
async function deploy(version: string, lease: Lease, grant?: Grant): Promise<void> {
  const at = Date.now();
  const result = await transaction(grant, update(version));
  const backendPid = (await db.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
  say({ type: "write", at, version, generation: lease.fencingToken, ...(grant ? { grantId: grant.id } : {}), backendPid, result });
}

const announce = ({ id, generation, issuedAt, expiresAt }: Grant) => say({ type: "grant", id, generation, issuedAt, expiresAt });

async function first(): Promise<void> {
  const claim = await alm.claim(KEY, { purpose: "deploy to production" });
  if (claim.status !== "granted") throw new Error(`claim: ${claim.status}`);
  const { lease } = claim;
  say({ type: "owner", generation: lease.fencingToken, how: "claim", leaseId: lease.id });
  const grant = enforced ? await getGrant(lease) : undefined;
  if (grant) announce(grant);
  await deploy("v41", lease, grant);

  // The next version takes a few seconds to build. The agent heartbeats meanwhile, and writes as soon as it is ready.
  await alm.heartbeat();
  say({ type: "working", version: "v42" });
  const ready = performance.now() + 5_000;
  for (;;) {
    await sleep(DEMO_HEARTBEAT_MS);
    // It is here that a frozen agent wakes up, and finds its work long finished.
    if (performance.now() >= ready) break;
    await alm.heartbeat();
  }
  if (grant) announce(grant);
  await deploy("v42", lease, grant);

  await command();
  if (!enforced) return;
  say({ type: "no_grant", result: await transaction(undefined, update("v42")) });
  say({ type: "asked_alm", answer: await getGrant(lease).then(() => "renewed", (e: Error) => e.message.replace("no grant: ", "")) });
}

/** The second signal a takeover needs: is anyone in the middle of a write? PostgreSQL's row lock says so. */
const nobodyIsWriting = () => db.query("SELECT 1 FROM production FOR UPDATE NOWAIT").then(() => true, () => false);

async function successor(): Promise<void> {
  const refused = await alm.claim(KEY, { purpose: "deploy to production" });
  if (refused.status !== "conflict") throw new Error(`claim: ${refused.status}`);
  say({ type: "waiting", reason: "conflict" });
  const held = (await alm.state()).leases.find((l) => l.key === KEY)!;
  let lease: Lease | undefined;
  while (!lease) {
    const r = await alm.takeover({ leaseId: held.id, probeConfirmedFree: await nobodyIsWriting() });
    if (r.status === "granted") lease = r.lease;
    else if (r.reason !== "heartbeat_fresh" && r.reason !== "probe_not_confirmed") throw new Error(`takeover: ${r.reason}`);
    else await sleep(1_000);
  }
  say({ type: "owner", generation: lease.fencingToken, how: "takeover", leaseId: lease.id });
  const beat = setInterval(() => void alm.heartbeat().catch(() => {}), DEMO_HEARTBEAT_MS);

  let short: Grant | undefined;
  if (enforced) {
    const grant = await getGrant(lease);
    announce(grant);
    // Before anything else, a new owner enters: from this commit on, the database refuses every older generation.
    const entered = await transaction(grant);
    if (!entered.accepted) throw new Error(entered.message);
    say({ type: "entered", generation: grant.generation });
    await deploy("v43", lease, grant);
    // For the end of the demo: a second key, held with a lease so short that its grant soon expires.
    const notes = await alm.claim(NOTES_KEY, { ttlMs: 10_000 });
    if (notes.status !== "granted") throw new Error(`claim: ${notes.status}`);
    short = await getGrant(notes.lease);
    const inTime = await transaction(short, "UPDATE release_notes SET body = 'v43: fixes checkout'");
    if (!inTime.accepted) throw new Error(inTime.message);
  } else await deploy("v43", lease);

  await command();
  if (short) {
    await sleep(Math.max(0, short.expiresAt + 100 - Date.now()));
    say({ type: "own_expired", result: await transaction(short, "UPDATE release_notes SET body = 'late'"), expiredAgoMs: Date.now() - short.expiresAt });
  }
  clearInterval(beat);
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
  say({ type: "error", message: e instanceof Error ? e.message : String(e) });
  process.exitCode = 1;
}
await db.end().catch(() => {});
lines.removeAllListeners("close");
process.stdin.destroy();
