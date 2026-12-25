/// <reference types="node" />
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, it, vi } from "vitest";
import { runOperator } from "../../examples/postgres-enforcement/operator";
import { check, enter, grant, LIFE, M, outcome, pidOf, sessionGone, T0, until, World, write } from "./harness";

// The transaction limit and the operator process (docs/guarantees.md, G2g, G2m, G2n, G6b, G6c).

const NO_TIMEOUTS = "SET idle_in_transaction_session_timeout = 0; SET statement_timeout = 0; SET lock_timeout = 0; SET idle_session_timeout = 0";
const ended = async (w: World) => (await w.admin.query("SELECT role_name, ended_by, reason, age > max_age AS over FROM alm.ended_sessions ORDER BY id")).rows;
const evict = (c: pg.Client, token: string) => outcome(async () => (await c.query("SELECT alm.evict($1) AS pid", [token])).rows[0].pid as number | null);

describe("the transaction limit, with the limit moved instead of waiting for it", () => {
  let w: World;
  let b: pg.Client;
  beforeAll(async () => {
    w = await World.create();
  });
  afterAll(() => w?.destroy());
  beforeEach(async () => {
    await w.reset();
    b = await w.server.connect("agent_b");
  });

  /** An agent that has entered, written and frozen, with every timeout of its own switched off. */
  const frozen = async (before = "") => {
    const c = await w.server.connect("agent_a");
    await c.query(NO_TIMEOUTS);
    await c.query("BEGIN");
    await c.query("SELECT alm.enter($1)", [grant("a", 1)]);
    await c.query("UPDATE accounts SET v = 'frozen' WHERE id = 1");
    if (before) await c.query(before);
    return { c, pid: await pidOf(c) };
  };
  const enforce = async () => (await w.op.query("SELECT alm.enforce_limit() AS n")).rows[0].n as number;

  it("ends an idle one and a running one, keeps nothing, lets the new owner in, and records why", async () => {
    for (const running of [false, true]) {
      await w.reset();
      const { c, pid } = await frozen();
      const query = running ? outcome(async () => c.query("SELECT pg_sleep(600)")) : undefined;
      if (running) await until("the statement is running", async () => (await w.admin.query("SELECT state = 'active' AND wait_event = 'PgSleep' AS r FROM pg_stat_activity WHERE pid = $1", [pid])).rows[0].r);
      const within = await enforce();
      await w.admin.query("UPDATE alm.config SET max_transaction = '0'");
      const over = await enforce();
      await sessionGone(w, pid);
      await query;
      check("G2g", `${running ? "Running" : "Idle"}, timeouts off: ended within the limit, over it, the new owner, what was kept, the record`, [within, over, await enter(b, grant("b", 2)), await w.value(), await ended(w)], [0, 1, "entered 2", "start", [{ role_name: "agent_a", ended_by: "op", reason: "transaction_limit", over: true }]]);
    }
  });

  it("leaves alone what is not an agent's open transaction", async () => {
    await w.admin.query("UPDATE alm.config SET max_transaction = '0'");
    const other = await w.server.connect("outsider");
    await other.query("BEGIN; SELECT 1");
    check("G2g", "An idle agent session without a transaction, and another role's transaction", await enforce(), 0);
    await other.query("ROLLBACK");
  });

  it("refuses new protected writes once the time mark is older than M", async () => {
    const a = await w.server.connect("agent_a");
    await w.setClock(T0 + M);
    check("G2n", "No tick for exactly M", await write(a, grant("a", 1), "ok"), "committed");
    await w.setClock(T0 + M + 1);
    check("G2n", "One millisecond more", await write(a, grant("a", 1), "x"), "time_mark_stale");
  });

  it("does not count time twice when two operator processes run", async () => {
    await w.admin.query("INSERT INTO alm.operators SELECT 'op2', time_mark, 0 FROM alm.state");
    await w.op.query("SELECT alm.operator_start('op2', 0)");
    await w.readEpoch();
    await w.setClock(T0 - 3_000); // so that only what the operators count moves the mark
    for (let i = 0; i < 4; i++) for (const id of ["op1", "op2"]) await w.op.query("SELECT alm.tick($1, 500)", [id]);
    const mark = (await w.admin.query("SELECT time_mark FROM alm.state")).rows[0].time_mark.getTime();
    await w.admin.query("DELETE FROM alm.operators WHERE id = 'op2'");
    check("G2n", "Two processes, 2 seconds each: how far the mark moved (ms)", mark - T0, 2_000);
  });

  describe("G6c without the operator process", () => {
    beforeEach(() => w.setClock(T0 + M + 1_000)); // nobody has ticked for longer than M

    it("lets the waiting owner end the session that blocks it, but only over the limit", async () => {
      const waiter = await w.server.connect("agent_b");
      await w.setClock(T0);
      const { pid } = await frozen();
      await w.setClock(T0 + M + 1_000);
      const newer = grant("b", 2);
      check("G6c", "The holder is within the limit", await evict(waiter, newer), "holder_within_limit");
      await w.admin.query("UPDATE alm.config SET max_transaction = '0'");
      check("G6c", "Over the limit: the session is ended", (await evict(waiter, newer)) === pid, true);
      await sessionGone(w, pid);
      check("G6c", "What was kept, and the record", [await w.value(), await ended(w)], ["start", [{ role_name: "agent_a", ended_by: "agent_b", reason: "evicted_by_new_owner", over: true }]]);
      check("G6c", "The server's own log has it too", w.server.log().includes("for agent_b: evicted_by_new_owner"), true);
      check("G6c", "Writing still needs the operator process", await enter(waiter, newer), "time_mark_stale");
      check("G6c", "Nobody left to end", await evict(waiter, newer), null);
      await w.tick(M + 1_000);
      check("G6c", "The operator process is back: the new owner enters at once", await enter(waiter, newer), "entered 2");
    });

    it("works when the operator process is dead, not only silent", async () => {
      await w.setClock(T0);
      const { pid } = await frozen();
      await w.killOperator();
      await w.admin.query("UPDATE alm.config SET max_transaction = '0'");
      const newer = grant("b", 2);
      check("G6c", "Dead operator process: the waiting owner ends the session", (await evict(b, newer)) === pid, true);
      await sessionGone(w, pid);
      check("G6c", "Dead operator process: but it cannot write yet", await enter(b, newer), "operator_absent");
      await w.restartOperator();
      await w.tick(0);
      check("G6c", "The operator process is back: the new owner, with a renewed grant", [await enter(b, newer), await enter(b, grant("b", 2))], ["issued_before_recovery", "entered 2"]);
    });

    it("cannot be hidden from with savepoints", async () => {
      await w.setClock(T0);
      const { pid } = await frozen("SAVEPOINT s1; UPDATE accounts SET v = 'more' WHERE id = 1; RELEASE s1; SAVEPOINT s2");
      await w.admin.query("UPDATE alm.config SET max_transaction = '0'");
      check("G6c", "ADVERSARY: the holder froze inside savepoints", (await evict(b, grant("b", 2))) === pid, true);
      await sessionGone(w, pid);
    });

    it("cannot be used against the rightful owner, or by anybody without a grant", async () => {
      await w.setClock(T0);
      const c = await w.server.connect("agent_a");
      await enter(b, grant("b", 2));
      await b.query("BEGIN");
      await b.query("SELECT alm.enter($1)", [grant("b", 2)]);
      await w.admin.query("UPDATE alm.config SET max_transaction = '0'");
      check("G6c", "ADVERSARY: a superseded owner", await evict(c, grant("a", 1)), "superseded");
      check("G6c", "ADVERSARY: someone else's grant", await evict(c, grant("b", 3)), "wrong_agent");
      check("G6c", "ADVERSARY: an altered grant", await evict(c, `${grant("a", 3).slice(0, -1)}x`), "malformed_grant");
      check("G6c", "ADVERSARY: an expired grant", await evict(c, grant("a", 3, { issued: T0 - LIFE })), "expired");
      check("G6c", "The rightful owner is still there", (await b.query("COMMIT")).command, "COMMIT");
    });
  });
});

describe("the operator process itself, in real time", () => {
  let w: World;
  let state: string;
  let output = "";
  let running: ChildProcess | undefined;
  beforeAll(async () => {
    w = await World.create({ simulated: false });
    // A short skew keeps the pause after each start short. The limits' defaults are tested above.
    await w.admin.query("UPDATE alm.config SET max_transaction = '2 seconds', skew = '2 seconds', weaker_because = 'shorter waits in this test'");
    state = mkdtempSync(join(tmpdir(), "almop-"));
  });
  afterAll(async () => {
    running?.kill("SIGKILL");
    await w?.destroy();
    if (state) rmSync(state, { recursive: true, force: true });
  });

  const start = async () => {
    output = "";
    const p = (running = spawn(process.execPath, ["examples/postgres-enforcement/operator.ts", "--id", "op1", "--state", join(state, "op1.json")], {
      env: { ...process.env, DATABASE_URL: `postgres://op@localhost/postgres?host=${encodeURIComponent(w.server.socket)}` },
    }));
    for (const s of [p.stdout, p.stderr]) s.on("data", (d) => (output += d));
    await until("the operator process says something", async () => output !== "" || p.exitCode !== null);
    return p;
  };
  const fresh = (agent: "a" | "b", generation: number) => grant(agent, generation, { issued: Date.now() });
  const accepted = async (c: pg.Client, agent: "a" | "b", generation: number) => {
    let last = "";
    await until(`generation ${generation} may write`, async () => {
      await w.readEpoch();
      return (last = await enter(c, fresh(agent, generation))) === `entered ${generation}`;
    }).catch(async (e: Error) => {
      const { rows } = await w.admin.query("SELECT alm.clock() - time_mark AS behind FROM alm.state");
      throw new Error(`${e.message}. Last refusal: ${last}. ${JSON.stringify(rows[0])}. The operator process said:\n${output}`);
    });
  };

  it("ends a frozen transaction in time, and is safe to kill, to freeze and to start again", async () => {
    const [a, b] = [await w.server.connect("agent_a"), await w.server.connect("agent_b")];
    let p = await start();
    await until("it reports the limits", async () => output.includes("WARNING"));
    check("G5d", "The operator process says at each start that the limits are weaker than tested, and why", output.includes("WARNING: limits are weaker than tested") && output.includes("shorter waits in this test"), true);
    await accepted(a, "a", 1);

    await a.query(NO_TIMEOUTS);
    await a.query("BEGIN");
    await a.query("SELECT alm.enter($1)", [fresh("a", 1)]);
    await a.query("UPDATE accounts SET v = 'frozen' WHERE id = 1");
    const pid = await pidOf(a);
    // How an owner should wait: in short attempts. Time spent waiting for the row counts towards its own limit.
    const before = fresh("b", 2);
    await b.query("SET lock_timeout = '100ms'");
    const attempts: string[] = [];
    await until("the new owner enters", async () => {
      attempts.push(await enter(b, before));
      return attempts.at(-1) === "entered 2";
    });
    await sessionGone(w, pid);
    // The session ends first. The record of it is committed a moment later, with the operator's statement.
    let ended: { age: number; reason: string }[] = [];
    await until("the end is on record", async () => (ended = (await w.admin.query("SELECT extract(epoch FROM age)::float8 AS age, reason FROM alm.ended_sessions")).rows).length > 0);
    const [{ age, reason }] = ended;
    check("G2g", "Limit 2 s: ended after it, and within 5 s of it (real time)", { after: age > 2, within: age < 7, reason, value: await w.value() }, { after: true, within: true, reason: "transaction_limit", value: "start" });

    check("G6b", "The new owner, which was waiting in short attempts, enters", [...new Set(attempts)], ["canceling statement due to lock timeout", "entered 2"]);
    p.kill("SIGKILL");
    await until("writes are refused", async () => (await enter(b, before)) === "operator_absent");
    check("G2n", "Operator process killed: writes are refused at once, by its missing session", await write(b, before, "x"), "operator_absent");
    p = await start();
    check("G2n", "Started again: a grant from before", await enter(b, before), "issued_before_recovery");
    await accepted(b, "b", 2);

    p.kill("SIGSTOP");
    await until("writes are refused", async () => (await enter(b, fresh("b", 2))) === "time_mark_stale");
    p.kill("SIGCONT");
    await accepted(b, "b", 2);
    check("G2n", "Operator process frozen, then resumed: writes stop, and go on without help", await write(b, fresh("b", 2), "resumed"), "committed");

    p.kill("SIGKILL");
    await w.admin.query("UPDATE alm.operators SET seq = 1");
    p = await start();
    await until("it gives up", async () => p.exitCode !== null);
    check("G3g", "A database that remembers fewer ticks: the process stops and asks for a person", [p.exitCode, output.includes("alm.reopen()"), existsSync(join(state, "op1.json")) && JSON.parse(readFileSync(join(state, "op1.json"), "utf8")).seq > 1], [3, true, true]);

    await w.admin.query("SELECT alm.reopen('op1')");
    p = await start();
    await accepted(b, "b", 2);
    check("G3g", "The person reopens it: the same process, with the same memory, starts and stays", [p.exitCode, output.includes("started")], [null, true]);
  });

  it("does not count a suspension twice, whatever moment it comes at", async () => {
    // The worst moment is between reading the monotonic clock and sending the tick. Here the process is held there.
    const HELD = 3_500;
    let ticks = 0;
    const original = pg.Client.prototype.query as (...args: unknown[]) => unknown;
    const spy = vi.spyOn(pg.Client.prototype, "query").mockImplementation(function (this: pg.Client, ...args: unknown[]) {
      if (String(args[0]).includes("alm.tick") && ++ticks === 3) for (const end = performance.now() + HELD; performance.now() < end; );
      return original.apply(this, args);
    } as never);
    const stop = new AbortController();
    await w.admin.query("SELECT alm.reopen('op3')");
    const lines: string[] = [];
    const op = runOperator({ id: "op3", connect: w.server.config("op"), stateFile: join(state, "op3.json"), log: (l) => lines.push(l) }, stop.signal);
    try {
      await until("it ticks on after the suspension", async () => ticks >= 6);
      const ahead = (await w.admin.query("SELECT extract(epoch FROM time_mark - alm.clock())::float8 AS s FROM alm.state")).rows[0].s as number;
      check("G2n", `Operator process suspended ${HELD} ms inside a tick: the time mark stays within 1 s of the clock, so writes go on without a person`, ahead < 1, true);
      await accepted(await w.server.connect("agent_b"), "b", 3);
    } finally {
      stop.abort();
      await op;
      spy.mockRestore();
    }
  });

  it("keeps S and L where an agent cannot reach them", async () => {
    const a = await w.server.connect("agent_a");
    check("G2m", "Set the limits", await outcome(async () => (await a.query("UPDATE alm.config SET max_transaction = '1 day', skew = '1 day'")).command), "permission denied for table config");
    check("G2m", "Move the time mark", await outcome(async () => (await a.query("UPDATE alm.state SET time_mark = now() + interval '1 day'")).command), "permission denied for table state");
  });
});
