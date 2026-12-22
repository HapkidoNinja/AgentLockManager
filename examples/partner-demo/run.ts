/// <reference types="node" />
// The partner demo (docs/partner-demo.md): five agent processes contend for one shared resource.
//   npm run demo:partner                 runs straight through and exits 0 only if every check passes
//   npm run demo:partner -- --present    pauses between the parts and shows the dashboard's address
//
// It starts its own copy of the service on this machine (wrangler dev, on 127.0.0.1) with a
// throwaway secret and an empty database in a temporary folder, and deletes both at the end. It
// calls no deployment, needs no account and reads no settings from .dev.vars.

import { fork, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { AlmClient, type ClaimResult, type FenceValidation, type Lease } from "../../src/client/client.ts";
import { meetsNodeRequirement, readLedger } from "../demo/lib.ts";
import { currentToken, openFencedDb } from "../fenced-migration/fenced-db.ts";
import type { Command } from "./agent.ts";
import { keyStats, parseDemoArgs, recovery, type Check } from "./lib.ts";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const WORKSPACE = "partner-demo";
const DB_KEY = "staging-db";
const NAMES = ["ana", "ben", "cleo", "dev", "eli"] as const;
type Name = (typeof NAMES)[number];
const JOBS = 4;

const color = process.stdout.isTTY && !process.env.NO_COLOR;
const paint = (code: string, text: string) => (color ? `\x1b[${code}m${text}\x1b[0m` : text);
const COLORS: Record<Name, string> = { ana: "36", ben: "33", cleo: "35", dev: "34", eli: "32" };
const out = (text = "") => void process.stdout.write(`${text}\n`);
const say = (who: Name, text: string) => out(`  ${paint(COLORS[who], who.padEnd(5))} ${text}`);
const note = (text: string) => out(`  ${text}`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ----- Agents: one process each -----

class Agent {
  readonly name: Name;
  readonly id: string;
  private readonly child: ChildProcess;
  private next = 0;
  private readonly waiting = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();

  constructor(name: Name, id: string, env: Record<string, string>) {
    this.name = name;
    this.id = id;
    this.child = fork(join(ROOT, "examples/partner-demo/agent.ts"), { env: { ...process.env, ...env }, execArgv: ["--disable-warning=ExperimentalWarning"] });
    this.child.on("message", (m: { id: number; ok?: unknown; error?: string }) => {
      const w = this.waiting.get(m.id);
      this.waiting.delete(m.id);
      if (m.error !== undefined) w?.reject(new Error(`${name}: ${m.error}`));
      else w?.resolve(m.ok);
    });
    this.child.on("exit", () => {
      for (const w of this.waiting.values()) w.reject(new Error(`${name}'s process ended`));
      this.waiting.clear();
    });
  }

  get pid() {
    return this.child.pid;
  }

  do<T>(command: Command): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const id = ++this.next;
      this.waiting.set(id, { resolve, reject });
      this.child.send({ id, command }, (e) => e && reject(e));
    });
  }

  /** SIGKILL (TerminateProcess on Windows): no handler runs, so nothing is released. */
  async crash(): Promise<void> {
    const gone = new Promise((r) => this.child.once("exit", r));
    this.child.kill("SIGKILL");
    await gone;
  }

  stop() {
    this.child.kill("SIGKILL");
  }
}

// ----- The service: a local Worker of our own -----

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.on("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address() as { port: number };
      s.close(() => resolve(port));
    });
  });
}

class Service {
  readonly url: string;
  private readonly child: ChildProcess;
  private log = "";
  private ended = false;

  constructor(port: number, dir: string, secret: string) {
    this.url = `http://127.0.0.1:${port}`;
    const envFile = join(dir, "service.env"); // given explicitly, so wrangler does not read .dev.vars
    writeFileSync(envFile, `API_TOKEN=${secret}\n`, { mode: 0o600 });
    const wrangler = join(dirname(createRequire(import.meta.url).resolve("wrangler/package.json")), "bin/wrangler.js");
    this.child = spawn(
      process.execPath,
      [wrangler, "dev", "--ip", "127.0.0.1", "--port", String(port), "--inspector-port", "0", "--persist-to", join(dir, "state"), "--env-file", envFile, "--show-interactive-dev-session=false"],
      // A process group of its own, so stop() can end wrangler and the runtime it starts.
      { cwd: ROOT, env: { ...process.env, WRANGLER_SEND_METRICS: "false" }, stdio: ["ignore", "pipe", "pipe"], detached: process.platform !== "win32" },
    );
    for (const s of [this.child.stdout, this.child.stderr]) s?.on("data", (d: Buffer) => (this.log = (this.log + d).slice(-8000)));
    this.child.on("exit", () => (this.ended = true));
  }

  async ready(timeoutMs = 90_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline && !this.ended) {
      const health = await fetch(`${this.url}/health`).then((r) => r.json() as Promise<{ secured?: boolean }>, () => undefined);
      if (health?.secured) return;
      await sleep(250);
    }
    throw new Error(`The local service did not start.\n${this.log}`);
  }

  async stop(): Promise<void> {
    if (this.ended || !this.child.pid) return;
    const gone = new Promise((r) => this.child.once("exit", r));
    if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(this.child.pid), "/T", "/F"], { stdio: "ignore" });
    else process.kill(-this.child.pid, "SIGTERM");
    await Promise.race([gone, sleep(5000)]);
  }
}

// ----- The demo -----

async function demo(present: boolean, port: number, dir: string, cleanup: (() => void | Promise<void>)[]): Promise<Check[]> {
  const checks: Check[] = [];
  const check = (ok: boolean, text: string) => {
    checks.push({ ok, text });
    out(`  ${ok ? paint("32", "PASS") : paint("31", "FAIL")}  ${text}`);
  };
  const rl = present && process.stdin.isTTY ? createInterface({ input: process.stdin, output: process.stdout }) : undefined;
  if (rl) {
    rl.on("SIGINT", () => process.kill(process.pid, "SIGINT"));
    cleanup.push(() => rl.close());
  }
  const part = async (title: string) => {
    if (rl) await rl.question(paint("2", "\n  [Enter] "));
    out(`\n${paint("1", title)}\n`);
  };

  out("Starting a private copy of the service on this machine...");
  const secret = randomBytes(32).toString("base64url");
  const service = new Service(port, dir, secret);
  cleanup.push(() => service.stop());
  await service.ready();

  const operator = new AlmClient({ baseUrl: service.url, workspace: WORKSPACE, token: secret });
  await operator.defineResource({ key: DB_KEY, rank: 10, description: "demo: the shared staging database" });
  const dbPath = join(dir, "staging.db");
  const db = openFencedDb(dbPath);
  cleanup.push(() => db.close());
  db.exec("PRAGMA busy_timeout = 5000; CREATE TABLE changes (n INTEGER NOT NULL); INSERT INTO changes VALUES (0)");
  const changes = () => (db.prepare("SELECT n FROM changes").get() as { n: number }).n;

  const agents = {} as Record<Name, Agent>;
  for (const name of NAMES) {
    const { id, token } = await operator.registerAgent({ name });
    agents[name] = new Agent(name, id, { ALM_URL: service.url, ALM_WORKSPACE: WORKSPACE, ALM_TOKEN: token, DEMO_DB: dbPath });
    cleanup.push(() => agents[name].stop());
  }
  const { ana, ben, cleo, dev, eli } = agents;
  const nameOf = (id: string | undefined) => NAMES.find((n) => agents[n].id === id) ?? id ?? "?";
  out(`Five agents are running, each its own process with its own token: ${NAMES.map((n) => paint(COLORS[n], n)).join(", ")}.`);
  if (rl) {
    const viewer = await operator.registerAgent({ name: "viewer" });
    out(`\nDashboard: ${service.url}/dashboard/${WORKSPACE}\nToken:     ${viewer.token}   (works only for this run, on this machine)`);
  }

  // 1. Acquisition and release
  await part("1. One agent holds, another is refused");
  const claim = (key: string, purpose: string, ttlMs = 60_000): Command => ({ cmd: "claim", key, ttlMs, purpose });
  const first = await ana.do<ClaimResult>(claim("path:src/", "refactor the API"));
  if (first.status !== "granted") throw new Error(`ana's first claim: ${first.status}`);
  say("ana", `claims the folder src/          granted, token ${first.lease.fencingToken}`);
  const refused = await ben.do<ClaimResult>(claim("path:src/app.ts", "fix a typo"));
  const holder = refused.status === "conflict" ? refused.holders[0] : undefined;
  say("ben", `claims the file src/app.ts      ${refused.status}${holder ? `: ${nameOf(holder.agentId)} holds ${holder.key}` : ""}`);
  await ana.do({ cmd: "release" });
  say("ana", "releases src/");
  const second = await ben.do<ClaimResult>(claim("path:src/app.ts", "fix a typo"));
  say("ben", `claims src/app.ts again         ${second.status}${second.status === "granted" ? `, token ${second.lease.fencingToken}` : ""}`);
  await ben.do({ cmd: "release" });
  out();
  check(holder?.agentId === ana.id && second.status === "granted", "The second agent was refused, told who held it, and granted after the release.");

  // 2. Contention
  await part("2. Five agents change one staging database at once");
  const total = NAMES.length * JOBS;
  const everyone = (key?: string) => Promise.all(NAMES.map((n) => agents[n].do({ cmd: "jobs", count: JOBS, key })));
  note(`Each agent makes ${JOBS} changes: read the database, work for a moment, write back. ${total} changes in all.`);
  await everyone();
  const without = changes();
  note(`Without the service:  ${without} of ${total} changes survive. ${total - without} were silently overwritten.`);
  db.exec("UPDATE changes SET n = 0");
  await everyone(DB_KEY);
  const withService = changes();
  const contended = keyStats(await readLedger(operator), DB_KEY);
  note(`With the service:     ${withService} of ${total} changes survive.`);
  note(`The ledger shows ${contended.granted} grants, ${contended.refused} refused attempts and ${contended.released} releases.`);
  out();
  check(without < total, "Uncoordinated agents lost work.");
  check(withService === total && contended.refused > 0, "Coordinated agents contended for the same lock and lost nothing.");

  // 3. Expiration and failure recovery
  await part("3. An agent crashes while holding the lock");
  const ttlMs = 5000;
  const held = await cleo.do<Lease>({ cmd: "hold", key: DB_KEY, ttlMs, purpose: "long staging job" });
  say("cleo", `holds the database, token ${held.fencingToken}. Its lease lasts ${ttlMs / 1000} s unless its heartbeats renew it`);
  await sleep(ttlMs + 2000);
  const alive = await dev.do<ClaimResult>(claim(DB_KEY, "next staging job"));
  say("dev", `claims it ${(ttlMs + 2000) / 1000} s later: ${alive.status}, because cleo is alive and still renewing`);
  await cleo.crash();
  const crashedAt = Date.now();
  say("cleo", paint("31", `KILLED (process ${cleo.pid}). Nothing was released`));
  await dev.do({ cmd: "jobs", count: 1, key: DB_KEY });
  const waited = (Date.now() - crashedAt) / 1000;
  const recovered = recovery(await readLedger(operator), held.id);
  say("dev", `keeps asking, and finishes its own change ${waited.toFixed(1)} s after the crash${recovered ? `, token ${recovered.regrant.fencingToken}` : ""}`);
  out();
  check(alive.status === "conflict", "Heartbeats kept a working agent's lease alive past its expiry time.");
  check(
    recovered?.regrant.agentId === dev.id && (recovered.regrant.fencingToken ?? 0) > held.fencingToken && changes() === total + 1,
    "The crashed agent's lease expired by itself, and another agent took over the work. Nobody cleaned up.",
  );

  // 4. Fencing
  await part("4. A paused agent wakes up and writes late");
  const stale = await eli.do<ClaimResult>(claim(DB_KEY, "change before a long pause", 2000));
  if (stale.status !== "granted") throw new Error(`eli's claim: ${stale.status}`);
  say("eli", `gets the lock, token ${stale.lease.fencingToken}, then freezes. No heartbeats`);
  await ana.do({ cmd: "jobs", count: 1, key: DB_KEY });
  const newest = currentToken(db, DB_KEY);
  say("ana", `waits for the lease to expire, gets token ${newest} and writes`);
  const beforeLate = changes();
  const late = await eli.do<{ written: boolean; message?: string; service?: FenceValidation }>({ cmd: "write", key: DB_KEY });
  say("eli", `wakes up, still believes it holds the lock, and writes: ${late.written ? "written" : paint("31", "REFUSED BY THE DATABASE")}`);
  if (late.message) note(`      ${late.message}`);
  out();
  check(newest > stale.lease.fencingToken && !late.written && changes() === beforeLate, "The database compared tokens inside its own write and refused the late one.");
  check(late.service?.valid === false, "Asked directly, the service also says the old token is no longer valid.");

  // The whole run
  await part("The whole run, read back from the service's ledger");
  const events = await readLedger(operator);
  const s = keyStats(events, DB_KEY);
  const response = await fetch(`${service.url}/v1/workspaces/${WORKSPACE}/verify`, { headers: { authorization: `Bearer ${secret}` } });
  const verify = (await response.json()) as { ok?: boolean };
  note(`${s.granted} grants on the database: ${s.released} released, ${s.expired} expired. ${s.refused} refused attempts.`);
  out();
  check(s.overlaps === 0, "At no point did two agents hold the database.");
  check(s.tokensRise, "Every grant carried a higher token than the one before.");
  check(verify.ok === true, "The service's own invariant check found nothing wrong.");
  if (rl) await rl.question(paint("2", "\n  [Enter] stops the service and deletes everything "));
  return checks;
}

async function main(): Promise<number> {
  if (!meetsNodeRequirement(process.version)) {
    console.error(`This demo needs Node 22.18 or newer. This is ${process.version}.`);
    return 2;
  }
  let args: ReturnType<typeof parseDemoArgs>;
  try {
    args = parseDemoArgs(process.argv.slice(2));
  } catch (e) {
    console.error((e as Error).message);
    return 2;
  }
  const dir = mkdtempSync(join(tmpdir(), "alm-partner-demo-"));
  const cleanup: (() => void | Promise<void>)[] = [];
  let cleaned: Promise<void> | undefined;
  const clean = () =>
    (cleaned ??= (async () => {
      for (const step of cleanup.reverse()) await step();
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); // Windows frees files late
    })());
  for (const sig of ["SIGINT", "SIGTERM"] as const) process.once(sig, () => void clean().finally(() => process.exit(130)));
  try {
    const checks = await demo(args.present, args.port ?? (await freePort()), dir, cleanup);
    const failed = checks.filter((c) => !c.ok).length;
    out(failed ? `\n${failed} of ${checks.length} checks FAILED.` : `\nAll ${checks.length} checks passed.`);
    return failed ? 1 : 0;
  } finally {
    await clean();
  }
}

try {
  process.exitCode = await main();
} catch (e) {
  console.error(`The demo stopped: ${e instanceof Error ? e.message : String(e)}`);
  process.exitCode = 1;
}
