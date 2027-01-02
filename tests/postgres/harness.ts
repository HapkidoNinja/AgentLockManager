/// <reference types="node" />
// Disposable PostgreSQL 16 servers for the enforcement prototype (docs/guarantees.md).
//
// Time is simulated: `alm.clock()` reads a table that only a test moves, and the time mark moves only when a test ticks. So
// no result here depends on how fast the machine is, and nothing sleeps to let a grant expire. Where one session must be
// waiting for another, the test asks PostgreSQL whether it is.
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chownSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { expect } from "vitest";
import { signGrant, type Grant } from "../../examples/postgres-enforcement/grant";
import { CoordinationEngine } from "../../src/core/engine";
import { signDecision } from "../../src/core/grants";
import { MemoryStore } from "../../src/core/store";
import type { Lease } from "../../src/core/types";
import { writeCheck } from "./report";

/** PostgreSQL's programs. */
export const BIN = process.env.ALM_PG_BIN ?? "/usr/lib/postgresql/16/bin";
if (!existsSync(join(BIN, "initdb"))) throw new Error(`No PostgreSQL server programs in ${BIN}. Install PostgreSQL 16, or set ALM_PG_BIN.`);

// PostgreSQL refuses to run as root, so a root shell (a container) runs it as the postgres user.
const account = process.getuid?.() === 0 ? { uid: Number(execFileSync("id", ["-u", "postgres"])), gid: Number(execFileSync("id", ["-g", "postgres"])) } : {};
const program = (name: string, args: string[]) => execFileSync(join(BIN, name), args, { ...account, cwd: "/", env: { ...process.env, LC_ALL: "C" }, stdio: ["ignore", "ignore", "pipe"] });

export const S = 5_000;
export const M = 2_000;
export const LIFE = 300_000;
/** Refused this long before its stated expiry: the time mark may be M old, and the clock S behind ALM's. */
export const MARGIN = S + M;
/** Simulated time starts here. Far from the real date, so that a check that reads the real clock by mistake fails. */
export const T0 = Date.parse("2030-01-01T00:00:00Z");

export const secret = randomBytes(32);

/** The epoch that `grant()` puts in, as an agent last read it. A grant made earlier keeps the one it has. */
let epoch = "";

export class Server {
  readonly socket: string;
  private readonly clients = new Set<pg.Client>();
  constructor(readonly root: string, readonly name: string) {
    this.socket = join(root, `s-${name}`);
    mkdirSync(this.socket, { recursive: true });
    if (account.uid !== undefined) chownSync(this.socket, account.uid, account.gid);
  }
  get data(): string {
    return join(this.root, `d-${this.name}`);
  }
  initdb(): void {
    program("initdb", ["-D", this.data, "-A", "trust", "-U", "postgres", "--no-sync"]);
  }
  start(extra = ""): void {
    // fsync stays on where a test pulls the plug; here nothing outlives the run.
    program("pg_ctl", ["-D", this.data, "-w", "-l", join(this.root, `${this.name}.log`), "-o", `-k ${this.socket} -c listen_addresses= -c fsync=off -c max_wal_senders=4 ${extra}`, "start"]);
  }
  /** `immediate` is a crash. */
  async stop(mode: "fast" | "immediate" = "fast"): Promise<void> {
    this.clients.clear();
    program("pg_ctl", ["-D", this.data, "-w", "-m", mode, "stop"]);
  }
  promote(): void {
    program("pg_ctl", ["-D", this.data, "-w", "promote"]);
  }
  basebackup(to: Server, standby: boolean): void {
    program("pg_basebackup", ["-h", this.socket, "-U", "postgres", "-D", to.data, "-c", "fast", ...(standby ? ["-R"] : [])]);
  }
  copyData(to: string, from = this.data): void {
    execFileSync("cp", ["-a", from, to]); // with owner and mode, which PostgreSQL checks
  }
  config(user = "postgres"): pg.ClientConfig {
    return { host: this.socket, user, database: "postgres" };
  }
  async connect(user = "postgres"): Promise<pg.Client> {
    const c = new pg.Client(this.config(user));
    c.on("error", () => {}); // a server that a test stops, or a session that it ends
    await c.connect();
    this.clients.add(c);
    return c;
  }
  async closeAll(): Promise<void> {
    for (const c of this.clients) await c.end().catch(() => {});
    this.clients.clear();
  }
  log(): string {
    return readFileSync(join(this.root, `${this.name}.log`), "utf8");
  }
}

/** A folder for servers, which the account that runs PostgreSQL may use. */
export const folder = (): string => {
  const root = mkdtempSync(join(tmpdir(), "almpg-"));
  if (account.uid !== undefined) chownSync(root, account.uid, account.gid);
  return root;
};

/** A server with the prototype installed, one protected table `accounts` under the key `backfill`, and two agents. */
export class World {
  admin!: pg.Client;
  op!: pg.Client;
  private seq = 0;
  private constructor(public server: Server) {}

  static async create(options: { simulated?: boolean } = {}): Promise<World> {
    const w = new World(new Server(folder(), "main"));
    w.server.initdb();
    w.server.start();
    w.admin = await w.server.connect();
    await w.admin.query(readFileSync("examples/postgres-enforcement/schema.sql", "utf8"));
    if (options.simulated !== false) {
      await w.admin.query(`CREATE TABLE public.test_clock (t timestamptz NOT NULL); INSERT INTO public.test_clock VALUES (to_timestamp(${T0 / 1000})); GRANT SELECT ON public.test_clock TO alm_owner;
        CREATE OR REPLACE FUNCTION alm.clock() RETURNS timestamptz LANGUAGE sql VOLATILE AS $$ SELECT t FROM public.test_clock $$`);
    }
    await w.admin.query(`CREATE ROLE agent_a LOGIN; CREATE ROLE agent_b LOGIN; CREATE ROLE outsider LOGIN; CREATE ROLE op LOGIN IN ROLE alm_operator;
      CREATE TABLE accounts (id int PRIMARY KEY, v text); INSERT INTO accounts VALUES (1, 'start');
      CREATE TABLE entries (seq bigserial, generation bigint);
      GRANT SELECT, INSERT, UPDATE, DELETE ON accounts, entries TO agent_a, agent_b, outsider; GRANT USAGE ON entries_seq_seq TO agent_a, agent_b;
      SELECT alm.setup('ws', 'db1'); SELECT alm.protect('accounts', 'backfill'); SELECT alm.protect('entries', 'backfill');
      SELECT alm.add_agent('agent_a', 'a'); SELECT alm.add_agent('agent_b', 'b'); SELECT alm.reopen('op1')`);
    await w.admin.query("INSERT INTO alm.signing_keys VALUES ('k1', $1)", [secret]);
    w.op = await w.server.connect("op");
    if (options.simulated !== false) await w.operatorStart();
    return w;
  }

  /** The same database on another server: a standby, or a restored copy. */
  async move(server: Server): Promise<void> {
    this.server = server;
    this.admin = await server.connect();
    this.op = await server.connect("op");
  }

  async destroy(): Promise<void> {
    // The servers first: a session that a failed test left waiting for a lock would never close.
    for (const name of ["main", "standby", "restored"]) {
      const data = join(this.server.root, `d-${name}`);
      if (existsSync(join(data, "postmaster.pid"))) program("pg_ctl", ["-D", data, "-w", "-m", "immediate", "stop"]);
    }
    await this.server.closeAll();
    rmSync(this.server.root, { recursive: true, force: true });
  }

  /** Sets the resource's clock. The time mark does not move. */
  async setClock(t: number): Promise<void> {
    await this.admin.query("UPDATE public.test_clock SET t = to_timestamp($1::float8 / 1000)", [t]);
  }
  /** What the operator process does, by hand: `elapsed` is what its own monotonic clock says. */
  async tick(elapsed: number): Promise<string> {
    return outcome(async () => {
      this.seq = Number((await this.op.query("SELECT alm.tick('op1', $1) AS seq", [elapsed])).rows[0].seq);
      return "ticked";
    });
  }
  get lastSeq(): number {
    return this.seq;
  }
  operatorStart(lastSeq = this.seq): Promise<string> {
    return outcome(async () => {
      this.seq = Number((await this.op.query("SELECT alm.operator_start('op1', $1) AS seq", [lastSeq])).rows[0].seq);
      await this.readEpoch();
      return "started";
    });
  }
  /** What an agent does before it asks ALM for a grant. */
  async readEpoch(): Promise<string> {
    return (epoch = (await this.admin.query("SELECT alm.epoch() AS e")).rows[0].e);
  }
  /** Time passes as it should: the clock is right, and the operator process keeps up. */
  async pass(to: number, from: number): Promise<void> {
    await this.setClock(to);
    await this.tick(to - from);
  }
  /** What a person does after a recovery or a wrong clock. The operator process then starts again, with what it remembers. */
  async reopen(): Promise<void> {
    await this.admin.query("SELECT alm.reopen('op1')");
    const started = await this.operatorStart();
    if (started !== "started") throw new Error(started);
  }
  /** The operator process dies: its session goes with it. */
  async killOperator(): Promise<void> {
    const pid = await pidOf(this.op);
    await this.op.end();
    await sessionGone(this, pid);
  }
  /** The operator process connects again, and starts. */
  async restartOperator(): Promise<void> {
    this.op = await this.server.connect("op");
    const started = await this.operatorStart();
    if (started !== "started") throw new Error(started);
  }
  /** Back to the start: the clock, the marks and the table. */
  async reset(): Promise<void> {
    await this.setClock(T0);
    await this.admin.query(`UPDATE alm.state SET time_mark = alm.clock(); UPDATE alm.operators SET time_mark = alm.clock();
      UPDATE alm.marks SET generation = 0, issued = '-infinity', entered_by = NULL, expires = NULL; DELETE FROM alm.ended_sessions; UPDATE alm.config SET max_transaction = '60 seconds';
      ALTER TABLE accounts DISABLE TRIGGER alm_guard; UPDATE accounts SET v = 'start'; ALTER TABLE accounts ENABLE ALWAYS TRIGGER alm_guard`);
  }
  async mark(): Promise<number> {
    return Number((await this.admin.query("SELECT generation FROM alm.marks WHERE key = 'backfill'")).rows[0].generation);
  }
  async value(): Promise<string> {
    return (await this.admin.query("SELECT v FROM accounts WHERE id = 1")).rows[0].v;
  }
}

export function grant(agent: "a" | "b", generation: number, over: Partial<Grant> & { life?: number; kid?: string; secret?: Buffer } = {}): string {
  const { life, kid, secret: other, ...fields } = over;
  const issued = fields.issued ?? T0;
  return signGrant({ workspace: "ws", resource: "db1", key: "backfill", agent, generation, issued, expires: issued + (life ?? LIFE), epoch, ...fields }, kid ?? "k1", other ?? secret);
}

/** The result, or why PostgreSQL refused: ALM's reason, or PostgreSQL's own message. */
export async function outcome<T>(run: () => Promise<T>): Promise<T | string> {
  try {
    return await run();
  } catch (e) {
    const { message } = e as Error;
    return message.startsWith("ALM ") ? message.slice(4) : message;
  }
}

/** One protected transaction: enter, write `v`, commit. */
export async function write(c: pg.Client, token: string | null, v: string): Promise<string> {
  const result = await outcome(async () => {
    await c.query("BEGIN");
    if (token !== null) await c.query("SELECT alm.enter($1)", [token]);
    await c.query("UPDATE accounts SET v = $1 WHERE id = 1", [v]);
    return (await c.query("COMMIT")).command === "COMMIT" ? "committed" : "rolled back";
  });
  if (result !== "committed") await c.query("ROLLBACK").catch(() => {});
  return result;
}

/** Enters without writing, which is how a new owner should begin. */
export async function enter(c: pg.Client, token: string): Promise<string> {
  const result = await outcome(async () => `entered ${(await c.query("SELECT alm.enter($1) AS g", [token])).rows[0].g}`);
  // PostgreSQL sends a refusal before it has undone the transaction, which holds the epoch's lock until then. An opening in
  // that instant ends the session, as it should. So wait until the session is ready again.
  if (!result.startsWith("entered")) await c.query("SELECT 1").catch(() => {});
  return result;
}

export const pidOf = async (c: pg.Client): Promise<number> => (await c.query("SELECT pg_backend_pid() AS p")).rows[0].p;

/** Asks until it is so. Only for things PostgreSQL does on its own time, such as a session noticing that it was ended. */
export async function until(what: string, test: () => Promise<boolean>, ms = 15_000): Promise<void> {
  const end = performance.now() + ms;
  while (!(await test())) {
    if (performance.now() > end) throw new Error(`Not within ${ms} ms: ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}
export const blockedBy = (w: World, waiter: number, holder: number): Promise<void> =>
  until("one session waits for the other", async () => (await w.admin.query("SELECT $2 = ANY (pg_blocking_pids($1)) AS b", [waiter, holder])).rows[0].b);
export const sessionGone = (w: World, pid: number): Promise<void> =>
  until("the session has ended", async () => (await w.admin.query("SELECT FROM pg_stat_activity WHERE pid = $1", [pid])).rowCount === 0);

/** Writes down what was expected and what happened, then asserts it. */
export function check(id: string, what: string, actual: unknown, expected: unknown): void {
  let ok = true;
  try {
    expect(actual, `${id} ${what}`).toEqual(expected);
  } catch (e) {
    ok = false;
    throw e;
  } finally {
    writeCheck({ id, what, expected, actual, ok });
  }
}

/**
 * ALM's own engine and signer beside a World, on the same simulated clock. The database gets the secret that ALM issued,
 * and loses the tests' own, so in these tests it accepts nothing that ALM did not sign.
 */
export class Alm {
  t = T0;
  readonly engine: CoordinationEngine;
  a!: string;
  b!: string;
  private n = 0;
  constructor(readonly w: World) {
    this.engine = new CoordinationEngine(new MemoryStore(), () => this.t, () => `id${++this.n}`);
  }
  static async create(w: World): Promise<Alm> {
    const alm = new Alm(w);
    alm.engine.defineResource({ key: "backfill", rank: 1 });
    alm.engine.defineResource({ key: "other", rank: 2 });
    alm.a = alm.engine.registerAgent("agent-a").id;
    alm.b = alm.engine.registerAgent("agent-b").id;
    await w.admin.query("UPDATE alm.agents SET agent_id = CASE role_name WHEN 'agent_a' THEN $1 ELSE $2 END", [alm.a, alm.b]);
    await w.admin.query("DELETE FROM alm.signing_keys");
    const { target, secret: issued } = alm.engine.defineGrantTarget({ resource: "db1", keys: ["backfill"] }, "ws");
    await alm.install(target.kid, issued!);
    return alm;
  }
  /** What a person does with the secret that ALM shows once. */
  async install(kid: string, issued: string): Promise<void> {
    await this.w.admin.query("INSERT INTO alm.signing_keys VALUES ($1, convert_to($2, 'UTF8'))", [kid, issued]);
  }
  claim(agentId: string, over: { key?: string; ttlMs?: number; mode?: "shared" | "exclusive" } = {}): Lease {
    const r = this.engine.claim({ agentId, key: "backfill", nonce: `n${++this.n}`, ...over });
    if (r.status !== "granted") throw new Error(r.status);
    return r.lease;
  }
  takeover(agentId: string, lease: Lease): Lease {
    const r = this.engine.takeover({ agentId, leaseId: lease.id, nonce: `n${++this.n}`, probeConfirmedFree: true });
    if (r.status !== "granted") throw new Error(`${r.status} ${"reason" in r ? r.reason : ""}`);
    return r.lease;
  }
  /** What an agent does: read the epoch, ask ALM. The grant, or why ALM refused. */
  async ask(agentId: string, lease: Lease, over: { epoch?: string } = {}): Promise<string> {
    const r = await signDecision(this.engine.decideGrant({ agentId, leaseId: lease.id, resource: "db1", epoch: over.epoch ?? (await this.w.readEpoch()) }));
    return r.status === "granted" ? r.grant : r.reason;
  }
  async advance(ms: number): Promise<void> {
    await this.w.pass(this.t + ms, this.t);
    this.t += ms;
  }
}
