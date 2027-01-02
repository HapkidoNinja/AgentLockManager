/// <reference types="node" />
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, it } from "vitest";
import { runOperator } from "../../examples/postgres-enforcement/operator";
import { blockedBy, check, enter, grant, outcome, pidOf, sessionGone, T0, until, World, write } from "./harness";
import { random } from "./random";

// G3k: the life of an epoch. It changes in the same transaction as the opening, one opening at a time, and no transaction
// commits under an epoch that has been replaced. What happens to old grants after a real recovery is in recovery.test.ts.

let w: World;
let a: pg.Client;
beforeAll(async () => {
  w = await World.create();
});
afterAll(() => w?.destroy());
beforeEach(async () => {
  await w.reopen(); // first: a test may have left the resource without an operator process, and the reset writes to it
  await w.reset();
  a = await w.server.connect("agent_a");
});

const state = async () => (await w.admin.query("SELECT (SELECT array_agg(epoch) FROM alm.current_epoch) AS epochs, (SELECT array_agg(id ORDER BY id) FROM alm.operators) AS operators, started = pg_postmaster_start_time() AS open FROM alm.state")).rows[0] as { epochs: string[]; operators: string[]; open: boolean };
const OPENINGS = [["a person", "SELECT alm.reopen('op1')"], ["the operator process", "SELECT alm.operator_start('op1', 0)"]] as const;
const opener = (by: string) => w.server.connect(by === "a person" ? "postgres" : "op");

describe("G3k-1 an opening that does not finish changes nothing, or leaves the resource closed", () => {
  for (const [by, sql] of OPENINGS) {
    it(`by ${by}: abandoned, or cut short by a crash`, async () => {
      const before = await w.readEpoch();
      const old = grant("a", 1);
      await w.admin.query("UPDATE alm.operators SET seq = 0");
      const c = await opener(by);
      await c.query("BEGIN");
      await c.query(sql);
      check("G3k-1", `Opening by ${by}, not committed: others see the old epoch`, await w.readEpoch(), before);
      await c.query("ROLLBACK");
      check("G3k-1", "Rolled back: everything is as it was, and the old grant is good", [await w.readEpoch(), await write(a, old, "ok")], [before, "committed"]);

      await c.query("BEGIN");
      await c.query(sql);
      await w.server.stop("immediate");
      w.server.start();
      await w.move(w.server);
      a = await w.server.connect("agent_a");
      const s = await state();
      check("G3k-1", "The server crashes before the commit: the old epoch is back, and the resource is closed", [s.epochs, s.open, await write(a, old, "x"), await w.tick(0)], [[before], false, "instance_changed", "instance_changed"]);
      await w.operatorStart(0);
      check("G3k-1", "Opened: another epoch, and the old grant is out", [(await w.readEpoch()) !== before, await write(a, old, "x"), await write(a, grant("a", 1), "ok")], [true, "issued_before_recovery", "committed"]);
    });
  }
});

describe("G3k-2 openings at the same time", () => {
  it("happen one after the other, and leave one epoch", async () => {
    const names = ["op1", "op2", "op3", "op4"];
    const persons = await Promise.all(names.map(() => w.server.connect()));
    const processes = await Promise.all(names.map(() => w.server.connect("op")));
    const pids = await Promise.all([...persons, ...processes].map(pidOf));
    const everSeen = new Set<string>();
    let openings = 0;
    const wrong: unknown[] = [];
    for (let round = 0; round < 10; round++) {
      // Every opener waits at the same lock before any of them may go on.
      const gate = await w.server.connect();
      await gate.query("BEGIN; LOCK TABLE alm.operators");
      const open = async (c: pg.Client, sql: string) => {
        await c.query("BEGIN");
        const r = await outcome(async () => {
          await c.query(sql);
          return { epoch: (await c.query("SELECT epoch FROM alm.epoch() AS epoch")).rows[0].epoch as string };
        });
        await c.query(typeof r === "string" ? "ROLLBACK" : "COMMIT");
        return r;
      };
      await w.admin.query("GRANT EXECUTE ON FUNCTION alm.epoch() TO alm_operator"); // for this measurement only
      const all = [...persons.map((c, i) => open(c, `SELECT alm.reopen('${names[i]}')`)), ...processes.map((c, i) => open(c, `SELECT alm.operator_start('${names[i]}', 0)`))];
      await until("all of them wait", async () => (await w.admin.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE pid = ANY ($1) AND wait_event_type = 'Lock'", [pids])).rows[0].n === pids.length);
      await gate.query("COMMIT");
      const results = await Promise.all(all);
      await gate.end();
      const epochs = results.flatMap((r) => (typeof r === "string" ? [] : [r.epoch]));
      const s = await state();
      openings += epochs.length;
      for (const e of epochs) everSeen.add(e);
      // A process whose name a person has just removed is refused. Nothing else may go wrong, a deadlock least of all.
      const ok = epochs.length >= names.length && results.every((r) => typeof r !== "string" || r === "recovery_required") && s.epochs.length === 1 && epochs.includes(s.epochs[0]) && s.operators.length === 1;
      if (!ok) wrong.push({ results, s });
      // The one operator that is left can start, and only the epoch it makes is accepted.
      await w.server.connect("op").then((c) => c.query("SELECT alm.operator_start($1, 0)", [s.operators[0]]));
      const now = await w.readEpoch();
      for (const e of [...epochs, now]) {
        const r = await enter(a, grant("a", 1, { epoch: e }));
        if (r !== (e === now ? "entered 1" : "issued_before_recovery")) wrong.push({ e, r });
      }
      await w.reopen();
    }
    await w.admin.query("REVOKE EXECUTE ON FUNCTION alm.epoch() FROM alm_operator");
    check("G3k-2", "10 rounds of 4 people and 4 operator processes at once: rounds with a deadlock, a second epoch, or an old one accepted", wrong, []);
    check("G3k-2", `${openings} openings: every epoch is different`, everSeen.size, openings);
  });
});

describe("G3k-2 whoever holds the opening lock dies", () => {
  const DEATHS = {
    "its session is ended": async (c: pg.Client, pid: number) => void (await w.admin.query("SELECT pg_terminate_backend($1)", [pid])),
    "its client vanishes": async (c: pg.Client) => void (c as unknown as { connection: { stream: { destroy(): void } } }).connection.stream.destroy(),
  };
  for (const [by, sql] of OPENINGS) for (const [how, die] of Object.entries(DEATHS)) {
    it(`${by}: ${how}`, async () => {
      const before = await w.readEpoch();
      await w.admin.query("UPDATE alm.operators SET seq = 0");
      const holder = await opener(by);
      const holderPid = await pidOf(holder);
      await holder.query("BEGIN");
      await holder.query(sql);
      // A person and an operator process are already waiting for the lock.
      const [person, process] = [await opener("a person"), await opener("the operator process")];
      const [p1, p2] = [await pidOf(person), await pidOf(process)];
      const first = outcome(async () => (await person.query("SELECT alm.reopen('op1')")).command);
      await blockedBy(w, p1, holderPid);
      const second = outcome(async () => (await process.query("SELECT alm.operator_start('op1', 0)")).command);
      await blockedBy(w, p2, p1);
      check("G3k-2", `The holder (${by}) has not committed: the epoch others see`, await w.readEpoch(), before);
      await die(holder, holderPid);
      check("G3k-2", `The holder (${by}) dies because ${how}: both waiting openings go through, in order`, [await first, await second], ["SELECT", "SELECT"]);
      await sessionGone(w, holderPid);
      const s = await state();
      check("G3k-2", "One epoch, and a new one", [s.epochs.length, s.epochs[0] !== before, s.operators], [1, true, ["op1"]]);
      const now = await w.readEpoch();
      check("G3k-2", "The old grant, and one for the new epoch", [await write(a, grant("a", 1, { epoch: before }), "x"), await write(a, grant("a", 1, { epoch: now }), "ok")], ["issued_before_recovery", "committed"]);
    });
  }

  it("nobody else is waiting: the resource goes on as before, and can be opened", async () => {
    const before = await w.readEpoch();
    const old = grant("a", 1);
    const holder = await w.server.connect();
    const pid = await pidOf(holder);
    await holder.query("BEGIN");
    await holder.query("SELECT alm.reopen('op1')");
    await w.admin.query("SELECT pg_terminate_backend($1)", [pid]);
    await sessionGone(w, pid);
    check("G3k-2", "The epoch, the running operator process's tick, and a write", [(await w.readEpoch()) === before, await w.tick(0), await write(a, old, "ok")], [true, "ticked", "committed"]);
    check("G3k-2", "The next opening", [await w.operatorStart(), (await w.readEpoch()) !== before], ["started", true]);
  });
});

describe("G3k-3 an operator process from before", () => {
  it("cannot tick, or keep the resource open, until it starts again", async () => {
    const before = w.op;
    const old = grant("a", 1);
    await w.admin.query("SELECT alm.reopen('op1')");
    await w.readEpoch();
    check("G3k-3", "Reopened under a running operator process: its tick, an old grant, a new grant", [await w.tick(500), await write(a, old, "x"), await write(a, grant("a", 1), "x")], ["operator_replaced", "operator_absent", "operator_absent"]);
    await w.restartOperator();
    check("G3k-3", "Another process started under its name: the first one's tick", await outcome(async () => (await before.query("SELECT alm.tick('op1', 500) AS t")).rowCount), "operator_replaced");
    check("G3k-3", "An old grant, and a new one", [await write(a, old, "x"), await write(a, grant("a", 1), "ok")], ["issued_before_recovery", "committed"]);
  });

  it("starts again by itself, under the new epoch", async () => {
    const stop = new AbortController();
    const lines: string[] = [];
    const stateFile = join(w.server.root, "op9.json");
    await w.admin.query("SELECT alm.reopen('op9')");
    const running = runOperator({ id: "op9", connect: w.server.config("op"), stateFile, intervalMs: 50, log: (l) => lines.push(l) }, stop.signal);
    try {
      const starts = () => lines.filter((l) => l === "started").length;
      await until("it runs", async () => starts() === 1 && Number(JSON.parse(readFileSync(stateFile, "utf8")).seq) > 5);
      const first = await w.readEpoch();
      await w.admin.query("SELECT alm.reopen('op9')");
      await until("it has started again", async () => starts() === 2);
      check("G3k-3", "The real process, reopened under it: what it reports, and the epochs", [lines.some((l) => l.includes("operator_replaced")), (await w.readEpoch()) !== first], [true, true]);
    } finally {
      stop.abort();
      await running;
    }
  });
});

describe("G3k-3 an operator process that starts by itself", () => {
  it("has a fresh epoch before it can do anything useful", async () => {
    const before = await w.readEpoch();
    const old = grant("a", 1);
    await w.killOperator();
    w.op = await w.server.connect("op");
    check("G3k-3", "Connected, not started: its tick, and a write", [await w.tick(0), await write(a, old, "x")], ["operator_replaced", "operator_absent"]);
    await w.op.query("BEGIN");
    await w.op.query("SELECT alm.operator_start('op1', $1)", [w.lastSeq]);
    check("G3k-3", "Starting, not committed: the epoch others see", await w.readEpoch(), before);
    // This grant names the old epoch. The write waits for the start, then sees the new one, or finds no operator process.
    const waiting = write(a, old, "x");
    await w.op.query("COMMIT");
    const result = await waiting;
    check("G3k-3", "A write with the old epoch during the start", ["operator_absent", "issued_before_recovery"].includes(result), true);
    check("G3k-3", "Started: a new epoch, and only that one works", [(await w.readEpoch()) !== before, await write(a, old, "x"), await write(a, grant("a", 1), "ok")], [true, "issued_before_recovery", "committed"]);
  });
});

describe("G3k-3 the operator process's session is killed", () => {
  it("the process that comes back cannot go on with the previous epoch", async () => {
    const stop = new AbortController();
    const lines: string[] = [];
    await w.admin.query("SELECT alm.reopen('op8')");
    const session = async () => (await w.admin.query("SELECT session FROM alm.operators WHERE id = 'op8'")).rows[0].session as number | null;
    const starts = () => lines.filter((l) => l === "started").length;
    const running = runOperator({ id: "op8", connect: w.server.config("op"), stateFile: join(w.server.root, "op8.json"), intervalMs: 50, log: (l) => lines.push(l) }, stop.signal);
    try {
      await until("it runs", async () => starts() === 1);
      const epoch = await w.readEpoch();
      const old = grant("a", 1);
      const pid = (await session())!;
      check("G3k-3", "Before: a write under the epoch the process made", await write(a, old, "before"), "committed");
      // Held here, the process cannot start again, so what happens in between can be seen.
      const gate = await w.server.connect();
      await gate.query("BEGIN; LOCK TABLE alm.operators IN SHARE MODE");
      await w.admin.query("SELECT pg_terminate_backend($1)", [pid]);
      await sessionGone(w, pid);
      check("G3k-3", "Its session is killed, and it has not started again: the epoch, and a write", [(await w.readEpoch()) === epoch, await write(a, old, "x")], [true, "operator_absent"]);
      await gate.query("COMMIT");
      await until("it has started again", async () => starts() === 2);
      check("G3k-3", "It is back, on another session: its epoch is a new one", [(await session()) !== pid, (await w.readEpoch()) !== epoch], [true, true]);
      check("G3k-3", "The grant with the previous epoch, a renewed one, and the value", [await write(a, old, "STALE"), await write(a, grant("a", 1), "renewed"), await w.value()], ["issued_before_recovery", "committed", "renewed"]);
      const other = await w.server.connect("op");
      check("G3k-3", "Another session under the same name, without starting: its tick", await outcome(async () => (await other.query("SELECT alm.tick('op8', 0)")).rowCount), "operator_replaced");
    } finally {
      stop.abort();
      await running;
    }
  });
});

describe("G3k-4 the epoch a grant was checked against is the current one when the write commits", () => {
  for (const [by, sql] of OPENINGS) {
    it(`a transaction that is open when ${by} opens the resource`, async () => {
      await w.admin.query("UPDATE alm.operators SET seq = 0");
      await a.query("BEGIN");
      await a.query("SELECT alm.enter($1)", [grant("a", 1)]);
      await a.query("UPDATE accounts SET v = 'OLD EPOCH' WHERE id = 1");
      await a.query("SET CONSTRAINTS ALL IMMEDIATE"); // so that nothing is left to check at commit
      const pid = await pidOf(a);
      const c = await opener(by);
      await c.query(sql);
      check("G3k-4", `ADVERSARY: written, checks done, not committed. Then ${by} opens: sessions still there, and the value`, [(await w.admin.query("SELECT FROM pg_stat_activity WHERE pid = $1 AND xact_start IS NOT NULL", [pid])).rowCount, await w.value()], [0, "start"]);
      await sessionGone(w, pid);
      check("G3k-4", "Its commit", typeof (await outcome(async () => (await a.query("COMMIT")).command)) === "string" && (await w.value()), "start");
      check("G3k-4", "The record", (await w.admin.query("SELECT role_name, reason FROM alm.ended_sessions")).rows, [{ role_name: "agent_a", reason: "resource_opened_again" }]);
    });
  }

  it("a transaction that enters while the resource is being opened waits, and is refused", async () => {
    const old = grant("a", 1);
    const c = await w.server.connect("op");
    await c.query("BEGIN");
    await c.query("SELECT alm.operator_start('op1', $1)", [w.lastSeq]);
    const pid = await pidOf(a);
    const entering = enter(a, old);
    await blockedBy(w, pid, await pidOf(c));
    await c.query("COMMIT");
    check("G3k-4", "The old grant, checked while the epoch changed", await entering, "issued_before_recovery");
  });

  it("holds in a race", async () => {
    const { int } = random(7);
    const writers = await Promise.all([1, 2, 3].map(() => w.server.connect("agent_a")));
    await w.admin.query("CREATE TABLE public.seen (epoch text, n int)");
    let committed = 0;
    let late = 0;
    let ended = 0;
    for (let round = 0; round < 60; round++) {
      const token = grant("a", 1);
      const generation = 1;
      const count = async () => Number((await w.admin.query("SELECT count(*) AS n FROM entries")).rows[0].n);
      let stop = false;
      const loops = writers.map(async (_, i) => {
        while (!stop) {
          const r = await outcome(async () => {
            await writers[i].query("BEGIN");
            await writers[i].query("SELECT alm.enter($1)", [token]);
            await writers[i].query("INSERT INTO entries (generation) VALUES ($1)", [generation]);
            return (await writers[i].query("COMMIT")).command;
          });
          if (r === "COMMIT") committed++;
          else if (r === "issued_before_recovery") return void (await writers[i].query("ROLLBACK"));
          else {
            ended++;
            writers[i] = await w.server.connect("agent_a"); // its session was ended
          }
        }
      });
      const before = committed;
      await new Promise((r) => setTimeout(r, int(5, 25)));
      await until("the writers have committed twice in this round", async () => committed >= before + 2); // on a busy machine, the pause is not enough
      // Retried as the operator process would.
      await until("it opens", async () => (await w.operatorStart()) === "started");
      const atOpening = await count(); // the new epoch can be seen: from here on, nothing under the old one
      await new Promise((r) => setTimeout(r, 5));
      stop = true;
      await Promise.all(loops);
      late += (await count()) - atOpening;
    }
    check("G3k-4", `60 openings against 3 writers that never pause (${committed} commits, ${ended} sessions ended): commits under an old epoch after the new one was there`, { late, enough: committed > 100, collided: ended > 5 }, { late: 0, enough: true, collided: true });
  });
});

describe("G3k-5 the random source", () => {
  it("is pgcrypto's, which is the operating system's, with 256 bits", async () => {
    const epochs: string[] = [];
    for (let i = 0; i < 50; i++) {
      await w.operatorStart();
      epochs.push(await w.readEpoch());
    }
    check("G3k-5", "50 openings: different epochs, and their form", [new Set(epochs).size, epochs.every((e) => /^[0-9a-f]{64}$/.test(e))], [50, true]);
    const source = (await w.admin.query("SELECT p.prosrc, p.probin, e.extname FROM pg_proc p JOIN pg_depend d ON d.objid = p.oid AND d.deptype = 'e' JOIN pg_extension e ON e.oid = d.refobjid WHERE p.oid = 'alm.gen_random_bytes(int)'::regprocedure")).rows[0];
    check("G3k-5", "The function that makes them", source, { prosrc: "pg_random_bytes", probin: "$libdir/pgcrypto", extname: "pgcrypto" });
  });
});

describe("G3k with a frozen transaction in the way", () => {
  it("an opening ends it, and is not held up", async () => {
    await a.query("SET idle_in_transaction_session_timeout = 0; SET lock_timeout = 0");
    await a.query("BEGIN");
    await a.query("SELECT alm.enter($1)", [grant("a", 1)]);
    const started = performance.now();
    check("G3k-4", "Opened within its own lock timeout, 900 ms", [await w.operatorStart(), performance.now() - started < 900], ["started", true]);
    const b = await w.server.connect("agent_b");
    check("G3k-4", "The next owner, at once", await enter(b, grant("b", 2, { issued: T0 })), "entered 2");
  });
});
