/// <reference types="node" />
// The stale-agent demo (docs/stale-agent-demo.md): an agent freezes, loses its ownership, wakes up and writes. Twice: first
// into a PostgreSQL that knows nothing of ALM, then into one that checks ALM's signed grants.
//
//   npm run demo:stale-agent                 about 65 seconds, paced for watching
//   npm run demo:stale-agent -- --present    waits for Enter between the parts
//   npm run demo:stale-agent -- --fast       no pauses, for CI
//
// This file starts things, freezes and thaws Agent A with the operating system's own signals, and reads what happened. It
// never tells an agent that its lease is over, and never decides whether a write is accepted. It exits 0 only if every check
// passed.

import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { createInterface as createPrompt } from "node:readline/promises";
import pg from "pg";
import { AlmClient } from "../../src/client/client.ts";
import { DEFAULT_CONFIG } from "../../src/core/types.ts";
import { meetsNodeRequirement } from "../demo/lib.ts";
import { freePort, out, paint, removeFolder, ROOT, Service, sleep, type Cleanup } from "../partner-demo/local-service.ts";
import { DEMO_HEARTBEAT_MS, KEY, ledgerLines, NOTES_KEY, parseArgs, redact, verdict, type AgentEvent, type Args, type Check, type EnforcedRun, type EventOf, type Row, type Run, type WriteResult } from "./lib.ts";
import { startPostgres, type Postgres } from "./postgres.ts";

const HERE = join(ROOT, "examples/stale-agent");
const DEMO_TIMEOUT = `${(DEMO_HEARTBEAT_MS * DEFAULT_CONFIG.staleFactor) / 1000} seconds`;
const NORMAL_TIMEOUT = `${(DEFAULT_CONFIG.heartbeatIntervalMs * DEFAULT_CONFIG.staleFactor) / 60_000} minutes`;

const bold = (s: string) => paint("1", s);
const dim = (s: string) => paint("2", s);
const red = (s: string) => paint("1;31", s);
const green = (s: string) => paint("1;32", s);
const COLORS: Record<string, string> = { "Agent A": "33", "Agent B": "36", PostgreSQL: "35", ALM: "34" };
const bar = (text: string) => out(paint("1;30;43", ` ${text.padEnd(97)} `));

let started = 0;
const line = (who: string, text: string) => out(`  ${dim(`${((Date.now() - started) / 1000).toFixed(1).padStart(5)}s`)}  ${paint(COLORS[who] ?? "0", who.padEnd(11))} ${text}`);
const more = (text: string) => out(`${" ".repeat(22)}${text}`);

// ----- The agents -----

class Agent {
  readonly name: string;
  readonly events: AgentEvent[] = [];
  private readonly child: ChildProcess;
  private readonly waiting = new Set<() => void>();
  private ended = false;

  constructor(name: string, role: string, env: Record<string, string>) {
    this.name = name;
    this.child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", join(HERE, "agent.ts"), role], { env: { ...process.env, ...env }, stdio: ["pipe", "pipe", "inherit"] });
    this.child.stdin!.on("error", () => {});
    createInterface({ input: this.child.stdout! }).on("line", (l) => {
      this.events.push(JSON.parse(l) as AgentEvent);
      this.wake();
    });
    this.child.on("exit", () => {
      this.ended = true;
      this.wake();
    });
  }
  private wake() {
    for (const w of [...this.waiting]) w();
  }
  get pid() {
    return this.child.pid!;
  }

  /** The nth thing of this type that the agent says. */
  async said<T extends AgentEvent["type"]>(type: T, nth = 0, ms = 30_000): Promise<EventOf<T>> {
    const deadline = Date.now() + ms;
    for (;;) {
      const error = this.events.find((e) => e.type === "error");
      if (error) throw new Error(`${this.name}: ${(error as EventOf<"error">).message}`);
      const found = this.events.filter((e) => e.type === type)[nth];
      if (found) return found as EventOf<T>;
      if (this.ended) throw new Error(`${this.name} ended before it said '${type}'`);
      if (Date.now() > deadline) throw new Error(`${this.name} did not say '${type}' within ${ms / 1000} s`);
      await new Promise<void>((resolve) => {
        const done = () => (clearTimeout(timer), this.waiting.delete(done), resolve());
        const timer = setTimeout(done, 1_000);
        this.waiting.add(done);
      });
    }
  }

  /** SIGSTOP: the operating system runs nothing of this process until SIGCONT. It cannot refuse, or notice. */
  async freeze(): Promise<boolean> {
    this.child.kill("SIGSTOP");
    for (let i = 0; i < 50; i++) {
      if (this.state().startsWith("T")) return true;
      await sleep(20);
    }
    return false;
  }
  thaw(): void {
    this.child.kill("SIGCONT");
  }
  state(): string {
    return execFileSync("ps", ["-o", "state=", "-p", String(this.pid)], { encoding: "utf8" }).trim();
  }
  goOn(): void {
    this.child.stdin!.write("go on\n");
  }
  stop(): void {
    this.child.kill("SIGKILL"); // works on a stopped process too
  }
}

// ----- The stage: PostgreSQL, ALM, and what the audience sees -----

interface Stage {
  server: Postgres;
  service: Service;
  operatorToken: string;
  dir: string;
  cleanup: Cleanup;
  /** Time to read, or Enter with --present. */
  pause: (ms: number, enter?: boolean) => Promise<void>;
  fast: boolean;
}

const connect = async (url: string): Promise<pg.Client> => {
  const c = new pg.Client({ connectionString: url });
  c.on("error", () => {});
  await c.connect();
  return c;
};

/** A database with one table and two agents. With enforcement, also ALM's schema, its signing key and the operator process. */
async function prepare(s: Stage, name: "control" | "enforced") {
  const admin = new AlmClient({ baseUrl: s.service.url, workspace: name, token: s.operatorToken });
  await admin.defineResource({ key: KEY, rank: 1 });
  await admin.defineResource({ key: NOTES_KEY, rank: 2 });
  const a = await admin.registerAgent({ name: "Agent A" });
  const b = await admin.registerAgent({ name: "Agent B" });

  const root = await connect(s.server.url("postgres", s.server.password, "postgres"));
  await root.query(`CREATE DATABASE ${name}`);
  await root.end();
  const db = await connect(s.server.url("postgres", s.server.password, name));
  s.cleanup.push(() => db.end().catch(() => {}));
  const login = async (role: string) => {
    const password = randomBytes(16).toString("hex");
    await db.query(`CREATE ROLE ${role} LOGIN PASSWORD '${password}'`);
    return { role, url: s.server.url(role, password, name) };
  };
  const [la, lb] = [await login(`${name}_agent_a`), await login(`${name}_agent_b`)];
  await db.query(`CREATE TABLE production (version text NOT NULL, written_by text NOT NULL); INSERT INTO production VALUES ('v40', 'nobody');
    CREATE TABLE release_notes (body text NOT NULL); INSERT INTO release_notes VALUES ('');
    GRANT SELECT, UPDATE ON production, release_notes TO ${la.role}, ${lb.role}`);

  if (name === "enforced") {
    const { target, secret } = await admin.defineGrantTarget({ resource: "production-db", keys: [KEY, NOTES_KEY] });
    await db.query(readFileSync(join(ROOT, "examples/postgres-enforcement/schema.sql"), "utf8"));
    await db.query("SELECT alm.setup($1, $2)", [target.workspace, target.resource]);
    await db.query("SELECT alm.protect('production', $1), alm.protect('release_notes', $2)", [KEY, NOTES_KEY]);
    await db.query("INSERT INTO alm.signing_keys VALUES ($1, convert_to($2, 'UTF8'))", [target.kid, secret]);
    await db.query("SELECT alm.add_agent($1::name, $2), alm.add_agent($3::name, $4)", [la.role, a.id, lb.role, b.id]);
    await db.query("SELECT alm.reopen('op1')");
    const problems = (await db.query("SELECT * FROM alm.check_setup()")).rows;
    if (problems.length) throw new Error(`The database is not set up right: ${JSON.stringify(problems)}`);
    const op = await login("alm_op");
    await db.query(`GRANT alm_operator TO ${op.role}`);
    const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", join(ROOT, "examples/postgres-enforcement/operator.ts"), "--id", "op1", "--state", join(s.dir, "op1.json")], {
      env: { ...process.env, DATABASE_URL: op.url }, stdio: "ignore",
    });
    s.cleanup.push(() => void child.kill("SIGKILL"));
    for (let i = 0; !(await db.query("SELECT FROM alm.operators WHERE session IS NOT NULL")).rowCount; i++) {
      if (i > 100) throw new Error("The operator process did not start.");
      await sleep(100);
    }
  }
  const env = { ALM_URL: s.service.url, ALM_WORKSPACE: name, DEMO_ENFORCED: name === "enforced" ? "1" : "0" };
  const start = (who: "Agent A" | "Agent B") => {
    const [token, url, role] = who === "Agent A" ? [a.token, la.url, "first"] : [b.token, lb.url, "successor"];
    const agent = new Agent(who, role, { ...env, ALM_TOKEN: token, DATABASE_URL: url, DEMO_NAME: who });
    s.cleanup.push(() => agent.stop());
    return agent;
  };
  return { admin, db, start, ids: { a: a.id, b: b.id }, names: { [a.id]: "Agent A", [b.id]: "Agent B" }, production: async () => (await db.query("SELECT version, written_by FROM production")).rows[0] as Row, newest: async () => Number((await db.query("SELECT generation FROM alm.marks WHERE key = $1", [KEY])).rows[0].generation) };
}
type Prepared = Awaited<ReturnType<typeof prepare>>;

const REASONS: Record<string, string> = { superseded: "a newer generation has entered", expired: "the grant's time is over", no_grant: "this transaction shows no grant" };
function answer(r: WriteResult): string {
  if (r.accepted) return "ACCEPTED";
  const reason = r.message.replace(/^ALM /, "");
  return `REJECTED  ${r.code} "${r.message}"${REASONS[reason] ? `: ${REASONS[reason]}` : ""}`;
}
const left = (until: number, at: number) => `${Math.floor((until - at) / 60_000)} min ${Math.floor(((until - at) % 60_000) / 1000)} s`;

// ----- One run -----

async function play(s: Stage, p: Prepared, enforced: boolean) {
  started = Date.now();
  const a = p.start("Agent A");
  const ownerA = await a.said("owner");
  line("ALM", `makes Agent A the owner of production, ${bold(`generation ${ownerA.generation}`)}`);
  let grantA: EventOf<"grant"> | undefined;
  if (enforced) {
    grantA = await a.said("grant");
    line("ALM", `signs grant ${grantA.id} for Agent A: generation ${grantA.generation}, good for ${Math.round((grantA.expiresAt - grantA.issuedAt) / 60_000)} minutes`);
  }
  const firstWrite = await a.said("write");
  line("Agent A", `deploys v41${" ".repeat(19)}${firstWrite.result.accepted ? green("ACCEPTED") : red(answer(firstWrite.result))}`);
  await a.said("working");
  line("Agent A", "starts preparing v42. It is alive, and ALM has just confirmed it");
  await s.pause(1_200);

  const frozen = await a.freeze();
  line("Agent A", `${bold("FREEZES")}. Process ${a.pid} is ${frozen ? "stopped by the operating system" : "NOT STOPPED"}`);
  more(dim(`It keeps its database connection${enforced ? ", its password and its grant" : " and its password"}. It notices nothing.`));
  await s.pause(1_500);

  const b = p.start("Agent B");
  await b.said("waiting");
  line("Agent B", "asks for production. Refused: Agent A is the owner, and was there a moment ago");
  bar(`DEMO SETTING: Agent A counts as gone after ${DEMO_TIMEOUT} of silence. Normally: ${NORMAL_TIMEOUT}.`);
  const ownerB = await b.said("owner");
  line("ALM", `lets Agent B take over, ${bold(`generation ${ownerB.generation}`)}`);
  let entered: EventOf<"entered"> | undefined;
  if (enforced) {
    entered = await b.said("entered");
    line("PostgreSQL", `has checked Agent B's grant. Its newest generation is now ${bold(String(await p.newest()))}`);
  }
  const writeB = await b.said("write");
  line("Agent B", `deploys v43${" ".repeat(19)}${writeB.result.accepted ? green("ACCEPTED") : red(answer(writeB.result))}`);
  await s.pause(4_000, true);

  a.thaw();
  line("Agent A", `${bold("WAKES UP")}. Its v42 is ready, so it writes. Nobody has told it anything`);
  const late = await a.said("write", 1);
  const production = await p.production();
  if (late.result.accepted) {
    line("PostgreSQL", red(`ACCEPTED Agent A's v42`));
    line("Result", `${red(`Production went from v43 back to ${production.version}.`)} No error anywhere`);
  } else {
    line("PostgreSQL", green(answer(late.result)));
    line("Result", green(`Production still runs ${production.version}, by ${production.written_by}.`));
  }
  const run: Run = {
    a: { id: p.ids.a, owner: ownerA, first: firstWrite, late }, b: { id: p.ids.b, owner: ownerB, write: writeB },
    frozen, production, ledger: await p.admin.ledger(),
  };
  return { run, a, b, grantA, entered };
}

async function demo(args: Args, s: Stage): Promise<Check[]> {
  const [control, enforced] = [await prepare(s, "control"), await prepare(s, "enforced")];

  out(`\n${bold("1. WITHOUT ENFORCEMENT: ALM decides who the owner is, and the database does not ask")}\n`);
  const one = await play(s, control, false);
  out();
  more("ALM was right all along: Agent B is the owner. But ALM is not in the write path,");
  more("and Agent A last checked before it froze. Checking again would leave the same gap.");
  one.a.stop();
  one.b.stop();
  await s.pause(9_000, true);

  out(`\n${bold("2. WITH ENFORCEMENT: the same agents and the same freeze, and PostgreSQL checks ALM's grants")}\n`);
  const two = await play(s, enforced, true);
  const grants = { first: two.grantA!, late: await two.a.said("grant", 1) };
  out();
  more(`Agent A's grant had ${bold(left(grants.late.expiresAt, two.run.a.late.at))} left. It was not too old. It was ${bold("replaced")}.`);
  const from = `[${two.run.a.late.backendPid}]`;
  const log = s.server.log().split("\n").filter((l) => l.includes(from) && /ERROR|STATEMENT/.test(l));
  await s.pause(6_000, true);

  out(`\n${bold("3. THE EVIDENCE")}\n`);
  const row = (what: string, x: string, y: string, paintY = (t: string) => t, paintX = (t: string) => t) => out(`  ${what.padEnd(30)}${paintX(x.padEnd(26))}${paintY(y)}`);
  const short = (r: WriteResult) => (r.accepted ? "accepted" : `REJECTED: ${r.message.replace(/^ALM /, "")}`);
  const [x, y] = [one.run, two.run];
  row("", "Without enforcement", "With enforcement", bold, bold);
  row("Agent A's generation", String(x.a.owner.generation), String(y.a.owner.generation));
  row("Agent B's generation", String(x.b.owner.generation), String(y.b.owner.generation));
  row("Agent B's write, v43", short(x.b.write.result), short(y.b.write.result));
  row("Agent A's late write, v42", short(x.a.late.result), short(y.a.late.result), y.a.late.result.accepted ? red : green, x.a.late.result.accepted ? red : green);
  row("Production now runs", `${x.production.version}, by ${x.production.written_by}`, `${y.production.version}, by ${y.production.written_by}`, bold, bold);
  await s.pause(7_000);

  out(`\n  ${bold("ALM's ledger")} ${dim("(second run)")}`);
  for (const l of ledgerLines(y.ledger, enforced.names)) out(`    ${l}`);
  out(`\n  ${bold("PostgreSQL's own log")} ${dim("(second run, Agent A's session)")}`);
  for (const l of log) out(`    ${redact(l)}`);
  await s.pause(7_000, true);

  out(`\n  ${bold("Other reasons, from the same database")}`);
  two.a.goOn();
  two.b.goOn();
  const other = (what: string, r: string) => out(`    ${what.padEnd(48)} ${r}`);
  const noGrant = (await two.a.said("no_grant")).result;
  other("Agent A ignores that and sends a bare UPDATE", answer(noGrant));
  const askedAlm = (await two.a.said("asked_alm")).answer;
  other("Agent A asks ALM for a new grant", askedAlm === "not_owner" ? 'ALM: "not_owner"' : askedAlm);
  const expired = (await two.b.said("own_expired")).result;
  other("Agent B, still the owner, uses an old grant", answer(expired));

  const result: EnforcedRun = {
    ...y, grants, entered: two.entered!, log, production: await enforced.production(),
    mark: await enforced.newest(),
    others: { noGrant, expired, askedAlm },
  };
  await s.pause(4_000);
  out(`\n${bold("CHECKS")}\n`);
  const checks = verdict(x, result);
  for (const c of checks) out(`  ${c.ok ? green("PASS") : red("FAIL")}  ${c.text}`);
  out(`\n${bold("WHAT THIS SHOWS, AND WHAT IT DOES NOT")}\n`);
  out("  - It shows one kind of resource: tables in PostgreSQL 16, with a prototype that is not for production.");
  out("    Anything that does not check grants itself is as open as in part 1.");
  out("  - A grant cannot be called back. Agent A was stopped because Agent B had entered the database.");
  out("    Until a new owner enters, an old grant works until it expires.");
  out("  - Other limits, and how each is tested: docs/guarantees.md");
  return checks;
}

async function main(): Promise<number> {
  if (process.platform === "win32") {
    console.error("This demo stops a process with the operating system's signals, which Windows does not have. Run it in WSL 2.");
    return 2;
  }
  if (!meetsNodeRequirement(process.version)) {
    console.error(`This demo needs Node 22.18 or newer. This is ${process.version}.`);
    return 2;
  }
  let args: Args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (e) {
    console.error((e as Error).message);
    return 2;
  }
  const dir = mkdtempSync(join(tmpdir(), "alm-stale-agent-"));
  const cleanup: Stage["cleanup"] = [() => removeFolder(dir)];
  let cleaned: Promise<void> | undefined;
  const clean = () => (cleaned ??= (async () => {
    for (const step of cleanup.reverse()) await step();
  })());
  for (const sig of ["SIGINT", "SIGTERM"] as const) process.once(sig, () => void clean().finally(() => process.exit(130)));
  try {
    const prompt = args.present && process.stdin.isTTY ? createPrompt({ input: process.stdin, output: process.stdout }) : undefined;
    if (prompt) {
      prompt.on("SIGINT", () => process.kill(process.pid, "SIGINT"));
      cleanup.push(() => prompt.close());
    }
    const pause: Stage["pause"] = async (ms, enter) => {
      if (enter && prompt) await prompt.question(dim("  [Enter] "));
      else await sleep(args.fast ? Math.min(ms, 300) : ms);
    };
    out(`\n${bold("AN AGENT FREEZES, LOSES ITS OWNERSHIP, WAKES UP, AND WRITES. WHAT STOPS IT?")}\n`);
    out("  Two agents, each its own process with its own logins. ALM, running on this machine. A real PostgreSQL.\n");
    bar(`DEMO SETTING: ALM lets another agent take over after ${DEMO_TIMEOUT} of silence. Normally: ${NORMAL_TIMEOUT}.`);
    out(dim("\n  Starting ALM and PostgreSQL..."));
    const server = await startPostgres(cleanup, args.postgres);
    const operatorToken = randomBytes(32).toString("base64url");
    const service = new Service(await freePort(), dir, operatorToken, join(HERE, "wrangler.jsonc"));
    cleanup.push(() => service.stop());
    await service.ready();
    out(dim(`  Ready. PostgreSQL 16 ${server.what}.`));
    const checks = await demo(args, { server, service, operatorToken, dir, cleanup, pause, fast: args.fast });
    const failed = checks.filter((c) => !c.ok).length;
    out(failed ? red(`\n${failed} of ${checks.length} checks FAILED.`) : green(`\nAll ${checks.length} checks passed.`));
    return failed ? 1 : 0;
  } catch (e) {
    console.error(`The demo stopped: ${e instanceof Error ? e.message : String(e)}`);
    return 1;
  } finally {
    await clean();
  }
}

process.exitCode = await main();
