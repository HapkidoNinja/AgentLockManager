import { describe, expect, it as vitestIt, vi } from "vitest";
import { CoordinationEngine, type Principal } from "../src/core/engine";
import { verifyStore, VERIFY_LEDGER_LIMIT } from "../src/core/invariants";
import { InputError } from "../src/core/limits";
import { APPROVAL_ROW_EVENTS, DEFAULT_RETENTION, PRUNE_BATCH, type RetentionPolicy } from "../src/core/retention";
import { historyComplete } from "../src/core/token-history";
import type { LedgerEvent } from "../src/core/types";
import type { Bench } from "./approvals.suite";

/**
 * How long approval rows are kept (issue 173, docs/design.md "Retention"), for every Store implementation:
 * tests/approvals.test.ts runs it over MemoryStore and over SqlStore in Node, tests/runtime/approvals.test.ts over SqlStore in
 * the Workers runtime.
 */
export function approvalRowsSuite(makeBench: () => Bench, run: (fn: () => Promise<void>) => Promise<void> = (fn) => fn()): void {
  const HOUR = 3_600_000;
  const DAY = 24 * HOUR;
  const YEAR = 365 * DAY;
  const KEY = "deploy:api";
  const WEB = "deploy:web";
  const ANNA: Principal = { role: "admin", tokenId: "t-anna" };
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
      for (const key of [KEY, WEB]) engine.defineResource({ key, rank: 1 });
      await fn();
    }), timeout);

  const closing = (key: string) => ({ key, reason: "why", nonce: `n${++n}` });
  const sight = (key: string) => {
    const s = engine.approvals(key)[0];
    return { ...closing(key), seen: s.version, lifts: s.freezes.map((f) => f.version) };
  };
  const mark = (key = KEY) => engine.requireApproval(closing(key), ANNA).version;
  const approve = (key = KEY) => engine.approve({ ...sight(key), release: "r42" }, ANNA).version;
  const freeze = (key = KEY) => engine.freezeApproval(closing(key), ANNA).version;
  const waive = (key = KEY) => engine.waiveApproval(sight(key), ANNA).version;
  const retain = (input: Partial<RetentionPolicy>) => (engine.updateSettings({ retention: input }, ANNA) as { retention: RetentionPolicy }).retention;
  /** Ordinary rows. */
  const fill = (count: number) => { for (let i = 0; i < count; i++) engine.defineResource({ key: `r${i % 7}`, rank: 5 }); };
  const all = (): LedgerEvent[] => engine.ledger(0, 1_000_000);
  const seqs = (rows: LedgerEvent[]) => rows.map((e) => e.seq!);
  const approvalRows = () => all().filter((e) => APPROVAL_ROW_EVENTS.has(e.event));
  const moved = () => bench.store.readApprovalRows(0, 1_000_000);
  const sound = () => expect(verifyStore(bench.store, clock)).toMatchObject({ ok: true, violations: [] });
  /** Nobody uses the workspace until then: only the alarm runs, when the engine asks for it. Returns how often. */
  const idle = (ms: number): number => {
    const until = clock + ms;
    let runs = 0;
    for (let at = engine.nextPruneAt(); at !== undefined && at <= until; at = engine.nextPruneAt()) {
      clock = Math.max(clock, at);
      engine.pruneRetention();
      if (++runs > 2_000) throw new Error("the workspace does not settle");
    }
    clock = until;
    return runs;
  };
  const restore = (saved: unknown, carry = bench.carry()) => {
    bench.putBack(saved);
    open();
    engine.applyRestore(carry, { id: "r", target: { at: clock }, reason: "test" }, { role: "operator" });
    return bench.store.newestRestoreSeq()!;
  };

  describe("the two kinds of limit", () => {
    it("by age: ordinary rows go, and approval rows of the same age stay as they are, each under its number", () => {
      fill(5);
      mark();
      fill(5);
      approve();
      freeze();
      const before = all();
      const mine = approvalRows();
      expect(mine).toHaveLength(3);
      idle(31 * DAY);
      expect(approvalRows()).toEqual(mine);
      expect(seqs(moved())).toEqual(seqs(mine));
      // The row about the run counts what was deleted, and not what was moved.
      const summary = all().filter((e) => e.event === "ledger_pruned");
      expect(summary.map((e) => e.detail)).toEqual([`deleted ${before.length - 3} ledger row(s), seq 1 to ${before.filter((e) => !APPROVAL_ROW_EVENTS.has(e.event)).at(-1)!.seq}; 0 nonce result(s)`]);
      expect(all()).toHaveLength(4);
      sound();
    });

    it("by row count: the same", () => {
      retain({ ledgerMaxAgeMs: null, ledgerMaxRows: 1_000 });
      const mine = [mark(), approve(), freeze()];
      fill(1_200);
      const max = all().at(-1)!.seq!;
      idle(HOUR);
      const left = all();
      expect(seqs(approvalRows())).toEqual(mine);
      const ordinary = left.filter((e) => !mine.includes(e.seq!));
      expect(ordinary[0].seq).toBe(max + 1 - 999); // the newest 1,000 numbers, the row about the run among them
      expect(ordinary).toHaveLength(1_000);
      sound();
    });

    it("an approval row goes when it is past its own age limit as well, not at it, and the row about that is kept as long", () => {
      mark();
      approve();
      waive();
      const mine = seqs(approvalRows());
      const at = clock;
      idle(YEAR);
      expect(clock - at).toBe(YEAR);
      engine.pruneRetention();
      expect(seqs(approvalRows())).toEqual(mine);
      clock += 1;
      expect(engine.nextPruneAt()).toBeLessThanOrEqual(clock);
      engine.pruneRetention();
      expect(approvalRows()).toMatchObject([{ event: "approval_rows_pruned", detail: `deleted 3 approval row(s), seq ${mine[0]} to ${mine[2]}` }]);
      idle(YEAR);
      expect(approvalRows()).toHaveLength(1);
      // Deleting only that row writes no other, so a workspace that nobody uses comes to rest.
      idle(DAY);
      expect(all()).toEqual([]);
      expect(engine.nextPruneAt()).toBeUndefined();
      sound();
    });

    it("by their own count: the oldest go, the newest stay, and then nothing more goes", () => {
      retain({ ledgerMaxAgeMs: HOUR, approvalMaxRows: 1_000 });
      for (let i = 0; i < 520; i++) { mark(); waive(); }
      const mine = seqs(approvalRows());
      expect(mine).toHaveLength(1_041); // with the change of the limit
      idle(DAY);
      // 1,000 with the row about the run, which has come here too by now.
      const left = seqs(moved());
      expect(left).toHaveLength(1_000);
      expect(left.slice(0, -1)).toEqual(mine.slice(42));
      expect(bench.store.approvalRowCount()).toBe(1_000);
      const rows = approvalRows();
      idle(200 * DAY);
      expect(approvalRows()).toEqual(rows);
      sound();
    });

    it("without limits of their own they stay, and without general limits they stay where they are", () => {
      retain({ approvalMaxAgeMs: null, approvalMaxRows: null });
      mark();
      waive();
      const mine = approvalRows();
      expect(mine).toHaveLength(3);
      idle(20 * YEAR);
      expect(approvalRows()).toEqual(mine);
      retain({ ledgerMaxAgeMs: null, ledgerMaxRows: null, approvalMaxAgeMs: 30 * DAY });
      mark();
      waive();
      idle(YEAR);
      // The old ones are past the new limit. Those that no general limit has reached are deleted by none.
      expect(approvalRows().map((e) => e.event)).toEqual(["approval_limits_changed", "approval_required", "approval_not_required", "approval_rows_pruned"]);
    });

    it("a change to the general limits does not shorten the history of approvals", () => {
      mark();
      approve();
      waive();
      const mine = approvalRows();
      retain({ ledgerMaxAgeMs: HOUR, ledgerMaxRows: 1_000, nonceWindowMs: 60_000 });
      expect(engine.retention()).toMatchObject({ approvalMaxAgeMs: YEAR, approvalMaxRows: 20_000 });
      idle(300 * DAY);
      expect(approvalRows()).toEqual(mine);
    });
  });

  describe("changing the limits of approval rows", () => {
    it("is recorded with who did it, and that row is kept as long as the approval rows", () => {
      expect(retain({ approvalMaxAgeMs: 2 * YEAR })).toEqual({ ...DEFAULT_RETENTION, approvalMaxAgeMs: 2 * YEAR });
      const row = all().at(-1)!;
      expect(row).toMatchObject({ event: "approval_limits_changed", detail: `approvalMaxAgeMs ${YEAR} -> ${2 * YEAR}`, actor: { role: "admin", tokenId: "t-anna" } });
      fill(3);
      idle(2 * YEAR);
      expect(all()).toEqual([row]);
      idle(DAY);
      expect(all()).not.toContainEqual(row);
    });

    it("together with a general limit it writes two rows, without a change none, and a value out of bounds changes nothing", () => {
      const before = all().length;
      retain({ ledgerMaxRows: 5_000, approvalMaxRows: null });
      expect(all().slice(before).map((e) => [e.event, e.detail])).toEqual([
        ["settings_changed", "retention: ledgerMaxRows 100000 -> 5000"], ["approval_limits_changed", "approvalMaxRows 20000 -> none"],
      ]);
      expect(engine.updateSettings({ retention: { approvalMaxRows: null } })).toMatchObject({ status: "unchanged" });
      for (const bad of [{ approvalMaxAgeMs: 30 * DAY - 1 }, { approvalMaxAgeMs: 3650 * DAY + 1 }, { approvalMaxRows: 999 }, { approvalMaxRows: 1_000_001 }, { approvalMaxRows: "1000" }, { ledgerMaxRows: 2_000, approvalMaxAgeMs: 1 }]) {
        expect(() => engine.updateSettings({ retention: bad }), JSON.stringify(bad)).toThrow(InputError);
      }
      expect(all()).toHaveLength(before + 2);
      expect(engine.retention()).toMatchObject({ ledgerMaxRows: 5_000, approvalMaxRows: null });
    });

    it("a shorter limit takes effect at the next run, also while rows wait to be looked at again", () => {
      retain({ ledgerMaxAgeMs: HOUR });
      mark();
      waive();
      const last = mark();
      idle(2 * YEAR); // now the row of the marked key is past the limit, and kept
      mark(WEB);
      waive(WEB);
      idle(40 * DAY);
      retain({ approvalMaxAgeMs: 30 * DAY });
      expect(engine.nextPruneAt()).toBeLessThanOrEqual(clock);
      engine.pruneRetention();
      expect(approvalRows().filter((e) => e.key !== undefined).map((e) => e.seq)).toEqual([last]);
    });
  });

  describe("settings of another version of the service", () => {
    it("a policy stored before this version reads as before, and a change writes the same text as before", () => {
      const text = '{"ledgerMaxAgeMs":7200000,"ledgerMaxRows":null,"nonceWindowMs":60000}';
      bench.store.putSetting("retention", text);
      expect(engine.retention()).toEqual({ ...DEFAULT_RETENTION, ...JSON.parse(text) });
      retain({ nonceWindowMs: 120_000 });
      expect(bench.store.getSetting("retention")).toBe('{"ledgerMaxAgeMs":7200000,"ledgerMaxRows":null,"nonceWindowMs":120000}');
      expect(bench.store.getSetting("retention_approvals")).toBeUndefined();
    });

    it("after a rollback in which the older version changed its limits, those of approval rows are as they were", () => {
      retain({ ledgerMaxRows: 5_000, approvalMaxAgeMs: 3 * YEAR });
      bench.store.putSetting("retention", '{"ledgerMaxAgeMs":3600000,"ledgerMaxRows":5000,"nonceWindowMs":86400000}'); // it knows only these, and writes them all
      open();
      expect(engine.retention()).toEqual({ ledgerMaxAgeMs: HOUR, ledgerMaxRows: 5_000, nonceWindowMs: DAY, approvalMaxAgeMs: 3 * YEAR, approvalMaxRows: 20_000 });
      bench.store.putSetting("retention_approvals", "{");
      expect(engine.retention()).toMatchObject({ ledgerMaxAgeMs: HOUR, approvalMaxAgeMs: YEAR });
    });
  });

  it("a workspace that marks nothing prunes as before, a restore in it too, and has no approval rows", () => {
    retain({ ledgerMaxAgeMs: HOUR });
    fill(20);
    restore(bench.save());
    idle(HOUR + 1);
    expect(all().map((e) => e.event)).toEqual(["ledger_pruned"]); // not the row of the restore either
    idle(3 * HOUR);
    expect(all()).toEqual([]);
    expect(moved()).toEqual([]);
    expect(bench.store.approvalRowCount()).toBe(0);
    for (const meta of ["approval_rows", "approval_rows_not_before"]) expect(bench.store.getMeta(meta)).toBeUndefined();
  });

  describe("pruning with approval rows", () => {
    it("the move and the rest of the run are one transaction", () => {
      retain({ ledgerMaxAgeMs: HOUR });
      fill(5);
      mark();
      approve();
      const before = [all(), moved(), bench.store.ledgerBounds()];
      clock += 2 * HOUR;
      const fault = vi.spyOn(bench.store, "deleteLedgerRows").mockImplementation(() => { throw new Error("disk on fire"); });
      expect(() => engine.pruneRetention()).toThrow("disk on fire");
      fault.mockRestore();
      const late = vi.spyOn(bench.store, "putMeta").mockImplementation((name) => { if (name === "prune_not_before") throw new Error("later"); });
      expect(() => engine.pruneRetention()).toThrow("later");
      late.mockRestore();
      expect([all(), moved(), bench.store.ledgerBounds()]).toEqual(before);
      engine.pruneRetention();
      expect(moved()).toHaveLength(2);
      sound();
    });

    it("M5: behind many moved rows it still reaches the next ordinary row, and reads none of them", () => {
      retain({ ledgerMaxAgeMs: HOUR });
      for (let i = 0; i < PRUNE_BATCH + 50; i++) { mark(); waive(); }
      idle(DAY);
      expect(moved()).toHaveLength(2 * (PRUNE_BATCH + 50));
      fill(10);
      clock += 2 * HOUR;
      let read = 0;
      const { readApprovalRows, readLedger } = bench.store;
      const spies = [
        vi.spyOn(bench.store, "readApprovalRows").mockImplementation((since, limit) => { const rows = readApprovalRows.call(bench.store, since, limit); read += rows.length; return rows; }),
        vi.spyOn(bench.store, "readLedger").mockImplementation((since, limit) => { const rows = readLedger.call(bench.store, since, limit); read += rows.filter((e) => APPROVAL_ROW_EVENTS.has(e.event)).length; return rows; }),
      ];
      expect(engine.pruneRetention().ledgerRows).toBeGreaterThanOrEqual(10);
      for (const s of spies) s.mockRestore();
      expect(read).toBeLessThanOrEqual(2); // the oldest, to plan
      expect(all().filter((e) => e.event === "resource_defined")).toEqual([]);
    });

    it("M5: a workspace that nobody uses settles: no wake-up while its approval rows wait, and at most one a day for rows that must stay", () => {
      retain({ ledgerMaxAgeMs: HOUR });
      mark(WEB);
      waive(WEB);
      mark();
      freeze();
      idle(100 * DAY); // also the pilot metrics of these days have gone by then
      expect(idle(200 * DAY)).toBe(0);
      idle(70 * DAY);
      const runs = idle(100 * DAY);
      expect(runs).toBeGreaterThan(0);
      expect(runs).toBeLessThanOrEqual(101); // the first and the last day both count
      expect(approvalRows().filter((e) => e.key === KEY)).toHaveLength(1); // the freeze, which is open. Its mark has gone
      sound();
    });

    it("a backlog of approval rows goes in batches", () => {
      retain({ ledgerMaxAgeMs: HOUR, approvalMaxAgeMs: null, approvalMaxRows: null });
      for (let i = 0; i < PRUNE_BATCH; i++) { mark(); waive(); }
      idle(40 * DAY);
      const count = moved().length;
      retain({ approvalMaxAgeMs: 30 * DAY });
      engine.pruneRetention();
      expect(moved()).toHaveLength(count - PRUNE_BATCH);
      expect(engine.nextPruneAt()! - clock).toBeLessThanOrEqual(1_000);
      idle(HOUR);
      expect(approvalRows().map((e) => e.event)).toEqual(["approval_limits_changed", "approval_rows_pruned", "approval_rows_pruned", "approval_rows_pruned"]);
      sound();
    });
  });

  describe("R15: the rows that explain the present are never deleted", () => {
    it("by age: each marked key's latest change and every open freeze stay, and older changes of the same key go", () => {
      mark();
      approve();
      const last = approve();
      mark(WEB);
      const open = [freeze(WEB), freeze(WEB), freeze(WEB)];
      idle(3 * YEAR);
      expect(seqs(approvalRows().filter((e) => e.key !== undefined))).toEqual([last, ...open]);
      expect(engine.approvals(KEY)[0].version).toBe(last);
      sound();
      // Lifted, they are ordinary approval rows, and long past the limit.
      const now = approve(WEB);
      idle(2 * DAY);
      expect(seqs(approvalRows().filter((e) => e.key !== undefined))).toEqual([last, now]);
      sound();
    });

    it("also the row of an open freeze whose reason a restore left behind: nothing else has the reason then", () => {
      mark();
      const stop = freeze();
      const open1 = bench.save();
      approve();
      const lifted = bench.save();
      bench.putBack(open1);
      open();
      const carry = bench.carry();
      for (const e of carry.approvals![0].freezes) e.reasons = []; // no room
      restore(lifted, carry);
      expect(engine.approvals(KEY)[0].freezes).toMatchObject([{ version: stop, count: 1, lost: 1, reasons: [] }, { count: 1 }]);
      idle(3 * YEAR);
      expect(all().find((e) => e.seq === stop)).toMatchObject({ event: "approval_frozen", key: KEY, detail: "why" });
      expect(all().filter((e) => e.event === "approval_required" || e.event === "approval_given")).toEqual([]);
      sound();
    });

    it("over the cap, direct: more such rows than the cap: all of them stay, and the others go", () => {
      retain({ ledgerMaxAgeMs: HOUR, approvalMaxRows: 1_000 });
      for (let i = 0; i < 20; i++) { mark(WEB); waive(WEB); }
      const open: number[] = [];
      for (let i = 0; i < 1_100; i++) open.push(freeze());
      for (let i = 0; i < 20; i++) { mark(WEB); waive(WEB); }
      idle(3 * DAY);
      expect(seqs(moved())).toEqual(open);
      expect(bench.store.approvalRowCount()).toBe(1_100);
      sound();
      // No freeze is refused because of it, and once they are lifted the table gets back under its cap.
      expect(freeze()).toBeGreaterThan(open.at(-1)!);
      approve();
      idle(3 * DAY);
      expect(bench.store.approvalRowCount()).toBeLessThanOrEqual(1_000);
      sound();
    }, 60_000);

    it("M1, direct: such rows fill the cap, so the newest row goes; after a restore the next number is a new one", () => {
      retain({ ledgerMaxAgeMs: HOUR, approvalMaxRows: 1_000 });
      const saved = bench.save();
      for (let i = 0; i < 1_001; i++) freeze();
      mark(WEB);
      const highest = waive(WEB);
      idle(2 * DAY);
      expect(bench.store.highestLedgerRow()).toBeLessThan(highest); // in no row at all
      expect(restore(saved)).toBeGreaterThan(highest);
      expect(mark(WEB)).toBeGreaterThan(highest);
      sound();
    }, 60_000);
  });

  describe("a restore", () => {
    it("brings both tables back, also to before the move, and what was moved since is moved again", () => {
      retain({ ledgerMaxAgeMs: HOUR });
      fill(3);
      const mine = [mark(), approve()];
      const before = bench.save();
      idle(DAY);
      const after = bench.save();
      for (const [saved, where] of [[before, 0], [after, 2]] as const) {
        approve();
        bench.putBack(saved);
        open();
        expect(moved().filter((e) => e.key !== undefined)).toHaveLength(where);
        expect(bench.store.approvalRowCount()).toBe(moved().length);
        expect(all().filter((e) => mine.includes(e.seq!))).toHaveLength(2);
        sound();
        restore(saved);
        sound();
        idle(DAY);
        expect(all().filter((e) => mine.includes(e.seq!))).toHaveLength(2);
        sound();
      }
    });

    it("says which rows it lost by the highest row of both tables", () => {
      retain({ ledgerMaxAgeMs: HOUR });
      const last = mark();
      idle(DAY);
      expect(bench.store.ledgerBounds()).toBeUndefined();
      const saved = bench.save();
      freeze();
      const seq = restore(saved);
      expect(all().find((e) => e.seq === seq)!.detail).toContain(`; ledger rows seq ${last + 1} to ${seq - 1} are not in it;`);
    });

    it("the newest restore's row stays, and explains the rows of freezes that it lost", () => {
      retain({ ledgerMaxAgeMs: HOUR });
      const saved = bench.save();
      const lost = [freeze(), freeze()];
      const first = restore(saved);
      expect(engine.approvals(KEY)[0].freezes).toHaveLength(3);
      expect(all().filter((e) => lost.includes(e.seq!))).toEqual([]);
      idle(3 * YEAR);
      expect(seqs(moved().filter((e) => e.event === "workspace_restored"))).toEqual([first]);
      sound();
      // After another one it is an ordinary approval row, and long past the limit.
      const second = restore(bench.save());
      idle(3 * DAY);
      expect(seqs(moved().filter((e) => e.event === "workspace_restored"))).toEqual([second]);
      sound();
      // Without it, verify would say that the rows are missing.
      bench.store.deleteApprovalRows([second]);
      expect(verifyStore(bench.store, clock).violations).toMatchObject([{ invariant: "approval_state", message: expect.stringContaining(`first seq ${lost[0]}`) }]);
    });
  });

  describe("whoever reads the ledger", () => {
    it("with a cursor gets every approval row once and in order, whenever rows are moved", () => {
      retain({ ledgerMaxAgeMs: HOUR });
      const written: number[] = [];
      const got: LedgerEvent[] = [];
      let cursor = 0;
      for (let round = 0; round < 40; round++) {
        fill(round % 3);
        written.push(mark(), approve(), waive());
        clock += (round % 5) * HOUR;
        if (round % 2) engine.pruneRetention();
        const page = engine.ledger(cursor, 1 + (round % 6)); // it falls behind, and the rows before it move
        got.push(...page);
        cursor = page.at(-1)?.seq ?? cursor;
      }
      for (let page = engine.ledger(cursor, 7); page.length > 0; page = engine.ledger(cursor, 7)) {
        got.push(...page);
        cursor = page.at(-1)!.seq!;
      }
      expect(moved().length).toBeGreaterThan(50);
      expect(got.filter((e) => e.key !== undefined && APPROVAL_ROW_EVENTS.has(e.event)).map((e) => e.seq)).toEqual(written);
      expect(seqs(got)).toEqual([...new Set(seqs(got))].sort((a, b) => a - b));
      expect(engine.ledger(written[10], 1)[0].seq).toBe(written[11]); // and a cursor into the old part still works
      expect(engine.ledger(written[10])).toEqual(all().filter((e) => e.seq! > written[10]).slice(0, 500));
    });

    it("the pilot metrics and the token history are the same after a move, and count nothing twice", () => {
      retain({ ledgerMaxAgeMs: HOUR });
      const agent = engine.registerAgent("a").id;
      const claim = (key: string) => engine.claim({ agentId: agent, key, nonce: `c${++n}` });
      mark();
      for (let i = 0; i < 4; i++) {
        const r = claim("path:src/a.ts");
        if (r.status === "granted") engine.release(agent, r.lease.id);
        approve();
      }
      const counts = () => { const { generatedAt: _a, window: _b, weeks: _c, ...rest } = engine.metrics(90); return rest; };
      const before = counts();
      expect(before.totals.claimsGranted).toBe(4);
      const token = bench.store.lastFencingToken();
      clock += 2 * HOUR;
      engine.pruneRetention();
      expect(moved()).toHaveLength(5);
      expect(counts()).toEqual(before);
      idle(DAY);
      expect(counts()).toEqual(before);
      open(); // starts again, with only approval rows left
      expect(historyComplete(bench.store)).toBe(true);
      const r = claim("path:src/a.ts");
      expect(r).toMatchObject({ status: "granted", lease: { fencingToken: token + 1 } });
      expect(historyComplete(bench.store)).toBe(true);
      expect(bench.store.getFenceRecord(token + 1)).toMatchObject({ agentId: agent });
      expect(counts().totals.claimsGranted).toBe(5);
      sound();
    });
  });

  describe("verify", () => {
    it("the gaps between rows that were moved are no damage, and one in the ledger's own table still is", () => {
      retain({ ledgerMaxAgeMs: HOUR });
      for (let i = 0; i < 3; i++) { mark(); fill(4); waive(); fill(2); }
      idle(3 * DAY); // the rows about the runs have gone too
      expect(all().every((e) => APPROVAL_ROW_EVENTS.has(e.event))).toBe(true);
      sound();
      fill(5);
      sound();
      const { maxSeq } = bench.store.ledgerBounds()!;
      bench.store.deleteLedgerRows([maxSeq - 2]);
      expect(verifyStore(bench.store, clock).violations).toMatchObject([{ invariant: "ledger_gap", message: expect.stringContaining(`seq ${maxSeq - 2} is missing`) }]);
    });

    it("rows deleted from behind one that had to stay are explained by `approval_rows_pruned`", () => {
      retain({ ledgerMaxAgeMs: HOUR });
      const agent = engine.registerAgent("a").id;
      engine.recordContact(agent, "read");
      clock += HOUR;
      idle(HOUR);
      engine.markDarkAgents(); // its row stays for as long as the agent is dark
      const dark = all().at(-1)!;
      expect(dark.event).toBe("agent_dark");
      const mine: number[] = [];
      for (let i = 0; i < 3; i++) mine.push(mark(), waive());
      clock += 370 * DAY;
      for (let i = 0; i < 3; i++) { engine.pruneRetention(); clock += HOUR; }
      expect(bench.store.ledgerBounds()!.minSeq).toBe(dark.seq);
      expect(all().filter((e) => mine.includes(e.seq!))).toEqual([]);
      const summary = all().find((e) => e.event === "approval_rows_pruned")!;
      expect(summary.detail).toContain(`seq ${mine[0]} to ${mine.at(-1)}`);
      expect(verifyStore(bench.store, clock).violations.filter((v) => v.message.includes(`seq ${mine[0]}`))).toEqual([]);
      bench.store.deleteApprovalRows([summary.seq!]);
      bench.store.deleteLedgerRows([summary.seq!]);
      fill(1);
      expect(verifyStore(bench.store, clock).violations).toContainEqual({ invariant: "ledger_gap", message: expect.stringContaining(`${mine[0]} to`) });
    });

    it("finds the latest row of a quiet key by its number, however old it is, and says if it is gone", () => {
      mark();
      const last = approve();
      const open = [freeze(WEB), freeze(WEB)];
      bench.store.raiseLedgerFloor(last + 2 * VERIFY_LEDGER_LIMIT);
      fill(3);
      const check = () => verifyStore(bench.store, clock).violations.map((v) => v.message);
      expect(check()).toEqual([]);
      idle(31 * DAY);
      fill(3);
      expect(check()).toEqual([]);
      bench.store.deleteApprovalRows([last, open[0]]);
      expect(check()).toEqual([expect.stringContaining(`${KEY} (version ${last}) has lost 1 of the ledger rows`), expect.stringContaining(`first seq ${open[0]}`)]);
    });
  });
}
