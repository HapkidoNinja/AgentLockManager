/// <reference types="node" />
import { appendFileSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type pg from "pg";
import { afterEach, describe, it } from "vitest";
import { check, enter, grant, outcome, S, Server, T0, World, write } from "./harness";

// G3e, G3f, G3g: the database goes back to a state in which generation 2 never entered, while the old owner's grant is
// still valid. Each case is a test of its own, because they look different from inside the database.

let w: World;
afterEach(() => w?.destroy());

const old = grant("a", 1);
const newer = grant("b", 2, { issued: T0 + 1_000 });

/** Generation 1 writes. What the copy is taken from. */
async function begin(): Promise<void> {
  w = await World.create();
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

  await w.admin.query("SELECT alm.reopen('op1')");
  check(id, "A person reopens it, without raising a mark: the old owner is still refused", [await w.mark(), await write(a, old, "x"), await w.value()], [1, "issued_before_recovery", "a"]);

  // What would have happened without any of this.
  await w.admin.query("UPDATE alm.state SET floor = '-infinity'");
  check(id, "CONTROL: without the protection, the old owner writes over the lost state", [await write(a, old, "STALE"), await w.value()], ["committed", "STALE"]);

  await w.admin.query("SELECT alm.reopen('op1')");
  await w.pass(now + S + 1, now);
  const renewed = grant("b", 2, { issued: now + S + 1 });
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
    await until(restored);
    await afterwards("G3f-pitr", { lineageChanged: true });
  });
  const until = async (_: Server) => {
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
    // The crash for the copy closed the resource. Opening it again is the ordinary restart below; the floor is not the point here.
    check("G3g", "After the restart that made the copy", await w.operatorStart(), "started");
    await w.admin.query("UPDATE alm.state SET floor = '-infinity'");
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
    check("G3g-both", "The floor still keeps the old owner out", [await write(a, old, "x"), await w.value()], ["issued_before_recovery", "a"]);
    await w.pass(T0 + 5_000 + S + 1, T0 + 5_000);
    check("G3g-both", "The current owner, renewed", await write(b, grant("b", 2, { issued: T0 + 5_001 + S }), "b again"), "committed");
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
    await w.pass(now + S + 1, now);
    check("G3h", "The renewed owner, and the old one", [await write(b, grant("b", 2, { issued: now + S + 1 }), "on"), await write(a, old, "x")], ["committed", "superseded"]);
    check("G3h", "Setup after a restart", await outcome(async () => (await w.admin.query("SELECT * FROM alm.check_setup()")).rows), []);

    await w.server.stop();
    w.server.start("-c max_prepared_transactions=1");
    await w.move(w.server);
    check("G5c", "Restarted with prepared transactions switched on", (await w.admin.query("SELECT problem FROM alm.check_setup()")).rows, [{ problem: "prepared transactions are switched on" }]);
  });
});
