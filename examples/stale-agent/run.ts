/// <reference types="node" />
// The stale-agent demo (docs/stale-agent-demo.md): an agent freezes, loses its ownership, wakes up and writes. Twice: first
// into a PostgreSQL that does not check ALM's signed grants, then into one that does.
//
//   npm run demo:stale-agent                 about 70 seconds, paced for watching
//   npm run demo:stale-agent -- --present    waits for Enter between the parts
//   npm run demo:stale-agent -- --fast       no pauses, for CI
//
// This file starts things, freezes and thaws Agent A with the operating system's own signals, and reads what happened. It
// never tells an agent that its lease is over or which run this is, and never decides whether a write is accepted. Every
// generation, answer and reason it shows comes from ALM's ledger or from PostgreSQL's rows and log. It exits 0 only if every
// check passed.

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
import { DEMO_HEARTBEAT_MS, differences, generations, grantIn, KEY, landed, ledgerLines, messages, NOTES_KEY, parseArgs, redact, ROLE, verdict, writing, type AgentLine, type Args, type Check, type Message, type Row, type Run, type Step } from "./lib.ts";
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
  private readonly lines: AgentLine[] = [];
  private readonly child: ChildProcess;
  private readonly waiting = new Set<() => void>();
  private ended = false;

  constructor(name: string, role: string, env: Record<string, string>) {
    this.name = name;
    this.child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", join(HERE, "agent.ts"), role], { env: { ...process.env, ...env }, stdio: ["pipe", "pipe", "inherit"] });
    this.child.stdin!.on("error", () => {});
    createInterface({ input: this.child.stdout! }).on("line", (l) => {
      this.lines.push(JSON.parse(l) as AgentLine);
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

  /** Resolves when the agent has said that it is this far. */
  async reached(step: Step, ms = 30_000): Promise<void> {
    const deadline = Date.now() + ms;
    for (;;) {
      for (const l of this.lines) {
        if ("error" in l) throw new Error(`${this.name}: ${l.error}`);
        if (l.step === step) return;
      }
      if (this.ended) throw new Error(`${this.name} ended before '${step}'`);
      if (Date.now() > deadline) throw new Error(`${this.name} did not get to '${step}' within ${ms / 1000} s`);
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
}

const connect = async (url: string): Promise<pg.Client> => {
  const c = new pg.Client({ connectionString: url });
  c.on("error", () => {});
  await c.connect();
  return c;
};

/** Every table, function and trigger of a database, with its definition, owner and permissions. */
const DESCRIBE = `
  SELECT 'table ' || oid::regclass AS name, concat_ws(' ', relowner::regrole, relacl::text) AS is FROM pg_class WHERE relkind = 'r' AND relnamespace IN ('public'::regnamespace, 'alm'::regnamespace)
  UNION ALL SELECT 'function ' || oid::regprocedure, concat_ws(' ', proowner::regrole, proacl::text, prosrc) FROM pg_proc WHERE pronamespace IN ('public'::regnamespace, 'alm'::regnamespace)
  UNION ALL SELECT 'trigger ' || tgname || ' on ' || tgrelid::regclass, tgenabled::text || ' ' || pg_get_triggerdef(oid) FROM pg_trigger WHERE NOT tgisinternal OR tgname = 'alm_guard_commit'
  UNION ALL SELECT 'setting ' || setrole::regrole, setconfig::text FROM pg_db_role_setting WHERE setdatabase IN (0, (SELECT oid FROM pg_database WHERE datname = current_database()))`;

/** The control run's database: all the same, except that nothing looks at the grant. */
const REMOVE_CHECKS = `
  CREATE OR REPLACE FUNCTION alm.enter(token text) RETURNS bigint LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS 'SELECT 0::bigint';
  ALTER TABLE production DISABLE TRIGGER alm_guard;
  ALTER TABLE release_notes DISABLE TRIGGER alm_guard`;

/** The logins, and a database with the tables, the permissions and ALM's schema. Both runs get a copy of it. */
async function prepareServer(s: Stage): Promise<Record<string, string>> {
  const passwords: Record<string, string> = {};
  const root = await connect(s.server.url("postgres", s.server.password, "postgres"));
  for (const role of [ROLE.a, ROLE.b, "alm_op"]) {
    passwords[role] = randomBytes(16).toString("hex");
    await root.query(`CREATE ROLE ${role} LOGIN PASSWORD '${passwords[role]}'`);
  }
  // The server logs everything that the agents send.
  await root.query(`ALTER ROLE ${ROLE.a} SET log_statement = 'all'; ALTER ROLE ${ROLE.b} SET log_statement = 'all'`);
  await root.query("CREATE DATABASE original");
  const db = await connect(s.server.url("postgres", s.server.password, "original"));
  await db.query(`CREATE TABLE production (version text NOT NULL, written_by text NOT NULL); INSERT INTO production VALUES ('v40', 'nobody');
    CREATE TABLE release_notes (body text NOT NULL); INSERT INTO release_notes VALUES ('');
    GRANT SELECT, UPDATE ON production, release_notes TO ${ROLE.a}, ${ROLE.b}`);
  await db.query(readFileSync(join(ROOT, "examples/postgres-enforcement/schema.sql"), "utf8"));
  await db.query("GRANT alm_operator TO alm_op");
  await db.end();
  for (const name of ["control", "enforced"]) await root.query(`CREATE DATABASE ${name} TEMPLATE original`);
  await root.end();
  return passwords;
}

/** One run's workspace, agents and database. The last step of the control run's is to take ALM's checks out. */
async function prepare(s: Stage, passwords: Record<string, string>, name: "control" | "enforced") {
  const admin = new AlmClient({ baseUrl: s.service.url, workspace: name, token: s.operatorToken });
  await admin.defineResource({ key: KEY, rank: 1 });
  await admin.defineResource({ key: NOTES_KEY, rank: 2 });
  const a = await admin.registerAgent({ name: "Agent A" });
  const b = await admin.registerAgent({ name: "Agent B" });
  const { target, secret } = await admin.defineGrantTarget({ resource: "production-db", keys: [KEY, NOTES_KEY] });

  const db = await connect(s.server.url("postgres", s.server.password, name));
  s.cleanup.push(() => db.end().catch(() => {}));
  await db.query("SELECT alm.setup($1, $2)", [target.workspace, target.resource]);
  await db.query("SELECT alm.protect('production', $1), alm.protect('release_notes', $2)", [KEY, NOTES_KEY]);
  await db.query("INSERT INTO alm.signing_keys VALUES ($1, convert_to($2, 'UTF8'))", [target.kid, secret]);
  await db.query("SELECT alm.add_agent($1::name, $2), alm.add_agent($3::name, $4)", [ROLE.a, a.id, ROLE.b, b.id]);
  await db.query("SELECT alm.reopen('op1')");
  const problems = (await db.query("SELECT * FROM alm.check_setup()")).rows;
  if (problems.length) throw new Error(`The database is not set up right: ${JSON.stringify(problems)}`);
  const operator = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", join(ROOT, "examples/postgres-enforcement/operator.ts"), "--id", "op1", "--state", join(s.dir, `${name}.json`)], {
    env: { ...process.env, DATABASE_URL: s.server.url("alm_op", passwords.alm_op, name) }, stdio: "ignore",
  });
  s.cleanup.push(() => void operator.kill("SIGKILL"));
  for (let i = 0; !(await db.query("SELECT FROM alm.operators WHERE session IS NOT NULL")).rowCount; i++) {
    if (i > 100) throw new Error("The operator process did not start.");
    await sleep(100);
  }
  if (name === "control") await db.query(REMOVE_CHECKS);

  const start = (who: "Agent A" | "Agent B") => {
    const [token, login, role] = who === "Agent A" ? [a.token, ROLE.a, "first"] : [b.token, ROLE.b, "successor"];
    const agent = new Agent(who, role, { ALM_URL: s.service.url, ALM_WORKSPACE: name, ALM_TOKEN: token, DATABASE_URL: s.server.url(login, passwords[login], name) });
    s.cleanup.push(() => agent.stop());
    return agent;
  };
  return {
    admin, start, ids: { a: a.id, b: b.id }, names: { [a.id]: "Agent A", [b.id]: "Agent B" },
    describe: async () => Object.fromEntries((await db.query(DESCRIBE)).rows.map((r) => [r.name, r.is])) as Record<string, string>,
    production: async () => (await db.query("SELECT version, written_by FROM production")).rows[0] as Row,
    mark: async () => Number((await db.query("SELECT generation FROM alm.marks WHERE key = $1", [KEY])).rows[0].generation),
    sent: () => ({ a: messages(s.server.log(), ROLE.a, name), b: messages(s.server.log(), ROLE.b, name) }),
  };
}
type Prepared = Awaited<ReturnType<typeof prepare>>;

/** The nth message with this value, once PostgreSQL's log has it. If it was refused, the agent's ROLLBACK comes after the answer. */
async function logged(p: Prepared, who: "a" | "b", value: string, nth = 0): Promise<Message> {
  for (let i = 0; i < 100; i++) {
    const all = p.sent()[who];
    const m = writing(all, value)[nth];
    if (m && (m.error || all[all.indexOf(m) + 1]?.sql !== "ROLLBACK")) return m;
    await sleep(100);
  }
  throw new Error(`PostgreSQL's log has no message with ${value}.`);
}

const REASONS: Record<string, string> = { superseded: "a newer generation has entered", expired: "the grant's time is over", no_grant: "this transaction shows no grant" };
const short = (m: Message) => m.error!.message.replace(/^ALM /, "");
/** In PostgreSQL's words. */
const refusal = (m: Message) => (m.error ? `REJECTED  ${m.error.code} "${m.error.message}"${REASONS[short(m)] ? `: ${REASONS[short(m)]}` : ""}` : "not refused");
const left = (ms: number) => `${Math.floor(ms / 60_000)} min ${Math.floor((ms % 60_000) / 1000)} s`;
const pretty = (role: string) => (role === ROLE.a ? "Agent A" : role === ROLE.b ? "Agent B" : role);

// ----- One run -----

async function play(s: Stage, p: Prepared) {
  started = Date.now();
  const checks = (await p.describe())["trigger alm_guard on production"].startsWith("A");
  const wrote = async (who: "Agent A" | "Agent B", version: string, role: string) => {
    const row = await p.production();
    line(who, `sends its grant and deploys ${version}${" ".repeat(5)}${landed(row, version, role) ? green("ACCEPTED") : red("NOT THERE")}`);
    return row;
  };
  const a = p.start("Agent A");
  await a.reached("owner");
  const ledger = await p.admin.ledger();
  line("ALM", `makes Agent A the owner of production, ${bold(`generation ${ledger.find((e) => e.event === "claim_granted")?.fencingToken}`)}`);
  const life = Number(/life=(\d+)ms/.exec(ledger.find((e) => e.event === "grant_issued")?.detail ?? "")?.[1]);
  line("ALM", `signs a grant for Agent A, good for ${Math.round(life / 60_000)} minutes`);
  await a.reached("wrote");
  const v41 = await wrote("Agent A", "v41", ROLE.a);
  await a.reached("working");
  line("Agent A", "starts preparing v42. It is alive, and ALM has just confirmed it");
  await s.pause(1_200);

  const frozen = await a.freeze();
  line("Agent A", `${bold("FREEZES")}. Process ${a.pid} is ${frozen ? "stopped by the operating system" : "NOT STOPPED"}`);
  more(dim("It keeps its database connection, its password and its grant. It notices nothing."));
  await s.pause(1_500);

  const b = p.start("Agent B");
  await b.reached("waiting");
  line("Agent B", "asks for production. Refused: Agent A is the owner, and was there a moment ago");
  bar(`DEMO SETTING: Agent A counts as gone after ${DEMO_TIMEOUT} of silence. Normally: ${NORMAL_TIMEOUT}.`);
  await b.reached("owner");
  line("ALM", `lets Agent B take over, ${bold(`generation ${(await p.admin.ledger()).find((e) => e.event === "takeover")?.fencingToken}`)}, and signs a grant`);
  await b.reached("entered");
  if (checks) line("PostgreSQL", `checks Agent B's grant. The newest generation it has recorded is now ${bold(String(await p.mark()))}`);
  else line("PostgreSQL", "gets Agent B's grant, and does not check it");
  await b.reached("wrote");
  const v43 = await wrote("Agent B", "v43", ROLE.b);
  await b.reached("ready");
  await s.pause(4_000, true);

  a.thaw();
  line("Agent A", `${bold("WAKES UP")}. Its v42 is ready, so it writes. Nobody has told it anything`);
  await a.reached("wrote_late");
  const late = await logged(p, "a", "v42");
  const v42 = await p.production();
  if (late.error) line("PostgreSQL", green(refusal(late)));
  else line("PostgreSQL", landed(v42, "v42", ROLE.a) ? red("ACCEPTED Agent A's v42") : "did not refuse, and has no v42");
  if (v42.version === v43.version) line("Result", green(`Production still runs ${v42.version}, by ${pretty(v42.written_by)}.`));
  else line("Result", `${red(`Production went from ${v43.version} back to ${v42.version}.`)} No error anywhere`);
  await logged(p, "b", "v43: fixes checkout");
  const run: Run = { ids: p.ids, frozen, sent: p.sent(), after: { v41, v43, v42 }, mark: await p.mark(), ledger: await p.admin.ledger() };
  return { run, a, b, late };
}

async function demo(s: Stage): Promise<Check[]> {
  const passwords = await prepareServer(s);
  const control = await prepare(s, passwords, "control");
  const enforced = await prepare(s, passwords, "enforced");
  const differ = differences(await control.describe(), await enforced.describe());

  out(`\n${bold("1. WITHOUT ENFORCEMENT: PostgreSQL gets ALM's grants, and does not check them")}\n`);
  const one = await play(s, control);
  out();
  more("ALM was right all along: Agent B is the owner. But ALM is not in the write path,");
  more("and Agent A last checked before it froze. Checking again would leave the same gap.");
  one.a.stop();
  one.b.stop();
  await s.pause(9_000, true);

  out(`\n${bold("2. WITH ENFORCEMENT: the same agents doing the same things, and PostgreSQL checks the grants")}\n`);
  const two = await play(s, enforced);
  out();
  const grant = grantIn(two.late);
  if (two.late.error && grant) {
    more(`Agent A's grant had ${bold(left(grant.expires - two.late.at))} left. It was not too old. It was ${bold("replaced")}.`);
    more("Nobody can call a grant back. Agent B's arrival in this database is what ended it here.");
  }
  await s.pause(8_000, true);

  out(`\n${bold("3. THE EVIDENCE")} ${dim("(from ALM's ledger, and PostgreSQL's rows and log)")}\n`);
  const row = (what: string, x: string, y: string, paintY = (t: string) => t, paintX = (t: string) => t) => out(`  ${what.padEnd(38)}${paintX(x.padEnd(24))}${paintY(y)}`);
  const [x, y] = [one.run, two.run];
  const [gx, gy] = [generations(x), generations(y)];
  const has = (r: Row) => `${r.version}, by ${pretty(r.written_by)}`;
  const verdictOn = (m: Message, r: Row) => (m.error ? `REJECTED: ${short(m)}` : landed(r, "v42", ROLE.a) ? "accepted" : "not there");
  row("", "Without enforcement", "With enforcement", bold, bold);
  row("Generation ALM gave Agent A, Agent B", `${gx?.a}, ${gx?.b}`, `${gy?.a}, ${gy?.b}`);
  row("Newest generation PostgreSQL recorded", x.mark ? String(x.mark) : "none", String(y.mark));
  row("Production after Agent B's write", has(x.after.v43), has(y.after.v43));
  row("Agent A's late write, v42", verdictOn(one.late, x.after.v42), verdictOn(two.late, y.after.v42), two.late.error ? green : red, one.late.error ? green : red);
  row("Production at the end", has(x.after.v42), has(y.after.v42), bold, bold);
  out(`\n  The two databases differ only in: ${differ.join(", ")}`);
  await s.pause(8_000);

  out(`\n  ${bold("ALM's ledger")} ${dim("(second run)")}`);
  for (const l of ledgerLines(y.ledger, enforced.names)) out(`    ${l}`);
  out(`\n  ${bold("PostgreSQL's own log")} ${dim("(second run, Agent A's two deployments)")}`);
  for (const v of ["v41", "v42"]) for (const l of writing(y.sent.a, v)[0].lines) out(`    ${redact(l)}`);
  await s.pause(7_000, true);

  out(`\n  ${bold("Other reasons, from the same log and ledger")}`);
  two.a.goOn();
  two.b.goOn();
  const other = (what: string, r: string) => out(`    ${what.padEnd(48)} ${r}`);
  await two.a.reached("done");
  other("Agent A ignores that and sends a bare UPDATE", refusal(await logged(enforced, "a", "v42", 1)));
  const asked = (await enforced.admin.ledger()).filter((e) => e.agentId === enforced.ids.a && e.event.startsWith("grant_")).at(-1);
  other("Agent A asks ALM for a new grant", asked?.event === "grant_denied" ? `ALM: "${asked.detail?.split(":")[0]}"` : "ALM GAVE IT ONE");
  await two.b.reached("done");
  other("Agent B, still the owner, uses an old grant", refusal(await logged(enforced, "b", "late")));

  const result: Run = { ...y, sent: enforced.sent(), after: { ...y.after, v42: await enforced.production() }, mark: await enforced.mark(), ledger: await enforced.admin.ledger() };
  await s.pause(4_000);
  out(`\n${bold("CHECKS")}\n`);
  const checks = verdict(x, result, differ);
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
    out("  Two agents, each its own process with its own logins. ALM, running on this machine. A real PostgreSQL.");
    out("  It shows one kind of resource, tables in PostgreSQL 16, with a prototype that is not for production.\n");
    bar(`DEMO SETTING: ALM lets another agent take over after ${DEMO_TIMEOUT} of silence. Normally: ${NORMAL_TIMEOUT}.`);
    out(dim("\n  Starting ALM and PostgreSQL..."));
    const server = await startPostgres(cleanup, args.postgres);
    const operatorToken = randomBytes(32).toString("base64url");
    const service = new Service(await freePort(), dir, operatorToken, join(HERE, "wrangler.jsonc"));
    cleanup.push(() => service.stop());
    await service.ready();
    out(dim(`  Ready. PostgreSQL 16 ${server.what}.`));
    const checks = await demo({ server, service, operatorToken, dir, cleanup, pause });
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
