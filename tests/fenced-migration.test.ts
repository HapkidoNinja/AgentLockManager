import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { CoordinationEngine } from "../src/core/engine";
import { MemoryStore } from "../src/core/store";
import { currentToken, fencedWrite, openFencedDb, StaleFenceError } from "../examples/fenced-migration/fenced-db";
import { MIGRATIONS, runMigrations } from "../examples/fenced-migration/migrate";

// docs/issues/080: a migration runner whose database enforces fencing tokens. The engine is the
// real CoordinationEngine over MemoryStore with a controllable clock. ALM's own fence check is
// advisory; here the DATABASE refuses the stale writer, inside its own transaction.

const MIN = 60_000;
const KEY = "migrations";

function setup() {
  let clock = 1_000_000;
  let ids = 0;
  const engine = new CoordinationEngine(new MemoryStore(), () => clock, () => `id${++ids}`, {
    heartbeatIntervalMs: MIN,
    staleFactor: 3,
    defaultTtlMs: 15 * MIN,
  });
  engine.defineResource({ key: KEY, rank: 10 });
  let n = 0;
  const claim = (agentId: string, ttlMs = 5 * MIN) => {
    const r = engine.claim({ agentId, key: KEY, nonce: `n${++n}`, ttlMs });
    if (r.status !== "granted") throw new Error(`claim: ${r.status}`);
    return r.lease;
  };
  return { engine, claim, advance: (ms: number) => (clock += ms) };
}

const tableNames = (db: ReturnType<typeof openFencedDb>) =>
  (db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all() as { name: string }[]).map((r) => r.name);

describe("database-enforced fencing", () => {
  it("refuses a stalled holder's write after a newer token has migrated", async () => {
    const { engine, claim, advance } = setup();
    const a = engine.registerAgent("agent-a").id;
    const b = engine.registerAgent("agent-b").id;
    const db = openFencedDb(":memory:");
    // Spies prove ALM is not consulted during either write.
    const fenceSpy = vi.spyOn(engine, "fence");
    const validateSpy = vi.spyOn(engine, "validateFence");

    const leaseA = claim(a); // token n
    const aWrite = runMigrations({
      db,
      key: KEY,
      token: leaseA.fencingToken,
      beforeWrite: () => {
        // A stalls past its TTL, B takes the lease and migrates, then A resumes.
        advance(6 * MIN);
        const leaseB = claim(b);
        expect(leaseB.fencingToken).toBe(leaseA.fencingToken + 1); // n+1
        return runMigrations({ db, key: KEY, token: leaseB.fencingToken }).then((applied) => {
          expect(applied).toEqual(MIGRATIONS.map((m) => m.id));
        });
      },
    });

    const refusal = await aWrite.catch((e: unknown) => e);
    expect(refusal).toBeInstanceOf(StaleFenceError);
    expect((refusal as StaleFenceError).token).toBe(leaseA.fencingToken);
    expect((refusal as StaleFenceError).currentToken).toBe(leaseA.fencingToken + 1);

    // The database refused it: ALM's fence check was never called by either writer.
    expect(fenceSpy).not.toHaveBeenCalled();
    expect(validateSpy).not.toHaveBeenCalled();

    // Final state holds only B's change.
    expect(currentToken(db, KEY)).toBe(leaseA.fencingToken + 1);
    const rows = db.prepare("SELECT id, token FROM schema_migrations ORDER BY id").all() as { id: string; token: number }[];
    expect(rows).toEqual(MIGRATIONS.map((m) => ({ id: m.id, token: leaseA.fencingToken + 1 })));
  });

  it("rolls back everything the refused write did", () => {
    const db = openFencedDb(":memory:");
    fencedWrite(db, KEY, 5, (d) => d.exec("CREATE TABLE winner (v TEXT)"));
    expect(() =>
      fencedWrite(db, KEY, 4, (d) => {
        d.exec("CREATE TABLE loser (v TEXT)");
      }),
    ).toThrow(StaleFenceError);
    expect(tableNames(db)).toEqual(["alm_fence", "winner"]);
    expect(currentToken(db, KEY)).toBe(5);
  });

  it("also refuses a repeat of the same token, and accepts a newer one", () => {
    const db = openFencedDb(":memory:");
    fencedWrite(db, KEY, 3, (d) => d.exec("CREATE TABLE t1 (v TEXT)"));
    expect(() => fencedWrite(db, KEY, 3, (d) => d.exec("CREATE TABLE t2 (v TEXT)"))).toThrow(StaleFenceError);
    fencedWrite(db, KEY, 4, (d) => d.exec("CREATE TABLE t3 (v TEXT)"));
    expect(tableNames(db)).toEqual(["alm_fence", "t1", "t3"]);
  });

  it("keeps fences per key and rejects an invalid token", () => {
    const db = openFencedDb(":memory:");
    fencedWrite(db, "a", 9, () => undefined);
    fencedWrite(db, "b", 1, () => undefined); // a lower token is fine for another key
    expect(() => fencedWrite(db, "a", 0, () => undefined)).toThrow(RangeError);
  });

  it("a write error rolls back the fence too, so the token is not burned", () => {
    const db = openFencedDb(":memory:");
    expect(() => fencedWrite(db, KEY, 7, () => { throw new Error("boom"); })).toThrow("boom");
    expect(currentToken(db, KEY)).toBe(0);
    fencedWrite(db, KEY, 7, () => undefined);
    expect(currentToken(db, KEY)).toBe(7);
  });
});

describe("migrate.ts as a command", () => {
  it("applies under a newer token and exits 4 under an older one", () => {
    const dir = mkdtempSync(join(tmpdir(), "alm-fenced-"));
    try {
      const run = (token: string) =>
        spawnSync(process.execPath, ["examples/fenced-migration/migrate.ts", "--db", join(dir, "x.db")], {
          env: { ...process.env, ALM_FENCING_TOKEN: token, ALM_RESOURCE_KEY: KEY },
          encoding: "utf8",
        });
      const b = run("2");
      expect(b.status).toBe(0);
      expect(b.stdout).toContain("applied 001-create-users, 002-add-email");
      const a = run("1");
      expect(a.status).toBe(4);
      expect(a.stderr).toContain("REFUSED BY THE DATABASE");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
