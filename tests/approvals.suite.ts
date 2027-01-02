import { describe, expect, it as vitestIt } from "vitest";
import { APPROVAL_LIMITS, ApprovalRefusedError, type ApprovalAnswer, type ApprovalState } from "../src/core/approvals";
import { AccessError, CoordinationEngine, type Principal } from "../src/core/engine";
import { GRANT_LIMITS } from "../src/core/grants";
import { verifyStore } from "../src/core/invariants";
import { InputError } from "../src/core/limits";
import type { RestoreCarry } from "../src/core/restore";
import type { Store } from "../src/core/store";
import { ESCALATION_KEY, type LedgerEvent } from "../src/core/types";
import { readCarry } from "../src/do/restore";
import { SqlStore } from "../src/do/sql-store";
import { randomRun } from "./approvals-random";

/** A store that can be put back to an earlier moment, as the platform does it: everything in it, and nothing else. */
export interface Bench {
  store: Store;
  save(): unknown;
  putBack(saved: unknown): void;
  /** What the service reads just before a restore. */
  carry(): RestoreCarry;
}

/** Over SQLite, in a Durable Object or in Node. It starts with an empty database. */
export function sqlBench(storage: Pick<DurableObjectStorage, "sql" | "transactionSync">): Bench {
  const { sql } = storage;
  type Saved = { tables: { name: string; sql: string; rows: Record<string, any>[] }[]; indexes: string[]; sequence: number };
  const master = (type: string) => sql.exec<{ name: string; sql: string }>("SELECT name, sql FROM sqlite_master WHERE type = ? AND sql IS NOT NULL AND name NOT LIKE 'sqlite%' AND name NOT LIKE '\\_cf%' ESCAPE '\\'", type).toArray();
  const sequence = () => Number(sql.exec("SELECT seq FROM sqlite_sequence WHERE name = 'ledger'").toArray()[0]?.seq ?? 0);
  const fresh = () => { for (const t of master("table")) sql.exec(`DROP TABLE ${t.name}`); }; // and with it SQLite's count of its rows
  fresh();
  const bench: Bench = {
    store: new SqlStore(storage as DurableObjectStorage),
    save: (): Saved => ({ tables: master("table").map((t) => ({ ...t, rows: sql.exec(`SELECT * FROM ${t.name}`).toArray() })), indexes: master("index").map((i) => i.sql), sequence: sequence() }),
    putBack(saved) {
      const { tables, indexes, sequence: count } = saved as Saved;
      fresh();
      for (const t of tables) {
        sql.exec(t.sql);
        for (const row of t.rows) sql.exec(`INSERT INTO ${t.name} (${Object.keys(row)}) VALUES (${Object.keys(row).map(() => "?")})`, ...Object.values(row));
      }
      for (const i of indexes) sql.exec(i);
      bench.store = new SqlStore(storage as DurableObjectStorage);
      bench.store.raiseLedgerFloor(count);
    },
    carry: () => readCarry(sql),
  };
  return bench;
}

/**
 * The approval record and its rules R1 to R8 and R12 to R14 (issue 173, docs/design.md "Approvals"), for every Store
 * implementation: tests/approvals.test.ts runs it over MemoryStore, tests/runtime/approvals.test.ts over SqlStore.
 */
export function approvalsSuite(makeBench: () => Bench, run: (fn: () => Promise<void>) => Promise<void> = (fn) => fn(), randomRuns = 300, pause: () => Promise<void> = async () => {}): void {
  const HOUR = 3_600_000;
  const DAY = 24 * HOUR;
  const KEY = "deploy:api";
  const ANNA: Principal = { role: "admin", tokenId: "t-anna" };
  const BEN: Principal = { role: "admin", tokenId: "t-ben" };
  let clock = 0;
  let n = 0;
  let bench: Bench;
  let engine: CoordinationEngine;
  const open = () => (engine = new CoordinationEngine(bench.store, () => clock, () => `id${++n}`));
  const it = (name: string, fn: () => void | Promise<void>, timeout?: number) =>
    vitestIt(name, () => run(async () => {
      clock = Date.parse("2030-01-01T00:00:00Z");
      n = 0;
      bench = makeBench();
      open();
      for (const key of [KEY, "deploy:web"]) engine.defineResource({ key, rank: 1 });
      await fn();
    }), timeout);

  const nonce = () => `n${++n}`;
  const closing = (key: string, reason: string) => ({ key, reason, nonce: nonce() });
  const mark = (key = KEY) => engine.requireApproval(closing(key, "production"), ANNA);
  const freeze = (reason = "errors rise", key = KEY, by = BEN) => engine.freezeApproval(closing(key, reason), by);
  const cancel = (reason = "wrong build", key = KEY) => engine.cancelApproval(closing(key, reason), ANNA);
  const stateOf = (key = KEY): ApprovalState => engine.approvals(key)[0];
  /** As the key is now: what somebody sends who has just looked. */
  const sight = (s: ApprovalState = stateOf()) => ({ seen: s.version, lifts: s.freezes.map((f) => f.version) });
  const approve = (over: Record<string, unknown> = {}, key = KEY) => engine.approve({ ...closing(key, "looks good"), release: "r42", ...sight(stateOf(key)), ...over }, ANNA);
  const waive = (over: Record<string, unknown> = {}, key = KEY) => engine.waiveApproval({ ...closing(key, "no longer needed"), ...sight(stateOf(key)), ...over }, ANNA);
  const rows = (key?: string): LedgerEvent[] => engine.ledger(0, 100_000).filter((e) => e.event.startsWith("approval_") && (key === undefined || e.key === key));
  const last = () => engine.ledger(0, 100_000).at(-1)!;
  const refused = (fn: () => unknown): ApprovalRefusedError => {
    const before = [engine.ledger(0, 100_000), engine.approvals()];
    try {
      fn();
    } catch (e) {
      if (!(e instanceof ApprovalRefusedError)) throw e;
      expect([engine.ledger(0, 100_000), engine.approvals()]).toEqual(before); // nothing was changed, and no row written
      return e;
    }
    throw new Error("not refused");
  };
  const field = (fn: () => unknown): string => {
    try {
      fn();
    } catch (e) {
      if (e instanceof InputError) return e.field;
      throw e;
    }
    throw new Error("not refused");
  };
  const restore = (saved: unknown, carry: RestoreCarry = bench.carry()) => {
    bench.putBack(saved);
    open();
    return engine.applyRestore(carry, { id: "r", target: { at: clock }, reason: "test" }, { role: "operator" });
  };
  const sound = () => expect(verifyStore(bench.store, clock)).toMatchObject({ ok: true, violations: [] });
  /** Lets the general limits remove every row that the ledger's own table has now. Approval rows stay, in theirs. */
  const emptyLedger = () => {
    engine.updateSettings({ retention: { ledgerMaxAgeMs: HOUR } });
    for (let i = 0; i < 12 && bench.store.ledgerBounds(); i++) {
      clock += HOUR;
      engine.pruneRetention();
    }
    expect(bench.store.ledgerBounds()).toBeUndefined();
  };

  describe("the table of states", () => {
    const reach: Record<string, () => void> = {
      not_required: () => {},
      none: () => void mark(),
      approved: () => { mark(); approve(); },
      frozen: () => { mark(); freeze(); },
      cancelled: () => { mark(); approve(); cancel(); },
    };
    const ask: Record<string, () => ApprovalAnswer> = { approve, freeze, cancel, waive, mark };
    // From, request, state afterwards, and the rows it writes. Without rows it is refused, with this code.
    const table: [string, string, string, string[] | string][] = [
      ["not_required", "approve", "not_required", "approval_not_required"],
      ["not_required", "freeze", "frozen", ["approval_required", "approval_frozen"]],
      ["not_required", "cancel", "not_required", "approval_not_required"],
      ["not_required", "waive", "not_required", "approval_not_required"],
      ["not_required", "mark", "none", ["approval_required"]],
      ["none", "approve", "approved", ["approval_given"]],
      ["none", "freeze", "frozen", ["approval_frozen"]],
      ["none", "cancel", "none", "nothing_approved"],
      ["none", "waive", "not_required", ["approval_not_required"]],
      ["none", "mark", "none", []],
      ["approved", "approve", "approved", ["approval_given"]],
      ["approved", "freeze", "frozen", ["approval_frozen"]],
      ["approved", "cancel", "cancelled", ["approval_cancelled"]],
      ["approved", "waive", "not_required", ["approval_not_required"]],
      ["approved", "mark", "approved", []],
      ["frozen", "approve", "approved", ["approval_given"]],
      ["frozen", "freeze", "frozen", ["approval_frozen"]],
      ["frozen", "cancel", "frozen", "nothing_approved"],
      ["frozen", "waive", "not_required", ["approval_not_required"]],
      ["frozen", "mark", "frozen", []],
      ["cancelled", "approve", "approved", ["approval_given"]],
      ["cancelled", "freeze", "frozen", ["approval_frozen"]],
      ["cancelled", "cancel", "cancelled", "nothing_approved"],
      ["cancelled", "waive", "not_required", ["approval_not_required"]],
      ["cancelled", "mark", "cancelled", []],
    ];
    for (const [from, request, to, written] of table) {
      it(`${from}, ${request}: ${to}`, () => {
        reach[from]();
        expect(stateOf().state).toBe(from);
        const before = rows().length;
        const version = stateOf().version;
        if (typeof written === "string") {
          const e = refused(() => (request === "approve" ? approve({ seen: 1, lifts: [] }) : request === "waive" ? waive({ seen: 1, lifts: [] }) : ask[request]()));
          expect([e.code, e.state, e.version]).toEqual([written, from, version]);
        } else {
          const answer = ask[request]();
          const added = rows().slice(before);
          expect(added.map((r) => r.event)).toEqual(written);
          // R2: the version is the number of the row.
          expect(answer.version).toBe(added.at(-1)?.seq ?? version);
          for (const r of added) expect(r).toMatchObject({ key: KEY, actor: { role: "admin" }, detail: expect.any(String) });
          expect(answer.current).toEqual(stateOf());
        }
        expect(stateOf().state).toBe(to);
        sound();
      });
    }
  });

  describe("versions", () => {
    it("R1, R2, R3: each change has the number of its own row, they rise over all keys, and only the latest approval is in force", () => {
      const versions = [mark(), mark("deploy:web"), approve(), approve({}, "deploy:web"), approve({ release: "r43" }), freeze(), approve({ release: "r42" }), cancel()].map((a) => a.version);
      expect(versions).toEqual([...versions].sort((a, b) => a - b));
      expect(new Set(versions).size).toBe(versions.length);
      expect(rows().map((r) => r.seq)).toEqual(versions);
      expect(rows(KEY).map((r) => r.approval?.previous)).toEqual([undefined, ...rows(KEY).slice(0, -1).map((r) => r.seq)]);
    });

    it("R3: an old version is not in force again after a freeze is lifted, a cancellation, or the same release again", () => {
      mark();
      const first = approve().version;
      freeze();
      const second = approve();
      expect(second.version).toBeGreaterThan(first);
      expect(second.current.approval).toMatchObject({ version: second.version, release: "r42" });
      cancel();
      expect(stateOf().approval).toBeUndefined();
      const third = approve();
      expect(third.current.approval!.version).toBe(third.version);
      expect(approve().replaced).toBe(third.version);
    });

    it("a row says what was approved, lifted and ended, and who decided", () => {
      mark();
      const conditions = [{ id: "staging-green", description: "Staging has no errors" }];
      const given = approve({ conditions });
      const row = last();
      expect(row).toMatchObject({ seq: given.version, event: "approval_given", key: KEY, detail: "looks good", actor: { role: "admin", tokenId: "t-anna" }, approval: { release: "r42", conditions } });
      const stop = freeze();
      expect(last()).toMatchObject({ event: "approval_frozen", actor: { tokenId: "t-ben" }, approval: { previous: given.version, ended: given.version } });
      approve();
      expect(last().approval).toEqual({ previous: stop.version, release: "r42", lifts: [stop.version] });
    });
  });

  describe("who", () => {
    it("R4: an agent can change nothing, and every person's credential can", () => {
      const agent: Principal = { role: "agent", tokenId: "t", agentId: "a" };
      mark();
      const before = engine.ledger(0, 100_000).length;
      const tries = [
        () => engine.requireApproval(closing(KEY, "x"), agent), () => engine.approve({ ...closing(KEY, "x"), release: "r", ...sight() }, agent), () => engine.freezeApproval(closing(KEY, "x"), agent),
        () => engine.cancelApproval(closing(KEY, "x"), agent), () => engine.waiveApproval({ ...closing(KEY, "x"), ...sight() }, agent),
      ];
      for (const t of tries) expect(t).toThrow(AccessError);
      for (const op of ["manage_approvals", "freeze_approval"] as const) expect(() => engine.authorize(agent, op)).toThrow(/agent token cannot/);
      expect(engine.ledger(0, 100_000)).toHaveLength(before);
      for (const by of [{ role: "operator" }, { role: "open" }, { role: "tenant_admin", tenantId: "acme" }, ANNA] as Principal[]) {
        engine.freezeApproval(closing(KEY, "x"), by);
        expect(last().actor).toMatchObject({ role: by.role });
      }
    });

    it("keeps the label of the token that decided", () => {
      const token = engine.issueToken({ role: "admin", tokenHash: "a".repeat(64), label: "Anna" });
      engine.requireApproval(closing(KEY, "x"), { role: "admin", tokenId: token.id });
      engine.freezeApproval(closing(KEY, "stop"), { role: "admin", tokenId: token.id });
      expect(stateOf().freezes[0].reasons[0].actor).toEqual({ role: "admin", tokenId: token.id, label: "Anna" });
    });
  });

  describe("opening needs full sight", () => {
    it("R5: an approval or unmarking by somebody who has not seen the latest change is refused", () => {
      mark();
      const old = sight();
      approve();
      cancel();
      for (const open of [() => approve(old), () => waive(old)]) {
        expect(refused(open)).toMatchObject({ code: "approval_changed", state: "cancelled", version: stateOf().version, entries: [] });
      }
      expect(field(() => approve({ seen: undefined }))).toBe("seen");
    });

    it("R6: of two open freezes both have to be named, with the right `seen`", () => {
      mark();
      const [a, b] = [freeze("one").version, freeze("two").version];
      for (const open of [approve, waive]) {
        expect(refused(() => open({ seen: b, lifts: [b] }))).toMatchObject({ code: "freezes_not_named", lifts: { missing: [a], extra: [] }, entries: [a, b] });
        expect(refused(() => open({ seen: b, lifts: [a] })).lifts).toEqual({ missing: [b], extra: [] });
        expect(refused(() => open({ seen: b, lifts: undefined })).lifts).toEqual({ missing: [a, b], extra: [] });
        expect(refused(() => open({ seen: b, lifts: [a, b, b + 1] })).lifts).toEqual({ missing: [], extra: [b + 1] });
      }
      expect(approve({ seen: b, lifts: [b, a, a] })).toMatchObject({ status: "approved", lifted: [a, b] });
    });

    it("a refusal has numbers and no person's text", () => {
      mark();
      freeze("PERSONAL TEXT");
      const e = refused(() => approve({ lifts: [] }));
      expect(JSON.stringify(e) + e.message).not.toContain("PERSONAL TEXT");
    });
  });

  describe("H1: every answer shows the whole state", () => {
    it("is the state after the change, in every answer and in a repeat", () => {
      engine.defineGrantTarget({ resource: "db1", keys: [KEY] }, "ws");
      const requests: [(i: any) => ApprovalAnswer, () => Record<string, unknown>][] = [
        [(i) => engine.requireApproval(i, ANNA), () => ({})],
        [(i) => engine.approve(i, ANNA), () => ({ release: "r42", ...sight() })],
        [(i) => engine.freezeApproval(i, ANNA), () => ({})],
        [(i) => engine.approve(i, ANNA), () => ({ release: "r43", ...sight() })],
        [(i) => engine.cancelApproval(i, ANNA), () => ({})],
        [(i) => engine.waiveApproval(i, ANNA), () => sight()],
      ];
      for (const [send, more] of requests) {
        const request = { ...closing(KEY, "why"), ...more() };
        const answer = send(request);
        expect(answer.current).toEqual(stateOf());
        expect(answer.current.targets).toEqual(["db1"]);
        expect(answer.current.version).toBe(answer.status === "not_required" ? undefined : answer.version);
        const { current, ...first } = answer;
        expect(send(request)).toEqual({ ...first, repeated: true, current });
      }
    });

    it("a freeze after a cancellation that its author never saw shows who cancelled, and why", () => {
      mark();
      const given = approve(); // Anna approves
      engine.cancelApproval(closing(KEY, "the build is wrong"), BEN); // Ben cancels, and Anna does not hear of it
      const answer = engine.freezeApproval(closing(KEY, "errors rise"), ANNA);
      expect(answer.current).toMatchObject({
        state: "frozen", version: answer.version,
        ended: { how: "cancelled", approval: given.version, release: "r42", note: "the build is wrong", actor: { tokenId: "t-ben" } },
        freezes: [{ version: answer.version, count: 1, reasons: [{ note: "errors rise" }] }],
      });
      expect(approve(sight(answer.current)).status).toBe("approved"); // and now she knows it
    });

    it("says what ended the last approval until the next one, also if several freezes follow", () => {
      mark();
      const given = approve();
      const stop = freeze("first");
      freeze("second");
      expect(stateOf().ended).toMatchObject({ how: "frozen", version: stop.version, approval: given.version, note: "first", actor: { tokenId: "t-ben" } });
      expect(approve().current.ended).toBeUndefined();
    });
  });

  describe("freezes", () => {
    it("H4, R7: 200 freezes: none is refused, from the 21st on they join, and every reason comes back", () => {
      mark();
      const versions: number[] = [];
      for (let i = 1; i <= 200; i++) {
        const a = freeze(`reason ${i}`);
        versions.push(a.version);
        expect(a.joined).toBe(i > 20 ? i - 19 : undefined);
        if (i === 20 || i === 21) expect(a.current.freezes.map((f) => f.count)).toEqual([...Array(19).fill(1), i - 19]);
      }
      expect(new Set(versions).size).toBe(200);
      const { freezes, version } = stateOf();
      expect(freezes).toHaveLength(20);
      const joined = freezes[19];
      expect(joined).toMatchObject({ version, count: 181, more: 131 });
      const read = [...joined.reasons];
      for (let more = joined.more!; more > 0; ) {
        const page = engine.freezeReasons(KEY, joined.version, read.at(-1)!.version);
        expect(page.reasons.length).toBe(Math.min(100, more));
        read.push(...page.reasons);
        more = page.more;
      }
      expect(read.map((r) => r.note)).toEqual(Array.from({ length: 181 }, (_, i) => `reason ${200 - i}`));
      expect(approve().lifted).toHaveLength(20); // naming the entry lifts all in it
      expect(stateOf().freezes).toEqual([]);
      sound();
    });

    it("H4: whoever saw an entry before another freeze joined it is refused", () => {
      mark();
      for (let i = 0; i < 20; i++) freeze();
      const before = sight();
      freeze("the 21st");
      expect(refused(() => approve(before)).code).toBe("approval_changed");
      expect(refused(() => approve({ ...before, seen: stateOf().version })).code).toBe("freezes_not_named");
    });

    it("H4, R7: a key that is not marked is marked first, also when 100 keys are marked; only marking has that limit", () => {
      for (let i = 0; i < APPROVAL_LIMITS.keys; i++) {
        engine.defineResource({ key: `k${i}`, rank: 1 });
        mark(`k${i}`);
      }
      expect(refused(() => mark()).code).toBe("limit_reached");
      const before = rows().length;
      const a = freeze();
      expect(a).toMatchObject({ status: "frozen", marked: true });
      expect(rows().slice(before).map((r) => [r.event, r.approval?.previous])).toEqual([["approval_required", undefined], ["approval_frozen", a.version - 1]]);
      expect(mark()).toMatchObject({ status: "unchanged", version: a.version }); // it is marked now
      expect(freeze()).not.toHaveProperty("marked");
    });

    it("a key that is not defined is refused, so that a typing error is noticed", () => {
      for (const stop of [() => mark("deploy:apy"), () => freeze("x", "deploy:apy")]) expect(refused(stop).code).toBe("unknown_resource");
    });

    it("R7: does not depend on what its author has seen, and ends the approval that is in force", () => {
      mark();
      approve();
      const given = approve({ release: "r43" });
      expect(freeze()).toMatchObject({ ended: { version: given.version, release: "r43" } });
      expect(field(() => engine.freezeApproval({ ...closing(KEY, "x"), seen: 1 }, ANNA))).toBe("body"); // it does not even ask
    });

    it("names conditions that are no longer true, and says which the approval does not have", () => {
      mark();
      approve({ conditions: [{ id: "staging-green", description: "Staging has no errors" }] });
      const a = engine.freezeApproval({ ...closing(KEY, "x"), conditions: ["staging-green", "other"] }, ANNA);
      expect(a.unknownConditions).toEqual(["other"]);
      expect(a.current.freezes[0].reasons[0].conditions).toEqual(["staging-green", "other"]);
      expect(last().approval!.broken).toEqual(["staging-green", "other"]);
    });

    it("gives the reasons of an entry by any version it has had, and refuses one that is not open", () => {
      mark();
      for (let i = 0; i < 20; i++) freeze();
      const was = stateOf().freezes[19].version;
      freeze();
      expect(engine.freezeReasons(KEY, was)).toMatchObject({ entry: stateOf().version, count: 2, more: 0 });
      expect(field(() => engine.freezeReasons(KEY, stateOf().version! + 1))).toBe("entry");
      expect(field(() => engine.freezeReasons("deploy:web", was))).toBe("entry");
    });
  });

  it("R8: a cancellation ends whichever approval is in force", () => {
    mark();
    approve();
    const newer = approve({ release: "r43" });
    expect(cancel()).toMatchObject({ status: "cancelled", ended: { version: newer.version, release: "r43" } });
  });

  it("H5: answers and states name the grant targets that cover the key now", () => {
    expect(mark()).toMatchObject({ targets: [], current: { targets: [] } });
    for (const resource of ["db1", "db2"]) engine.defineGrantTarget({ resource, keys: [KEY] }, "ws");
    engine.defineGrantTarget({ resource: "db3", keys: ["deploy:web"] }, "ws");
    expect(freeze()).toMatchObject({ targets: ["db1", "db2"], current: { targets: ["db1", "db2"] } });
    engine.removeGrantTarget("db1");
    expect(stateOf().targets).toEqual(["db2"]);
    expect(engine.approvals().map((s) => [s.key, s.targets])).toEqual([[KEY, ["db2"]]]);
  });

  describe("R12: repeats", () => {
    it("the same request again changes nothing, and shows the state of now", () => {
      mark();
      const request = { ...closing(KEY, "errors rise") };
      const first = engine.freezeApproval(request, ANNA);
      approve();
      const before = engine.ledger(0, 100_000);
      const again = engine.freezeApproval(request, BEN);
      expect(again).toMatchObject({ status: "frozen", version: first.version, repeated: true, current: { state: "approved" } });
      expect(engine.ledger(0, 100_000)).toEqual(before);
    });

    it("the same nonce with other content, for another key or for another operation is refused", () => {
      mark();
      mark("deploy:web");
      const request = { key: KEY, reason: "errors rise", nonce: "shared" };
      engine.freezeApproval(request, ANNA);
      const others = [
        () => engine.freezeApproval({ ...request, reason: "another" }, BEN),
        () => engine.freezeApproval({ ...request, key: "deploy:web" }, BEN),
        () => engine.freezeApproval({ ...request, conditions: ["x"] }, BEN),
        () => engine.cancelApproval(request, BEN),
        () => engine.requireApproval(request, BEN),
        () => engine.waiveApproval({ ...request, ...sight() }, BEN),
      ];
      for (const send of others) expect(refused(send).code).toBe("nonce_reused");
      const given = { ...closing(KEY, "ok"), release: "r42", ...sight() };
      engine.approve(given, ANNA);
      for (const over of [{ release: "r43" }, { seen: given.seen! + 1 }, { lifts: [] }, { conditions: [{ id: "a", description: "b" }] }]) expect(refused(() => engine.approve({ ...given, ...over }, ANNA)).code).toBe("nonce_reused");
    });

    it("a refused request is not remembered: the same nonce works afterwards", () => {
      const request = { ...closing(KEY, "ok"), release: "r42" };
      mark();
      refused(() => engine.approve({ ...request, seen: 1 }, ANNA));
      expect(engine.approve({ ...request, ...sight() }, ANNA)).not.toHaveProperty("repeated");
    });

    it("after the retry window a repeat is a new request: an approval is refused, and a freeze freezes again", () => {
      mark();
      const given = { ...closing(KEY, "ok"), release: "r42", ...sight() };
      const stop = closing(KEY, "stop");
      engine.approve(given, ANNA);
      const first = engine.freezeApproval(stop, ANNA);
      clock += DAY + 1;
      engine.pruneRetention();
      expect(refused(() => engine.approve(given, ANNA)).code).toBe("approval_changed");
      expect(engine.freezeApproval(stop, ANNA).version).toBeGreaterThan(first.version);
      expect(stateOf().freezes).toHaveLength(2);
    });

    it("an agent's claim with the same nonce is another thing, whatever it calls itself", () => {
      mark();
      const request = { key: KEY, reason: "stop", nonce: "same" };
      const a = engine.registerAgent("a").id;
      engine.claim({ agentId: a, key: KEY, nonce: "same" });
      engine.claim({ agentId: "approvals", key: KEY, nonce: "same" }); // no such agent, as in open mode
      expect(() => engine.claim({ agentId: " approvals", key: KEY, nonce: "same" })).toThrow(InputError);
      expect(engine.freezeApproval(request, ANNA)).not.toHaveProperty("repeated");
    });
  });

  describe("R13: leases and approvals do not touch each other", () => {
    it("nothing that happens to a lease, an agent, a token, a rank or a target changes an approval", () => {
      engine.defineGrantTarget({ resource: "db1", keys: [KEY] }, "ws");
      const token = engine.issueToken({ role: "admin", tokenHash: "a".repeat(64), label: "Anna" });
      mark();
      engine.approve({ ...closing(KEY, "ok"), release: "r42", ...sight() }, { role: "admin", tokenId: token.id });
      const { targets: _t, ...before } = stateOf();
      const [a, b] = [engine.registerAgent("a").id, engine.registerAgent("b").id];
      const held = (agentId: string) => {
        const r = engine.claim({ agentId, key: KEY, nonce: nonce() });
        if (r.status !== "granted") throw new Error(r.status);
        return r.lease;
      };
      engine.release(a, held(a).id);
      const lease = held(a);
      clock += 4 * 60_000;
      expect(engine.takeover({ agentId: b, leaseId: lease.id, probeConfirmedFree: true, nonce: nonce() }).status).toBe("granted");
      clock += HOUR;
      engine.expireStale();
      engine.revokeAgent(b);
      engine.revokeToken(token.id);
      engine.defineResource({ key: KEY, rank: 7, description: "again" });
      engine.removeGrantTarget("db1");
      const { targets, ...after } = stateOf();
      expect([after, targets]).toEqual([before, []]);
    });

    it("nothing that happens to an approval changes a lease, a fencing token, or what a claim is told", () => {
      // The same steps of agents, once with approvals of the key in between and once without.
      const steps = (between: () => void) => {
        bench = makeBench();
        n = 0;
        open();
        engine.defineResource({ key: KEY, rank: 1 });
        const a = engine.registerAgent("a").id;
        const replies: unknown[] = [];
        const claim = (i: number) => { const r = engine.claim({ agentId: a, key: KEY, nonce: `claim${i}` }); replies.push(r); return r.status === "granted" ? r.lease.id : ""; };
        const lease = claim(1);
        between();
        replies.push(engine.heartbeat(a), engine.holders(KEY), engine.state(), bench.store.lastFencingToken(), engine.release(a, lease));
        claim(2);
        const others = engine.ledger(0, 1000).filter((e) => !e.event.startsWith("approval_")).map(({ seq: _seq, ...e }) => e);
        return JSON.stringify([replies, others]).replace(/id\d+/g, "id");
      };
      const all = () => { mark(); approve(); freeze(); approve(); cancel(); waive(); freeze(); };
      expect(steps(all)).toBe(steps(() => {}));
    });

    it("grants are signed as before, also for a frozen key: nothing checks an approval yet", () => {
      engine.defineGrantTarget({ resource: "db1", keys: [KEY] }, "ws");
      const a = engine.registerAgent("a").id;
      const r = engine.claim({ agentId: a, key: KEY, nonce: nonce() });
      if (r.status !== "granted") throw new Error(r.status);
      const grant = () => engine.decideGrant({ agentId: a, leaseId: r.lease.id, resource: "db1", epoch: "e1" });
      const before = grant();
      const stop = freeze();
      expect(grant()).toEqual(before);
      expect(stop.oldGrantsEndBy).toBe(clock + GRANT_LIMITS.maxLifeMs);
    });
  });

  describe("what a request may contain", () => {
    it("refuses fields it does not know, and keys, releases, conditions, reasons and numbers that break a limit", () => {
      mark();
      const text = (length: number) => "x".repeat(length);
      for (const [over, want] of [
        [{ lift: [] }, "body"], [{ release: "" }, "release"], [{ release: "r 42" }, "release"], [{ release: text(201) }, "release"], [{ release: undefined }, "release"],
        [{ reason: undefined }, "reason"], [{ reason: " " }, "reason"], [{ reason: "two\nlines" }, "reason"], [{ reason: text(513) }, "reason"], [{ reason: `alm_${text(43)}` }, "reason"],
        [{ seen: "5" }, "seen"], [{ seen: 1.5 }, "seen"], [{ lifts: 5 }, "lifts"], [{ lifts: ["5"] }, "lifts"],
        [{ conditions: [{ id: "A", description: "x" }] }, "conditions"], [{ conditions: [{ id: "a", description: "x" }, { id: "a", description: "y" }] }, "conditions"],
        [{ conditions: Array.from({ length: 11 }, (_, i) => ({ id: `c${i}`, description: "x" })) }, "conditions"], [{ conditions: ["a"] }, "conditions"],
        // An age is not known yet, so nobody may believe in one.
        [{ conditions: [{ id: "a", description: "x", maxAgeMs: 5 }] }, "conditions"],
        [{ conditions: [{ id: "a", description: text(201) }] }, "description"], [{ conditions: [{ id: "a", description: "a\u200bb" }] }, "description"],
        [{ nonce: undefined }, "nonce"],
      ] as [Record<string, unknown>, string][]) expect([over, field(() => approve(over))]).toEqual([over, want]);
      for (const key of ["path:src/", ESCALATION_KEY, text(257), "", undefined]) expect(field(() => engine.freezeApproval({ key, reason: "x", nonce: "n" }, ANNA))).toBe("key");
      const conditions = Array.from({ length: 10 }, (_, i) => ({ id: `c${i}`, description: text(200) }));
      expect(approve({ release: `v1.2/a@sha256:${text(180)}`, reason: text(512), conditions }).current.approval!.conditions).toEqual(conditions);
    });
  });

  describe("R14: restore", () => {
    const frozenBy = (how: string) => expect.objectContaining({ count: 1, reasons: [expect.objectContaining({ note: how })] });
    const RESTORED = "The workspace was restored to an earlier moment.";

    it("a key marked only then, only just before, or both is marked and frozen, and nothing is approved", () => {
      for (const key of ["then", "since", "both"]) engine.defineResource({ key, rank: 1 });
      mark("then"); approve({}, "then");
      mark("both"); approve({}, "both");
      const saved = bench.save();
      waive({}, "then");
      engine.defineResource({ key: "new", rank: 1 });
      for (const key of ["since", "new"]) { mark(key); approve({}, key); }
      const highest = last().seq!;
      restore(saved);
      const states = engine.approvals();
      expect(states.map((s) => [s.key, s.state, s.freezes.length])).toEqual(["both", "new", "since", "then"].map((k) => [k, "frozen", 1]));
      for (const s of states) {
        expect(s.version).toBeGreaterThan(highest);
        expect(s.freezes[0]).toEqual(frozenBy(RESTORED));
        expect(s.ended).toMatchObject({ how: "restored", release: "r42", actor: { role: "operator" } });
        expect(approve({}, s.key).status).toBe("approved");
      }
      const restoredRows = rows().filter((r) => r.detail === RESTORED);
      expect(restoredRows).toHaveLength(4);
      expect(restoredRows[0].seq).toBeGreaterThan(engine.ledger(0, 1000).find((r) => r.event === "workspace_restored")!.seq!);
      sound();
    });

    it("the open freezes are those of both moments, each once, and a new one", () => {
      mark();
      freeze("both know it");
      const saved = bench.save();
      freeze("only just before");
      restore(saved);
      expect(stateOf().freezes).toEqual(["both know it", "only just before", RESTORED].map(frozenBy));
      // A freeze that was lifted since comes back: somebody has to look at it again.
      bench = makeBench(); open(); engine.defineResource({ key: KEY, rank: 1 });
      mark();
      freeze("lifted since");
      const before = bench.save();
      approve();
      freeze("new");
      restore(before);
      expect(stateOf().freezes).toEqual(["lifted since", "new", RESTORED].map(frozenBy));
      sound();
    });

    it("M4: 20 entries and a restore make 21, and an approval can name them all; the next freeze joins the last", () => {
      mark();
      const saved = bench.save();
      for (let i = 0; i < 20; i++) freeze();
      restore(saved);
      expect(stateOf().freezes).toHaveLength(21);
      expect(freeze()).toMatchObject({ joined: 2 });
      expect(approve()).toMatchObject({ status: "approved", lifted: { length: 21 } });
      sound();
    });

    it("counts joined freezes that both moments know once, and keeps all of their reasons", () => {
      mark();
      for (let i = 1; i <= 25; i++) freeze(`reason ${i}`);
      const saved = bench.save();
      for (let i = 26; i <= 40; i++) freeze(`reason ${i}`);
      restore(saved);
      const { freezes } = stateOf();
      expect(freezes.map((f) => f.count)).toEqual([...Array(19).fill(1), 21, 1]);
      expect(freezes[19].reasons.map((r) => r.note)).toEqual(Array.from({ length: 21 }, (_, i) => `reason ${40 - i}`));
      sound();
    });

    it("says how many reasons are missing if there was no room for them, and keeps those that the restored state has", () => {
      mark();
      for (let i = 1; i <= 25; i++) freeze(`reason ${i}`);
      const saved = bench.save();
      for (let i = 26; i <= 40; i++) freeze(`reason ${i}`);
      const carry = bench.carry();
      for (const e of carry.approvals![0].freezes) e.reasons = [];
      restore(saved, carry);
      expect(stateOf().freezes[19]).toMatchObject({ count: 21, lost: 15 });
      expect(stateOf().freezes[19].reasons.map((r) => r.note)).toEqual(Array.from({ length: 6 }, (_, i) => `reason ${25 - i}`));
      sound();
      // The number is not forgotten by the next restore, nor counted twice.
      const again = bench.save();
      restore(again);
      expect(stateOf().freezes[19]).toMatchObject({ count: 21, lost: 15 });
      sound();
    });

    for (const room of [0, 250]) it(`an entry that both moments have, grown in one of them, counts once if its reasons were left behind (room for ${room} bytes)`, () => {
      const limits = APPROVAL_LIMITS as { carriedBytes: number };
      const { carriedBytes } = limits;
      const count = () => stateOf().freezes.reduce((sum, f) => sum + f.count, 0);
      const ranges = () => bench.store.getApproval(KEY)!.freezes;
      mark();
      const first = bench.save();
      for (let i = 1; i <= 22; i++) freeze(`reason ${i}`);
      const second = bench.save(); // the last entry has 3 freezes
      for (let i = 23; i <= 30; i++) freeze(`reason ${i}`); // and now 11
      const last = stateOf().version;
      limits.carriedBytes = room;
      try {
        restore(first); // 1: to before the freezes. Most reasons are left behind
      } finally {
        limits.carriedBytes = carriedBytes;
      }
      expect(count()).toBe(31);
      const kept = stateOf().freezes[19].reasons.map((r) => r.note);
      expect(kept).toEqual(room === 0 ? [] : ["reason 30", "reason 29"]);
      const third = bench.save();
      approve(); // 2: a person opens the key
      restore(second); // 3: to the moment when the entry was shorter
      expect(ranges()[19]).toMatchObject({ count: 3 });
      const undo = bench.save();
      restore(third); // 4: both states have the entry, with another version
      expect(count()).toBe(33); // 30, and one for each restore
      expect(ranges()).toHaveLength(23);
      expect(ranges()[19]).toEqual({ first: ranges()[18].version + 1, version: last, count: 11, lost: 8 - kept.length });
      expect(stateOf().freezes[19].reasons.map((r) => r.note)).toEqual([...kept, "reason 22", "reason 21", "reason 20"]); // those of both
      sound();
      restore(undo); // this one failed for good
      expect(count()).toBe(34);
      expect(ranges()[19]).toMatchObject({ version: last, count: 11, lost: 8 - kept.length });
      sound();
      expect(approve().status).toBe("approved");
      sound();
    });

    it("a stored record whose entries overlap does not stop a restore: no freeze is lost, and the key is closed", () => {
      mark();
      const v = ["one", "two", "three", "four"].map((reason) => freeze(reason).version);
      const entry = (from: number, to: number, count = to - from + 1, lost?: number) => ({ first: v[from], version: v[to], count, ...(lost ? { lost } : {}) });
      const good = { record: bench.store.getApproval(KEY)!, freezes: bench.store.freezesOf(KEY) };
      // The entries, how many of the freezes still have a row, and how many are then said to be lost.
      for (const [freezes, rows, lost] of [
        [[entry(0, 1), entry(0, 3, 4, 4)], 2, 2], // one entry twice, as a restore once left it
        [[entry(0, 2), entry(1, 3)], 4, 0],
        [[entry(0, 3), entry(1, 1), entry(2, 2)], 4, 0],
        [[entry(0, 2, 3, 3), entry(1, 3, 3, 3)], 0, 4], // not more than there can be
      ] as const) {
        bench.store.deleteFreezes(KEY);
        for (const f of good.freezes.slice(0, rows)) bench.store.addFreeze(f);
        bench.store.putApproval({ ...good.record, freezes: [...freezes] });
        expect(verifyStore(bench.store, clock).violations.map((x) => x.message)).toContainEqual(expect.stringContaining("entries of freezes that overlap"));
        restore(bench.save());
        const [all, own] = stateOf().freezes;
        expect(all).toMatchObject({ version: v[3], count: 4 });
        expect(all.lost ?? 0).toBe(lost);
        expect(all.reasons.map((r) => r.note)).toEqual(["one", "two", "three", "four"].slice(0, rows).reverse());
        expect(own).toEqual(frozenBy(RESTORED));
        expect(stateOf().state).toBe("frozen");
        sound();
        expect(approve().status).toBe("approved");
      }
    });

    it("two keys can have a freeze with the same number, and a restore keeps both", () => {
      // An older version of the service, which carried no number, put the workspace back. So a number was used again.
      const WEB = "deploy:web";
      for (const key of [KEY, WEB]) mark(key);
      const first = bench.save();
      const { version } = freeze("of api");
      const second = bench.save();
      bench.putBack(first);
      open();
      expect(freeze("of web", WEB).version).toBe(version);
      for (const to of [second, bench.save()]) {
        restore(to);
        for (const [key, reason] of [[KEY, "of api"], [WEB, "of web"]]) expect(stateOf(key).freezes[0]).toMatchObject({ version, count: 1, reasons: [{ version, note: reason }] });
        sound();
      }
      // In one store: two keys may share a number, and one key may not have it twice. Lifting those of one key leaves the other's.
      expect(() => bench.store.addFreeze(bench.store.freezesOf(KEY)[0])).toThrow();
      approve();
      expect(stateOf(WEB).freezes[0].reasons.map((r) => r.note)).toEqual(["of web"]);
    });

    it("cuts carried reasons to 100 characters, and keeps the whole text of one that the restored state has", () => {
      mark();
      freeze("a".repeat(300));
      const saved = bench.save();
      freeze("b".repeat(300));
      approve();
      cancel("c".repeat(300));
      freeze("d".repeat(300));
      restore(saved);
      expect(stateOf().freezes.map((f) => f.reasons[0].note)).toEqual(["a".repeat(300), `${"d".repeat(100)}…`, RESTORED]);
      expect(stateOf().ended).toMatchObject({ how: "cancelled", note: `${"c".repeat(100)}…` }); // the cancellation is not forgotten
    });

    it("twice in a row, and then an undo: no number twice, and every freeze once", () => {
      mark();
      approve();
      const first = bench.save();
      freeze("a");
      const second = bench.save();
      approve();
      const used = new Set(rows().map((r) => r.seq));
      const fresh = () => { const now = rows().filter((r) => r.detail === RESTORED).at(-1)!.seq!; expect(used.has(now)).toBe(false); used.add(now); };
      restore(first); fresh();
      const undo = bench.save();
      restore(first); fresh();
      expect(stateOf().freezes.map((f) => f.reasons[0].note)).toEqual([RESTORED, RESTORED]);
      restore(undo); fresh();
      expect(stateOf().freezes.map((f) => f.reasons[0].note)).toEqual([RESTORED, RESTORED, RESTORED]);
      restore(second); fresh();
      expect(stateOf().freezes.map((f) => f.reasons[0].note)).toEqual(["a", RESTORED, RESTORED, RESTORED, RESTORED]);
      approve();
      sound();
    });

    it("a carry of an older version of the service, without approvals, closes what the restored state has", () => {
      mark();
      approve();
      const saved = bench.save();
      const { approvals: _approvals, ...carry } = bench.carry();
      restore(saved, carry);
      expect(stateOf()).toMatchObject({ state: "frozen", ended: { how: "restored" } });
      sound();
    });

    it("R12: what was accepted before the restore is not remembered: an approval is refused, a freeze freezes again", () => {
      mark();
      const given = { ...closing(KEY, "ok"), release: "r42", ...sight() };
      const stop = closing(KEY, "stop");
      engine.approve(given, ANNA);
      engine.freezeApproval(stop, ANNA);
      restore(bench.save());
      expect(refused(() => engine.approve(given, ANNA)).code).toBe("approval_changed");
      expect(engine.freezeApproval(stop, ANNA)).not.toHaveProperty("repeated");
    });

    it("a marked key whose resource is gone can still be frozen, and opened", () => {
      const saved = bench.save();
      engine.defineResource({ key: "new", rank: 1 });
      mark("new");
      restore(saved);
      expect(freeze("x", "new").status).toBe("frozen");
      expect(approve({}, "new").status).toBe("approved");
    });

    it("M1: no number twice when retention has emptied the ledger before the restore", () => {
      mark("deploy:web");
      const saved = bench.save();
      mark(); approve(); freeze(); approve();
      const highest = waive().version;
      emptyLedger();
      restore(saved);
      expect(mark().version).toBeGreaterThan(highest);
      sound();
    });
  });

  describe("verify", () => {
    it("notices a record that breaks a rule", () => {
      mark();
      approve();
      const good = bench.store.getApproval(KEY)!;
      const broken = {
        "both in force and frozen": { ...good, freezes: [{ first: good.version, version: good.version, count: 1, lost: 1 }] },
        "does not match": { ...good, version: good.version - 1, open: { ...good.open!, version: good.version - 1 } },
        "is not the latest change": { ...good, open: { ...good.open!, version: 1 } },
        "rows of open freezes": { ...good, open: undefined, freezes: [{ first: good.version, version: good.version, count: 2 }] },
        "entries of freezes that overlap": { ...good, open: undefined, freezes: [{ first: 1, version: 3, count: 1, lost: 1 }, { first: 3, version: good.version, count: 1, lost: 1 }] },
      };
      for (const [what, record] of Object.entries(broken)) {
        bench.store.putApproval(record);
        const { violations } = verifyStore(bench.store, clock);
        expect(violations.map((v) => v.message), what).toContainEqual(expect.stringContaining(what));
        expect(violations.every((v) => v.invariant === "approval_state")).toBe(true);
      }
      bench.store.deleteApproval(KEY);
      expect(verifyStore(bench.store, clock).violations).toMatchObject([{ invariant: "approval_state", message: expect.stringContaining("has no record") }]);
    });
  });

  it(`random requests, repeats, retention and restores: what must never happen does not (${randomRuns} runs)`, async () => {
    const seen: Record<string, number> = {};
    for (let seed = 1; seed <= randomRuns; seed++) {
      const { problem, log, counts } = randomRun(seed, 60, makeBench());
      if (problem) throw new Error(`seed ${seed}: ${problem}\n${log.join("\n")}`);
      for (const [k, v] of Object.entries(counts)) seen[k] = (seen[k] ?? 0) + v;
      await pause();
    }
    // The runs reach what they are for.
    for (const k of ["approve", "freeze", "cancel", "waive", "joined", "repeated", "restore", "emptied", "left behind", "moved", "approval row deleted", "limits changed", "approval_changed", "freezes_not_named", "nonce_reused"]) expect(seen[k], k).toBeGreaterThan(0);
  }, 180_000);
}
