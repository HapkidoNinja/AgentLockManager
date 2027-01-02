import { DatabaseSync, type StatementSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import { APPROVAL_LIMITS, carryApproval, carryReasons, type ApprovalState } from "../src/core/approvals";
import { CoordinationEngine } from "../src/core/engine";
import { verifyStore } from "../src/core/invariants";
import { RESTORE_CARRY_BYTES } from "../src/core/restore";
import { MemoryStore } from "../src/core/store";
import { LEDGER_SEQ_JUMP, readCarry } from "../src/do/restore";
import { SqlApprovals, SqlStore } from "../src/do/sql-store";
import { approvalRowsSuite } from "./approval-rows.suite";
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
      const freezes = records.flatMap((r) => store.freezesOf(r.key)).sort((a, b) => b.version - a.version || (a.key < b.key ? 1 : -1));
      carryReasons(approvals, (before, key) => freezes.filter((f) => f.version < before || (f.version === before && f.key < key)).slice(0, 7), APPROVAL_LIMITS.carriedBytes);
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
describe("approvals over SqlStore, in Node", () => approvalsSuite(() => sqlBench(nodeStorage()), undefined, 60));
describe("the history of approvals over MemoryStore", () => approvalRowsSuite(memoryBench));
describe("the history of approvals over SqlStore, in Node", () => approvalRowsSuite(() => sqlBench(nodeStorage())));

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
      /**
       * Marks, approves, freezes, and unmarks: the last number is then in no record. Then retention empties the ledger's own
       * table. Its rows about its own runs had the highest numbers, and those are in no row any more.
       */
      useNumbersAndForget() {
        const e = w.engine;
        e.updateSettings({ retention: { ledgerMaxAgeMs: HOUR } });
        e.requireApproval(w.closing());
        const stop = e.freezeApproval(w.closing());
        const highest = e.waiveApproval({ ...w.closing(), seen: stop.version, lifts: [stop.version] }).version;
        for (let i = 0; i < 12; i++) { clock += HOUR; e.pruneRetention(); }
        expect(bench.store.ledgerBounds()).toBeUndefined();
        const used = Number(db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'ledger'").get()!.seq);
        expect(used).toBeGreaterThan(highest);
        expect(bench.store.highestLedgerRow()).toBe(highest);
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
      ["an approval row", "INSERT INTO approval_rows (seq, ts, event, body) VALUES (5000, 1, 'approval_given', '{}')"],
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

  it("a number of 2^52 or above is damage, and is ignored in every source", () => {
    for (const damaged of [2 ** 52, Number.MAX_SAFE_INTEGER - 1]) {
      for (const [what, statement] of [
        ["SQLite's count", `UPDATE sqlite_sequence SET seq = ${damaged} WHERE name = 'ledger'`],
        ["a ledger row", `INSERT INTO ledger (seq, ts, event, body) VALUES (${damaged}, 1, 'claim_granted', '{}')`],
        ["an approval row", `INSERT INTO approval_rows (seq, ts, event, body) VALUES (${damaged}, 1, 'approval_given', '{}')`],
        ["the metrics", `INSERT OR REPLACE INTO counters (name, value) VALUES ('history_seq', ${damaged})`],
        ["an approval", `INSERT INTO approvals (key, version, record) VALUES ('k', ${damaged}, '{}')`],
        ["a freeze", `INSERT INTO approval_freezes (version, key, entry, freeze) VALUES (${damaged}, 'k', 1, '{}')`],
      ]) {
        const w = workspace();
        w.db.exec("INSERT INTO approvals (key, version, record) VALUES ('a', 700, '{}')");
        w.db.exec("UPDATE sqlite_sequence SET seq = 800 WHERE name = 'ledger'");
        w.db.exec(statement);
        expect(readCarry(w.sql).ledgerSeq, what).toBe(what === "SQLite's count" || what === "a ledger row" ? 700 + LEDGER_SEQ_JUMP : 800);
      }
    }
    const w = workspace();
    w.db.exec(`UPDATE sqlite_sequence SET seq = ${2 ** 52 - 1} WHERE name = 'ledger'`);
    expect(readCarry(w.sql).ledgerSeq).toBe(2 ** 52 - 1);
  });

  it("one version near 2^53 in a damaged row does not reach the other keys through a restore", () => {
    for (const table of ["approvals", "approval_freezes"]) {
      const { w } = two(true);
      const saved = w.bench.save();
      w.db.exec(`UPDATE ${table} SET version = ${Number.MAX_SAFE_INTEGER - 1} WHERE key = '${KEY}'${table === "approvals" ? "" : ` AND version = (SELECT MAX(version) FROM approval_freezes WHERE key = '${KEY}')`}`);
      w.restore(saved, readCarry(w.sql));
      for (const key of [WEB, KEY]) {
        expect(w.engine.approvals(key)[0].state, table).toBe("frozen");
        expect(w.engine.approve(opening(w, key))).toMatchObject({ status: "approved", current: { state: "approved" } });
        expect(w.engine.approvals(key)[0].version).toBeLessThan(1_000);
      }
      w.sound();
    }
  });

  it("a row that an entry does not know of is counted on top of the entry's own freezes", () => {
    const w = workspace();
    w.engine.requireApproval(w.closing());
    const { store } = w.bench;
    for (const version of [5, 8]) store.addFreeze({ key: KEY, version, entry: 5, at: 1, note: `f${version}` });
    // The entry says 5 to 6 with two freezes. The row of 6 is gone, and the row of 8 says that it belongs to the entry.
    w.db.prepare("UPDATE approvals SET version = 8, record = ? WHERE key = ?").run(JSON.stringify({ key: KEY, version: 8, requiredSince: 1, freezes: [{ first: 5, version: 6, count: 2 }], ended: 5 }), KEY);
    expect(w.engine.approvals(KEY)[0]).toMatchObject({ state: "frozen", version: 8, freezes: [{ version: 8, count: 3, lost: 1 }] });
    store.addFreeze({ key: KEY, version: 9, entry: 5, at: 1, note: "f9" });
    expect(w.engine.approvals(KEY)[0].freezes).toMatchObject([{ version: 9, count: 4, lost: 1 }]);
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

  // ----- Damage (docs/design.md "Approvals"): one record, in every way that a part of it can be wrong -----

  const set = (path: string, value: string) => `UPDATE approvals SET record = json_set(record, '${path}', json('${value}')) WHERE key = '${KEY}'`;
  const unset = (path: string) => `UPDATE approvals SET record = json_remove(record, '${path}') WHERE key = '${KEY}'`;
  const WHOLE = ["{", "", "null", "5", '"x"', "[]", "{}"].map((v) => `UPDATE approvals SET record = '${v}' WHERE key = '${KEY}'`);
  const OTHER = [
    set("$.key", '"deploy:web"'), set("$.version", '"5"'), set("$.version", "1"), set("$.requiredSince", '"x"'), unset("$.requiredSince"),
    `UPDATE approvals SET version = 1 WHERE key = '${KEY}'`, `UPDATE approvals SET version = 'x' WHERE key = '${KEY}'`, `UPDATE approvals SET version = 1.5 WHERE key = '${KEY}'`,
  ];
  const ENTRIES = [
    unset("$.freezes"), ...["null", "5", '"x"', "{}", "[null]", "[{}]", "[5]", '["x"]', "[[]]"].map((v) => set("$.freezes", v)),
    ...["first", "version", "count"].flatMap((f) => [unset(`$.freezes[0].${f}`), ...['"5"', "null", "0", "-1", "1.5", "[]"].map((v) => set(`$.freezes[0].${f}`, v))]),
    set("$.freezes[1].version", "1"), ...['"1"', "null", "-1", "0", "9"].map((v) => set("$.freezes[1].lost", v)),
  ];
  const decision = (at: string) => [
    set(at, "true"), set(at, "null"), set(at, '"x"'), set(at, "{}"), set(at, "[]"), set(`${at}.at`, '"x"'), set(`${at}.note`, "5"), unset(`${at}.note`), set(`${at}.actor`, '"x"'), set(`${at}.actor`, "{}"),
    set(`${at}.version`, '"x"'), unset(`${at}.version`), set(`${at}.release`, "5"), set(`${at}.release`, '"a b"'),
  ];
  const ENDED = [...decision("$.ended"), set("$.ended.how", '"x"'), set("$.ended.approval", "null")];
  const OPEN = [...decision("$.open"), unset("$.open.conditions"), set("$.open.conditions", '"x"'), set("$.open.conditions", "[null]"), set("$.open.conditions", '[{"id":5,"description":"x"}]')];
  const FREEZES = ["'x'", "'null'", "'[]'", "'{}'", "json_set(freeze, '$.note', 5)", "json_set(freeze, '$.at', 'x')", "json_set(freeze, '$.conditions', 'x')", "json_set(freeze, '$.conditions', json('[5]'))", "json_set(freeze, '$.actor', 5)"]
    .map((v) => `UPDATE approval_freezes SET freeze = ${v} WHERE key = '${KEY}'`);

  const WEB = "deploy:web";
  const opening = (w: ReturnType<typeof workspace>, key = KEY) => {
    const s = w.engine.approvals(key)[0];
    return { ...w.closing(key), release: "r42", seen: s.version, lifts: s.freezes.map((f) => f.version) };
  };
  /** Two keys alike: approved, frozen twice since (`frozen`), or approved. */
  const two = (frozen: boolean) => {
    const w = workspace();
    w.engine.defineResource({ key: WEB, rank: 1 });
    const early = w.bench.save();
    for (const key of [KEY, WEB]) {
      w.engine.requireApproval(w.closing(key));
      w.engine.approve({ ...opening(w, key), conditions: [{ id: "a", description: "x" }] }, { role: "admin", tokenId: "t" });
      if (frozen) for (let i = 0; i < 2; i++) w.engine.freezeApproval(w.closing(key), { role: "admin", tokenId: "t" });
    }
    return { w, early };
  };
  const damages: [string, boolean, string[]][] = [
    ["the whole record", true, WHOLE], ["its key, version or time", true, OTHER], ["its entries of freezes", true, ENTRIES], ["what ended the approval", true, ENDED], ["the reason of a freeze", true, FREEZES],
    ["the whole record, of an approved key", false, WHOLE], ["its key, version or time, of an approved key", false, OTHER], ["the approval in force", false, OPEN],
    ["the approval in force, on a frozen key", true, [set("$.open", "true"), `${set("$.freezes", "[]")}; ${set("$.open", "true")}`]],
  ];
  it.each(damages)("damage to %s: the key is closed, people can open it, and the other keys go on", (what, frozen, statements) => {
    const { w, early } = two(frozen);
    const [api, web] = [w.engine.approvals(KEY)[0], w.engine.approvals(WEB)[0]];
    const saved = w.bench.save();
    for (const statement of statements) {
      const hurt = () => {
        w.bench.putBack(saved);
        w.db.exec(statement);
        w.engine = new CoordinationEngine(w.bench.store, () => Date.parse("2030-01-02T00:00:00Z"));
      };
      const closed = (s: ApprovalState) => {
        expect(s.state, statement).toBe(frozen ? "frozen" : "none");
        expect(s.approval).toBeUndefined();
      };
      // Reading and listing. Nobody is shown fewer freezes, or a lower version.
      hurt();
      const now = w.engine.approvals(KEY)[0];
      closed(now);
      expect(now.version, statement).toBe(api.version);
      expect(now.freezes.map((f) => [f.version, f.count, f.reasons.length]), statement).toEqual(api.freezes.map((f) => [f.version, 1, 1]));
      for (const f of now.freezes) expect(w.engine.freezeReasons(KEY, f.version).reasons).toEqual(f.reasons);
      expect(w.engine.approvals().map((s) => s.key)).toEqual([KEY, WEB]);
      expect(w.engine.approvals(WEB)[0]).toEqual(web);
      // verify names this key only. It does not read the reasons.
      const { violations } = verifyStore(w.bench.store, 1);
      if (what !== "the reason of a freeze") expect(violations.map((v) => [v.invariant, v.message]), statement).toContainEqual(["approval_state", expect.stringContaining(`${KEY} (version ${api.version}) is damaged`)]);
      expect(violations.filter((v) => v.message.includes(WEB))).toEqual([]);
      // Freezing it, and another.
      expect(w.engine.freezeApproval(w.closing(WEB)).current.freezes).toHaveLength(web.freezes.length + 1);
      expect(w.engine.freezeApproval(w.closing()).current.freezes, statement).toHaveLength(api.freezes.length + 1);
      w.sound();
      // Opening it at once, and unmarking it.
      hurt();
      expect(w.engine.approve(opening(w))).toMatchObject({ status: "approved", current: { state: "approved" } });
      if (!violations.some((v) => v.message.includes(WEB))) w.sound();
      hurt();
      const { release: _release, ...leave } = opening(w);
      expect(w.engine.waiveApproval(leave).status).toBe("not_required");
      w.sound();
      // A restore, from it and to it.
      for (const to of ["early", "damaged"]) {
        hurt();
        w.restore(to === "early" ? early : w.bench.save(), readCarry(w.sql));
        for (const [key, was] of [[KEY, api], [WEB, web]] as const) {
          const after = w.engine.approvals(key)[0];
          expect(after.state, statement).toBe("frozen");
          expect(after.freezes.map((f) => f.version).slice(0, -1), statement).toEqual(was.freezes.map((f) => f.version));
          expect(w.engine.approve(opening(w, key)).status).toBe("approved");
        }
        w.sound();
      }
    }
  });

  it("a damaged record still says of freezes whose reasons are gone, as far as it can be read", () => {
    const { w } = two(true);
    w.db.exec(`DELETE FROM approval_freezes WHERE key = '${KEY}' AND version = (SELECT MIN(version) FROM approval_freezes WHERE key = '${KEY}')`);
    for (const damage of [set("$.ended", '"x"'), set("$.freezes[1].count", '"x"')]) {
      w.db.exec(damage);
      expect(w.engine.approvals(KEY)[0].freezes).toMatchObject([{ count: 1, lost: 1, reasons: [] }, { count: 1, reasons: [{ note: "why" }] }]);
    }
  });

  it("text where a row has a version or an entry stops nothing, and hides no number that was used", () => {
    for (const damage of ["entry = 'x'", "entry = 1", "entry = 99", "version = 'x'"]) {
      const { w, early } = two(true);
      const before = w.engine.approvals(KEY)[0];
      w.db.exec(`UPDATE approval_freezes SET ${damage} WHERE key = '${KEY}' AND version = ${before.version}`);
      w.db.exec(`UPDATE approvals SET record = '{' WHERE key = '${KEY}'`);
      const s = w.engine.approvals(KEY)[0];
      expect([s.state, s.version], damage).toEqual(["frozen", before.version]);
      const highest = Number(w.db.prepare("SELECT MAX(seq) AS v FROM ledger").get()!.v);
      const carry = readCarry(w.sql);
      expect(carry.ledgerSeq).toBe(highest);
      w.restore(early, carry);
      expect(w.engine.approve(opening(w)).status).toBe("approved");
      w.sound();
    }
    // The freeze of another key that only has a number, and SQLite's count is gone.
    const w = workspace();
    w.db.exec("INSERT INTO approvals (key, version, record) VALUES ('a', 'x', '{}'), ('b', 700, '{}')");
    w.db.exec("INSERT INTO approval_freezes (version, key, entry, freeze) VALUES ('x', 'a', 1, '{}'), (800, 'b', 800, '{}')");
    expect(readCarry(w.sql).ledgerSeq).toBe(800 + LEDGER_SEQ_JUMP);
  });

  it("a page of the newest freezes can end between two keys with the same number, and skips neither", () => {
    const w = workspace();
    const keys = ["a", "b", "c"];
    for (const key of keys) w.bench.store.putApproval({ key, version: 9, requiredSince: 1, freezes: [{ first: 5, version: 5, count: 1 }, { first: 7, version: 9, count: 3 }] });
    for (const version of [5, 7, 8, 9]) for (const key of keys) w.bench.store.addFreeze({ key, version, entry: version === 5 ? 5 : 7, at: 1, note: `${key}${version}` });
    const sql = new SqlApprovals(w.sql);
    for (let size = 1; size <= 13; size++) {
      const carried = w.bench.store.listApprovals().map(carryApproval);
      carryReasons(carried, (before, key) => sql.newestFreezes(before, key, size), 1_000_000);
      expect(carried.map((c) => c.freezes.map((e) => e.reasons.map((f) => f.note))), `pages of ${size}`).toEqual(keys.map((k) => [[`${k}5`], [`${k}9`, `${k}8`, `${k}7`]]));
    }
    // And with the page that a restore reads: 999 newer ones, and then the two with the same number.
    const x = workspace();
    for (const key of ["a", "b"]) x.bench.store.putApproval({ key, version: 1_004, requiredSince: 1, freezes: [{ first: 5, version: 1_004, count: key === "a" ? 1_000 : 1 }] });
    x.bench.store.transaction(() => {
      for (let i = 0; i < 1_000; i++) x.bench.store.addFreeze({ key: "a", version: 5 + i, entry: 5, at: 1, note: "x" });
      x.bench.store.addFreeze({ key: "b", version: 5, entry: 5, at: 1, note: "of b" });
    });
    expect(readCarry(x.sql).approvals!.map((c) => c.freezes[0].reasons.length)).toEqual([1_000, 1]);
  });

  it("opens a workspace that has approvals and no table for their old rows, and prunes it", () => {
    const { w } = two(true);
    w.db.exec("DROP TABLE approval_rows; DROP INDEX ledger_restores;");
    const rows = w.engine.approvals();
    w.bench.putBack(w.bench.save());
    w.engine = new CoordinationEngine(w.bench.store, () => Date.parse("2030-03-01T00:00:00Z"));
    w.engine.pruneRetention();
    expect(w.engine.approvals()).toEqual(rows);
    expect(w.bench.store.approvalRowCount()).toBe(8);
    w.db.exec("DELETE FROM counters WHERE name = 'approval_rows'"); // it can be counted again
    expect(w.bench.store.approvalRowCount()).toBe(8);
    w.sound();
  });

  it("the cost of planning and of a run does not grow with the ledger: no query reads a whole table", () => {
    const w = workspace();
    const plan = (query: string) => w.db.prepare(`EXPLAIN QUERY PLAN ${query}`).all().map((r) => String(r.detail));
    const seen = new Set<string>();
    const { storage } = w.bench.store as unknown as { storage: { sql: { exec: (query: string, ...b: unknown[]) => unknown } } };
    const { exec } = storage.sql;
    storage.sql = { exec: (query, ...b) => { seen.add(query); return exec(query, ...b); } };
    w.engine.updateSettings({ retention: { ledgerMaxAgeMs: HOUR } });
    w.engine.requireApproval(w.closing());
    w.useNumbersAndForget();
    const queries = [...seen].filter((q) => /^SELECT/.test(q) && /ledger|approval_rows/.test(q));
    expect(queries.length).toBeGreaterThan(4);
    for (const q of queries.filter((x) => !x.startsWith("SELECT COUNT"))) expect(plan(q.replaceAll("?", "1")).filter((d) => /SCAN (ledger|approval_rows)/.test(d)), q).toEqual([]);
  });

  it("opens a workspace from before approvals, and restores to a moment from before them", () => {
    const w = workspace();
    w.db.exec("DROP TABLE approvals; DROP TABLE approval_freezes; DROP TABLE approval_rows; DROP INDEX ledger_restores;");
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
