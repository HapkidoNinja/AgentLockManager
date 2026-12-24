/// <reference types="node" />
import { appendFileSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type pg from "pg";
import { afterEach, describe, it } from "vitest";
import { check, enter, grant, outcome, pidOf, S, Server, T0, until, World, write } from "./harness";

// G3e, G3f, G3g: the database goes back to a state in which generation 2 never entered, while the old owner's grant is
// still valid. Each case is a test of its own, because they look different from inside the database.

let w: World;
afterEach(() => w?.destroy());

let old: string;
let newer: string;
let epoch: string;

/** Generation 1 writes. What the copy is taken from. */
async function begin(): Promise<void> {
  w = await World.create();
  epoch = await w.readEpoch();
  old = grant("a", 1);
  newer = grant("b", 2, { issued: T0 + 1_000 });
  await write(await w.server.connect("agent_a"), old, "a");
  await w.tick(0);
}
/** Generation 2 takes over and writes, after the copy was taken. */
async function takeover(id: string): Promise<void> {
  await w.pass(T0 + 1_000, T0);
  const [a, b] = [await w.server.connect("agent_a"), await w.server.connect("agent_b")];
  check(id, "Before: generation 2 writes, and the old owner is refused", [await write(b, newer, "b"), await write(a, old, "x")], ["committed", "superseded"]);
}

/** The database is back, without generation 2. `lineageChanged`: whether PostgreSQL itself shows that. */
async function afterwards(id: string, expected: { lineageChanged: boolean }): Promise<void> {
  const now = T0 + 5_000;
  await w.setClock(now);
  const [a, b] = [await w.server.connect("agent_a"), await w.server.connect("agent_b")];
  check(id, "Generation 2 is lost: mark and value", [await w.mark(), await w.value()], [1, "a"]);
  check(id, "PostgreSQL shows another identifier or timeline", (await w.admin.query("SELECT lineage <> alm.lineage() AS changed FROM alm.state")).rows[0].changed, expected.lineageChanged);
  check(id, "The old owner's unexpired grant, and the new owner's", [await write(a, old, "x"), await write(b, newer, "x")], ["instance_changed", "instance_changed"]);
  check(id, "The operator process cannot open it by itself", [await w.tick(4_000), await w.operatorStart(), await write(a, old, "x")], ["instance_changed", "recovery_required", "instance_changed"]);

  await w.reopen();
  check(id, "A person reopens it, without raising a mark: the old owner is still refused", [await w.mark(), await write(a, old, "x"), await w.value()], [1, "issued_before_recovery", "a"]);

  // What would have happened without any of this.
  await w.admin.query("UPDATE alm.state SET epoch = $1", [epoch]);
  check(id, "CONTROL: without the protection, the old owner writes over the lost state", [await write(a, old, "STALE"), await w.value()], ["committed", "STALE"]);

  await w.reopen();
  const renewed = grant("b", 2, { issued: now });
  check(id, "ALM renews for the current owner only: it goes on, and the old one stays out", [await write(b, renewed, "b again"), await write(a, old, "x"), await w.value()], ["committed", "superseded", "b again"]);
}

describe("G3e promotion", () => {
  it("a standby that never received generation 2 is promoted", async () => {
    await begin();
    const standby = new Server(w.server.root, "standby");
    w.server.basebackup(standby, true);
    await takeover("G3e");
    await w.server.stop("immediate");
    // The primary is gone, so the standby has only what the copy held.
    const conf = join(standby.data, "postgresql.auto.conf");
    writeFileSync(conf, readFileSync(conf, "utf8").replace(/^primary_conninfo.*$/m, ""));
    standby.start();
    standby.promote();
    await w.move(standby);
    await afterwards("G3e", { lineageChanged: true });
  });
});

describe("G3f base backup", () => {
  it("a base backup is started as it is", async () => {
    await begin();
    const restored = new Server(w.server.root, "restored");
    w.server.basebackup(restored, false);
    await takeover("G3f");
    await w.server.stop();
    restored.start();
    await w.move(restored);
    // The same identifier and the same timeline: a check for those alone would have missed it.
    await afterwards("G3f", { lineageChanged: false });
  });

  it("a base backup goes through archive recovery, to a new timeline", async () => {
    await begin();
    const restored = new Server(w.server.root, "restored");
    w.server.basebackup(restored, false);
    await takeover("G3f-pitr");
    await w.server.stop();
    writeFileSync(join(restored.data, "recovery.signal"), "");
    appendFileSync(join(restored.data, "postgresql.auto.conf"), "restore_command = 'false'\n");
    restored.start();
    await w.move(restored);
    await recovered();
    await afterwards("G3f-pitr", { lineageChanged: true });
  });
  const recovered = async () => {
    while ((await w.admin.query("SELECT pg_is_in_recovery() AS r")).rows[0].r) await new Promise((r) => setTimeout(r, 20));
  };
});

describe("G3g snapshot put back in place", () => {
  /** What a disk snapshot holds: the data directory at one moment, as after a power cut. */
  async function snapshot(): Promise<string> {
    const copy = join(w.server.root, "snapshot");
    await w.server.stop("immediate");
    w.server.copyData(copy);
    w.server.start();
    await w.move(w.server);
    return copy;
  }
  async function putBack(copy: string): Promise<void> {
    await w.server.stop("immediate");
    renameSync(w.server.data, `${w.server.data}-lost`);
    w.server.copyData(w.server.data, copy);
    w.server.start();
    await w.move(w.server);
  }
  const reconnected = async () => {
    // The crash for the copy closed the resource. Opening it again is the ordinary restart below; the new epoch is not the point here.
    check("G3g", "After the restart that made the copy", await w.operatorStart(), "started");
    await w.admin.query("UPDATE alm.state SET epoch = $1", [epoch]);
  };

  it("the operator process remembers more than the database does", async () => {
    await begin();
    const copy = await snapshot();
    await reconnected();
    await takeover("G3g");
    await putBack(copy);
    await afterwards("G3g", { lineageChanged: false });
  });

  it("the operator process lost its memory in the same snapshot", async () => {
    await begin();
    const copy = await snapshot();
    const remembered = w.lastSeq;
    await reconnected();
    await takeover("G3g-both");
    await putBack(copy);
    await w.setClock(T0 + 5_000);
    const [a, b]: pg.Client[] = [await w.server.connect("agent_a"), await w.server.connect("agent_b")];
    check("G3g-both", "Generation 2 is lost, and the old owner is refused before the operator process connects", [await w.mark(), await write(a, old, "x")], [1, "instance_changed"]);
    check("G3g-both", "The operator process notices nothing and opens it", await w.operatorStart(remembered), "started");
    check("G3g-both", "The new epoch still keeps the old owner out", [await write(a, old, "x"), await w.value()], ["issued_before_recovery", "a"]);
    check("G3g-both", "The current owner, renewed", await write(b, grant("b", 2, { issued: T0 + 5_000 }), "b again"), "committed");
  });
});

describe("G3i the invalidation survives the recovery", () => {
  /** Generation 2 is lost and the operator process has lost its memory: only the new epoch is left. */
  async function lost(id: string) {
    await begin();
    const copy = join(w.server.root, "copy");
    const remembered = w.lastSeq;
    w.server.basebackup(new Server(w.server.root, "copy"), false);
    renameSync(join(w.server.root, "d-copy"), copy);
    await takeover(id);
    const restore = async () => {
      await w.server.stop("immediate");
      rmSync(w.server.data, { recursive: true });
      w.server.copyData(w.server.data, copy);
      w.server.start();
      await w.move(w.server);
    };
    return { remembered, restore };
  }

  it("does not depend on the clock", async () => {
    const { remembered, restore } = await lost("G3i");
    for (const wrong of [-3_600_000, -10_000, -S, 0, S, 3_600_000]) for (const by of ["the operator process", "a person"]) {
      await restore();
      const now = T0 + 5_000 + wrong;
      await w.setClock(now);
      if (by === "a person") await w.reopen();
      else await w.operatorStart(remembered);
      const a = await w.server.connect("agent_a");
      // As the wrong clock goes on, past every moment at which the old grant would look valid.
      const seen = new Set<string>();
      const start = Math.max(now, T0);
      for (let t = start; t <= Math.max(start, T0) + 30_000; t += 3_000) {
        await w.setClock(t);
        await w.admin.query("UPDATE alm.state SET time_mark = alm.clock()");
        seen.add(await write(a, old, "STALE"));
      }
      check("G3i", `Opened by ${by} with the clock ${wrong} ms off: the old grant over the next 30 s, and the value`, [[...seen], await w.value()], [["issued_before_recovery"], "a"]);
      if (wrong === -10_000 && by === "a person") {
        await w.setClock(T0 + 6_000);
        await w.admin.query("UPDATE alm.state SET epoch = $1, time_mark = alm.clock()", [epoch]);
        check("G3i", "CONTROL: with the old epoch put back, the same grant works", await write(a, old, "STALE"), "committed");
      }
    }
  });

  it("holds when the same copy is restored again and again", async () => {
    const { remembered, restore } = await lost("G3i");
    const grants = [old];
    const epochs = new Set([epoch]);
    for (let i = 1; i <= 4; i++) {
      await restore();
      await w.setClock(T0 + 5_000);
      const a = await w.server.connect("agent_a");
      await w.operatorStart(remembered);
      epochs.add(await w.readEpoch());
      const seen: string[] = [];
      for (const g of grants) seen.push(await write(a, g, "STALE"));
      check("G3i", `Restore ${i} of one copy: every grant from before it (${grants.length})`, seen, grants.map(() => "issued_before_recovery"));
      grants.push(grant("a", 1, { issued: T0 + 5_000 }));
      check("G3i", `Restore ${i}: a grant from after it`, await write(a, grants.at(-1)!, "a"), "committed");
    }
    check("G3i", "Epochs seen, the original included: all different", epochs.size, 5);
  });

  it("holds when the opening itself is cut short by a crash", async () => {
    const { remembered, restore } = await lost("G3i");
    await restore();
    await w.setClock(T0 + 5_000);
    await w.op.query("BEGIN");
    await w.op.query("SELECT alm.operator_start('op1', $1)", [remembered]);
    await w.server.stop("immediate");
    w.server.start();
    await w.move(w.server);
    const a = await w.server.connect("agent_a");
    check("G3i", "Crashed before the opening was committed", await write(a, old, "STALE"), "instance_changed");
    await w.operatorStart(remembered);
    // Sent without waiting for the disk, then the crash: the opening may be lost, and must then not count.
    await w.op.query("SET synchronous_commit = off");
    await w.operatorStart(remembered);
    await w.server.stop("immediate");
    w.server.start();
    await w.move(w.server);
    check("G3i", "Crashed right after it", await write(await w.server.connect("agent_a"), old, "STALE"), "instance_changed");
    await w.operatorStart(remembered);
    check("G3i", "Opened at last", await write(await w.server.connect("agent_a"), old, "STALE"), "issued_before_recovery");
  });

  it("holds when PostgreSQL recovers from a crash without a restart, and lost a commit", async () => {
    await begin();
    const before = (await w.admin.query("SELECT pg_postmaster_start_time() AS t")).rows[0].t;
    const b = await w.server.connect("agent_b");
    // The new owner may choose this for its own session. The writer that would save the commit later is paused, so the crash loses it.
    await b.query("SET synchronous_commit = off");
    const walwriter = (await w.admin.query("SELECT pid FROM pg_stat_activity WHERE backend_type = 'walwriter'")).rows[0].pid;
    const victim = await pidOf(await w.server.connect("outsider"));
    await w.setClock(T0 + 1_000);
    await w.tick(1_000);
    process.kill(walwriter, "SIGSTOP");
    const entered = await enter(b, newer);
    process.kill(victim, "SIGKILL"); // PostgreSQL then ends every session and recovers, in the same server process
    process.kill(walwriter, "SIGCONT");
    await until("it has recovered", async () => {
      try {
        await w.move(w.server);
        return true;
      } catch {
        return false;
      }
    });
    const same = (await w.admin.query("SELECT pg_postmaster_start_time() AS t")).rows[0].t.getTime() === before.getTime();
    check("G3j", "Generation 2 entered, its mark is lost, and the start time is the same: the instance check sees nothing", [entered, await w.mark(), same], ["entered 2", 1, true]);
    const a = await w.server.connect("agent_a");
    check("G3j", "The old owner, before the operator process is back", await write(a, old, "STALE"), "operator_absent");
    await w.operatorStart();
    check("G3j", "And after", [await write(a, old, "STALE"), await w.value()], ["issued_before_recovery", "a"]);
  });

  it("reaches a transaction that was open while the resource was opened again", async () => {
    await begin();
    const a = await w.server.connect("agent_a");
    await a.query("BEGIN");
    await a.query("SELECT alm.enter($1)", [old]);
    await w.operatorStart();
    const next = await outcome(async () => (await a.query("UPDATE accounts SET v = 'STALE' WHERE id = 1")).command);
    await a.query("ROLLBACK");
    check("G3i", "Its next write", next, "issued_before_recovery");
  });

  it("does not take an agent's word for the epoch", async () => {
    await begin();
    const forged = grant("a", 1, { epoch: "made-up" });
    const a = await w.server.connect("agent_a");
    check("G3i", "A grant with another epoch, and one without", [await write(a, forged, "x"), await write(a, grant("a", 1, { epoch: undefined }), "x")], ["issued_before_recovery", "malformed_grant"]);
    check("G3i", "The agent can read the epoch, not set it", [await outcome(async () => (await a.query("SELECT alm.epoch() AS e")).rows[0].e), await outcome(async () => (await a.query("UPDATE alm.state SET epoch = 'x'")).command)], [epoch, "permission denied for table state"]);
  });
});

describe("a restart that loses nothing", () => {
  it("closes the resource until the operator process is back, and needs no person", async () => {
    await begin();
    await takeover("G3h");
    await w.server.stop("immediate");
    w.server.start();
    await w.move(w.server);
    const now = T0 + 2_000;
    await w.setClock(now);
    const [a, b] = [await w.server.connect("agent_a"), await w.server.connect("agent_b")];
    check("G3h", "After a crash: the mark, and the current owner's grant", [await w.mark(), await enter(b, newer)], [2, "instance_changed"]);
    check("G3h", "The operator process opens it. Grants from before are used up", [await w.operatorStart(), await enter(b, newer)], ["started", "issued_before_recovery"]);
    check("G3h", "The renewed owner, and the old one", [await write(b, grant("b", 2, { issued: now }), "on"), await write(a, old, "x")], ["committed", "superseded"]);
    check("G3h", "Setup after a restart", await outcome(async () => (await w.admin.query("SELECT * FROM alm.check_setup()")).rows), []);

    await w.server.stop();
    w.server.start("-c max_prepared_transactions=1");
    await w.move(w.server);
    check("G5c", "Restarted with prepared transactions switched on", (await w.admin.query("SELECT problem FROM alm.check_setup()")).rows, [{ problem: "prepared transactions are switched on" }]);
  });
});
