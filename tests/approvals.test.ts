import { DatabaseSync, type StatementSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import { APPROVAL_LIMITS, carryApproval, carryReasons } from "../src/core/approvals";
import { CoordinationEngine } from "../src/core/engine";
import { verifyStore } from "../src/core/invariants";
import { RESTORE_CARRY_BYTES } from "../src/core/restore";
import { MemoryStore } from "../src/core/store";
import { LEDGER_SEQ_JUMP, readCarry } from "../src/do/restore";
import { SqlStore } from "../src/do/sql-store";
import { approvalsSuite, sqlBench, type Bench } from "./approvals.suite";

/** MemoryStore has no history and no carry of its own: this does by hand what src/do/restore.ts does for SQLite. */
function memoryBench(): Bench {
  const inside = (store: MemoryStore) => store as unknown as { snapshot(): unknown; restore(s: unknown): void; lastSeq: number };
  const copyOf = (saved: unknown) => {
    const store = new MemoryStore();
    inside(store).restore(saved);
    return inside(store).snapshot();
  };
  const bench: Bench = {
    store: new MemoryStore(),
    save: () => inside(bench.store as MemoryStore).snapshot(),
    putBack(saved) {
      bench.store = new MemoryStore();
      inside(bench.store as MemoryStore).restore(copyOf(saved));
    },
    carry() {
      const { store } = bench;
      const records = store.listApprovals();
      const approvals = records.map(carryApproval);
      const freezes = records.flatMap((r) => store.freezesOf(r.key)).sort((a, b) => b.version - a.version);
      carryReasons(approvals, (before) => freezes.filter((f) => f.version < before).slice(0, 7), APPROVAL_LIMITS.carriedBytes);
      return { fence: store.lastFencingToken(), ledgerSeq: inside(store as MemoryStore).lastSeq, revokedTokens: [], revokedAgents: [], unreadable: 0, approvals };
    },
  };
  return bench;
}

/** Node's SQLite with the two calls of a Durable Object's storage that SqlStore uses. */
function nodeStorage(db = new DatabaseSync(":memory:")): Pick<DurableObjectStorage, "sql" | "transactionSync"> {
  const prepared = new Map<string, StatementSync>();
  let depth = 0;
  const exec = (query: string, ...bindings: any[]) => {
    if (/^\s*(CREATE|DROP|ALTER)/i.test(query)) { prepared.clear(); db.exec(query); return { toArray: () => [] }; }
    let s = prepared.get(query);
    if (!s) prepared.set(query, (s = db.prepare(query)));
    const rows = s.columns().length > 0 ? s.all(...bindings) : (s.run(...bindings), []);
    return { toArray: () => rows };
  };
  const transactionSync = <T>(fn: () => T): T => {
    const name = `s${depth++}`;
    db.exec(`SAVEPOINT ${name}`);
    try {
      const result = fn();
      db.exec(`RELEASE ${name}`);
      return result;
    } catch (e) {
      db.exec(`ROLLBACK TO ${name}; RELEASE ${name}`);
      throw e;
    } finally {
      depth--;
    }
  };
  return { sql: { exec } as unknown as SqlStorage, transactionSync };
}

describe("approvals over MemoryStore", () => approvalsSuite(memoryBench));
// The same code as in production, with a restore that puts back the tables and reads the real carry.
describe("approvals over SqlStore, in Node", () => approvalsSuite(() => sqlBench(nodeStorage()), undefined, 100));

describe("what a restore reads from SQLite (src/do/restore.ts)", () => {
  const HOUR = 3_600_000;
  const KEY = "deploy:api";
  function workspace(refuse: RegExp | undefined = undefined) {
    const db = new DatabaseSync(":memory:");
    const inner = nodeStorage(db);
    const exec = (query: string, ...bindings: unknown[]) => {
      if (refuse?.test(query)) throw new Error("not authorized: SQLITE_AUTH");
      return inner.sql.exec(query, ...bindings);
    };
    const storage = { ...inner, sql: { exec } as unknown as SqlStorage };
    let clock = Date.parse("2030-01-01T00:00:00Z");
    let n = 0;
    const bench = sqlBench(inner);
    const open = () => new CoordinationEngine(bench.store, () => clock, () => `id${++n}`);
    const w = {
      db, bench, sql: storage.sql, engine: open(),
      closing: (key = KEY) => ({ key, reason: "why", nonce: `n${++n}` }),
      /** Marks, approves, freezes, and unmarks: the last number is then in no record. Then retention removes every ledger row. */
      useNumbersAndForget() {
        const e = w.engine;
        e.updateSettings({ retention: { ledgerMaxAgeMs: HOUR } });
        e.requireApproval(w.closing());
        const stop = e.freezeApproval(w.closing());
        const highest = e.waiveApproval({ ...w.closing(), seen: stop.version, lifts: [stop.version] }).version;
        for (let i = 0; i < 12; i++) { clock += HOUR; e.pruneRetention(); }
        expect(e.ledger(0, 1)).toEqual([]);
        // Retention writes a row about itself too, so a few numbers more are used.
        const used = Number(db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'ledger'").get()!.seq);
        expect(used).toBeGreaterThanOrEqual(highest);
        return used;
      },
      restore(saved: unknown, carry: ReturnType<typeof readCarry>) {
        bench.putBack(saved);
        w.engine = open();
        w.engine.applyRestore(carry, { id: "r", target: { at: clock }, reason: "test" }, { role: "operator" });
      },
      sound: () => expect(verifyStore(bench.store, clock)).toMatchObject({ ok: true, violations: [] }),
    };
    w.engine.defineResource({ key: KEY, rank: 1 });
    return w;
  }

  it("M1: takes SQLite's own count, without a jump, when retention has removed the newest rows", () => {
    const w = workspace();
    const highest = w.useNumbersAndForget();
    expect(w.db.prepare("SELECT MAX(seq) AS v FROM ledger").get()).toEqual({ v: null });
    expect(readCarry(w.sql).ledgerSeq).toBe(highest);
  });

  it.each(["refuses to read it", "has no row in it"])("M1: a restore works, and no number comes twice, if the platform %s", (how) => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const w = workspace(how.startsWith("refuses") ? /sqlite_sequence/ : undefined);
    const saved = w.bench.save();
    const highest = w.useNumbersAndForget();
    if (how.startsWith("has")) w.db.exec("DELETE FROM sqlite_sequence");
    const carry = readCarry(w.sql);
    expect(carry.ledgerSeq).toBe(highest + LEDGER_SEQ_JUMP); // the metrics' place in the ledger gives the exact number, and then the jump
    expect(log.mock.calls.length).toBe(how.startsWith("refuses") ? 1 : 0);
    w.restore(saved, carry);
    expect(w.engine.requireApproval(w.closing()).version).toBeGreaterThan(highest);
    w.sound();
    log.mockRestore();
  });

  it("M1: takes the highest of all sources, whichever it is", () => {
    const raise: [string, string][] = [
      ["a ledger row", "INSERT INTO ledger (seq, ts, event, body) VALUES (5000, 1, 'claim_granted', '{}')"],
      ["the metrics", "INSERT OR REPLACE INTO counters (name, value) VALUES ('metrics_cursor', 5000)"],
      ["an approval", "INSERT INTO approvals (key, version, record) VALUES ('k', 5000, '{}')"],
      ["a freeze", "INSERT INTO approval_freezes (version, key, entry, freeze) VALUES (5000, 'k', 5000, '{}')"],
    ];
    for (const [what, statement] of raise) {
      const w = workspace();
      w.db.exec(statement);
      if (what === "a ledger row") w.db.exec("UPDATE sqlite_sequence SET seq = 7 WHERE name = 'ledger'");
      expect(readCarry(w.sql).ledgerSeq, what).toBe(5000 + LEDGER_SEQ_JUMP); // SQLite's count is lower, so it is not trusted
    }
    const w = workspace();
    w.db.exec("UPDATE sqlite_sequence SET seq = 9000 WHERE name = 'ledger'");
    expect(readCarry(w.sql).ledgerSeq).toBe(9000);
  });

  it("carries the newest reasons up to a limit, and every key, version and count; the restore says how many are missing", () => {
    const w = workspace();
    w.engine.requireApproval(w.closing());
    const saved = w.bench.save();
    const note = "\u20ac".repeat(100); // three bytes each
    const first = w.engine.freezeApproval(w.closing()).version;
    w.bench.store.transaction(() => {
      for (let i = 1; i <= 4_000; i++) w.bench.store.addFreeze({ key: KEY, version: first + i, entry: first, at: 1, note });
      const record = w.bench.store.getApproval(KEY)!;
      w.bench.store.putApproval({ ...record, version: first + 4_000, freezes: [{ first, version: first + 4_000, count: 4_001 }] });
    });
    const carry = readCarry(w.sql);
    const entry = carry.approvals![0].freezes[0];
    expect(JSON.stringify(carry).length).toBeLessThan(RESTORE_CARRY_BYTES);
    expect(Buffer.byteLength(JSON.stringify(entry.reasons))).toBeGreaterThan(900_000);
    expect(Buffer.byteLength(JSON.stringify(entry.reasons))).toBeLessThanOrEqual(APPROVAL_LIMITS.carriedBytes + 2);
    expect(entry.reasons[0].version).toBe(first + 4_000);
    w.restore(saved, carry);
    expect(w.engine.approvals(KEY)[0].freezes[0]).toMatchObject({ version: first + 4_000, count: 4_001, lost: 4_001 - entry.reasons.length });
    w.sound();
  });

  it("a record or a reason that cannot be read counts as marked and frozen, and can be opened afterwards", () => {
    const w = workspace();
    w.engine.requireApproval(w.closing());
    const { version } = w.engine.freezeApproval(w.closing());
    const saved = w.bench.save();
    for (const damage of ["UPDATE approvals SET record = '{'", "UPDATE approvals SET record = 'null'", "UPDATE approval_freezes SET freeze = 'x'"]) {
      w.bench.putBack(saved);
      w.db.exec(damage);
      const engine = new CoordinationEngine(w.bench.store, () => 1);
      expect(engine.approvals(KEY)[0]).toMatchObject({ state: "frozen", version, freezes: [{ version, count: 1 }] });
      w.restore(saved, readCarry(w.sql));
      const now = w.engine.approvals(KEY)[0];
      expect(now.freezes).toHaveLength(2);
      expect(w.engine.approve({ ...w.closing(), release: "r", seen: now.version, lifts: now.freezes.map((f) => f.version) }).status).toBe("approved");
    }
    // An approval whose record is damaged is not in force.
    w.db.exec("UPDATE approvals SET record = '{\"open\":1}'");
    expect(w.engine.approvals(KEY)[0].state).toBe("none");
    const carry = readCarry(w.sql);
    w.restore(saved, carry);
    expect(w.engine.approvals(KEY)[0].state).toBe("frozen");
  });

  it("opens a workspace from before approvals, and restores to a moment from before them", () => {
    const w = workspace();
    w.db.exec("DROP TABLE approvals; DROP TABLE approval_freezes;");
    const old = w.bench.save();
    w.bench.putBack(old);
    w.engine = new CoordinationEngine(w.bench.store, () => 1);
    expect(w.engine.approvals()).toEqual([]);
    w.engine.requireApproval(w.closing());
    w.restore(old, readCarry(w.sql));
    expect(w.engine.approvals(KEY)[0].state).toBe("frozen");
    w.sound();
  });

  it("a workspace without approvals carries nothing for them, and a restore writes no row about them", () => {
    const w = workspace();
    const saved = w.bench.save();
    const carry = readCarry(w.sql);
    expect(carry.approvals).toEqual([]);
    w.restore(saved, carry);
    expect(w.engine.ledger(0, 100).filter((e) => e.event.startsWith("approval"))).toEqual([]);
  });
});
