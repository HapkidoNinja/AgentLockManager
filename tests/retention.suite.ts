import { describe, expect, it as vitestIt } from "vitest";
import { CoordinationEngine } from "../src/core/engine";
import { METRICS_KEEP_DAYS } from "../src/core/metrics";
import { DEFAULT_REACHABILITY } from "../src/core/reachability";
import { DEFAULT_RETENTION, PRUNE_BATCH, PRUNE_CONTINUE_MS, PRUNE_INTERVAL_MS, type RetentionPolicy } from "../src/core/retention";
import type { Store } from "../src/core/store";
import type { LedgerEvent } from "../src/core/types";
import { DEFAULT_WAIT_QUEUE, DEFAULT_WAITING } from "../src/core/waiting";

/**
 * Retention cases (docs/issues/020), shared by every Store implementation. tests/retention.test.ts
 * runs them over MemoryStore; tests/runtime/sql-store.test.ts runs them over SqlStore in the
 * Workers runtime. See engineSuite for makeStore and run.
 */
export function retentionSuite(
  makeStore: () => Store | Promise<Store>,
  run: (fn: () => Promise<void>) => Promise<void> = (fn) => fn(),
): void {
  const HOUR = 3_600_000;
  const DAY = 24 * HOUR;
  let clock = 0;
  let ids = 0;
  let n = 0;
  let store: Store;
  let engine: CoordinationEngine;

  const setup = async () => {
    clock = 100 * DAY;
    ids = 0;
    n = 0;
    store = await makeStore();
    engine = new CoordinationEngine(store, () => clock, () => `id${++ids}`);
    engine.defineResource({ key: "migrations", rank: 10 });
  };
  const it = (name: string, fn: () => void | Promise<void>) =>
    vitestIt(name, () => run(async () => { await setup(); await fn(); }));

  /** Changes the retention policy through the settings, as a request would. Returns the policy now in force. */
  const retain = (input: unknown) => (engine.updateSettings({ retention: input }) as { retention: RetentionPolicy }).retention;

  /** `count` ledger rows (agent_registered), stamped at the current time. */
  const fill = (count: number) => { for (let i = 0; i < count; i++) engine.registerAgent(`filler-${++n}`); };
  const all = (): LedgerEvent[] => engine.ledger(0, 100_000);
  /** When the pilot metrics counted for a UTC day pass their age limit (docs/issues/112). */
  const metricsExpiry = (day: number) => (day + METRICS_KEEP_DAYS) * DAY;
  const events = (name: string) => all().filter((e) => e.event === name);

  describe("retention policy", () => {
    it("starts at the defaults", () => {
      expect(engine.retention()).toEqual(DEFAULT_RETENTION);
    });

    it("applies a partial update, keeps the rest, and records what changed in the ledger", () => {
      const next = retain({ ledgerMaxAgeMs: 2 * HOUR, ledgerMaxRows: null });
      expect(next).toEqual({ ...DEFAULT_RETENTION, ledgerMaxAgeMs: 2 * HOUR, ledgerMaxRows: null });
      expect(engine.retention()).toEqual(next);
      expect(engine.settings()).toEqual({ pathCase: "sensitive", mergeGate: "off", retention: next, reachability: DEFAULT_REACHABILITY, requireGithubBinding: false, waiting: DEFAULT_WAITING, waitQueue: DEFAULT_WAIT_QUEUE });
      expect(events("settings_changed")).toEqual([
        expect.objectContaining({ ts: clock, detail: `retention: ledgerMaxAgeMs ${DEFAULT_RETENTION.ledgerMaxAgeMs} -> ${2 * HOUR}; ledgerMaxRows ${DEFAULT_RETENTION.ledgerMaxRows} -> none` }),
      ]);
    });

    it("writes nothing when the policy does not change", () => {
      const before = all().length;
      expect(engine.updateSettings({ retention: { ledgerMaxRows: DEFAULT_RETENTION.ledgerMaxRows } })).toEqual({
        status: "unchanged", retention: DEFAULT_RETENTION,
      });
      expect(all()).toHaveLength(before);
    });

    it("changes the path case and the retention together, or neither", () => {
      expect(engine.updateSettings({ pathCase: "insensitive", retention: { nonceWindowMs: 60_000 } })).toMatchObject({
        status: "updated", pathCase: "insensitive", retention: { nonceWindowMs: 60_000 },
      });
      expect(events("settings_changed").map((e) => e.detail)).toEqual(["pathCase: sensitive -> insensitive", "retention: nonceWindowMs 86400000 -> 60000"]);
      const before = all().length;
      // A retention value that is not valid changes nothing, whatever else was in the request.
      expect(() => engine.updateSettings({ pathCase: "sensitive", retention: { ledgerMaxRows: 1 } })).toThrow();
      expect(engine.settings().pathCase).toBe("insensitive");
      expect(all()).toHaveLength(before);
    });

    it("takes the path case, the merge gate and retention in any combination, atomically", () => {
      expect(engine.updateSettings({ pathCase: "insensitive", mergeGate: "required", retention: { ledgerMaxRows: 5000 } })).toEqual({
        status: "updated", pathCase: "insensitive", mergeGate: "required", retention: { ...DEFAULT_RETENTION, ledgerMaxRows: 5000 },
      });
      expect(engine.settings()).toEqual({ pathCase: "insensitive", mergeGate: "required", retention: { ...DEFAULT_RETENTION, ledgerMaxRows: 5000 }, reachability: DEFAULT_REACHABILITY, requireGithubBinding: false, waiting: DEFAULT_WAITING, waitQueue: DEFAULT_WAIT_QUEUE });
      expect(events("settings_changed").map((e) => e.detail)).toEqual([
        "pathCase: sensitive -> insensitive", "mergeGate: off -> required", `retention: ledgerMaxRows ${DEFAULT_RETENTION.ledgerMaxRows} -> 5000`,
      ]);
      expect(engine.updateSettings({ mergeGate: "required", retention: { ledgerMaxRows: 5000 } })).toMatchObject({ status: "unchanged" });
      expect(engine.updateSettings({ mergeGate: "off" })).toEqual({ status: "updated", mergeGate: "off" });
      // Any one bad value, whichever setting it is in, leaves the others as they were.
      const before = JSON.stringify([engine.settings(), all().length]);
      for (const bad of [
        { pathCase: "sensitive", mergeGate: "required", retention: { ledgerMaxRows: 1 } },
        { pathCase: "sensitive", mergeGate: "sometimes", retention: { ledgerMaxRows: 5000 } },
        { pathCase: "loud", mergeGate: "required" },
      ]) {
        expect(() => engine.updateSettings(bad), JSON.stringify(bad)).toThrow();
        expect(JSON.stringify([engine.settings(), all().length])).toBe(before);
      }
    });

    it("does not touch retention when the request has none", () => {
      expect(engine.updateSettings({ pathCase: "insensitive" })).toEqual({ status: "updated", pathCase: "insensitive" });
      expect(engine.retention()).toEqual(DEFAULT_RETENTION);
    });

    it("refuses bad input without changing anything or writing a row", () => {
      const before = all().length;
      for (const bad of [{}, { ledgerMaxAgeMs: 1000 }, { ledgerMaxRows: 10 }, { nonceWindowMs: null }, { nope: 1 }, [1], "x", { ledgerMaxRows: 1.5 }]) {
        expect(() => engine.updateSettings({ retention: bad }), JSON.stringify(bad)).toThrow();
      }
      expect(engine.retention()).toEqual(DEFAULT_RETENTION);
      expect(all()).toHaveLength(before);
    });
  });

  describe("ledger age limit", () => {
    it("deletes rows older than the limit, keeps newer ones, and writes one summary row", () => {
      retain({ ledgerMaxAgeMs: 2 * HOUR });
      fill(10);
      const oldSeqs = all().map((e) => e.seq!);
      clock += 3 * HOUR;
      fill(3);
      const keptSeqs = all().slice(-3).map((e) => e.seq!);

      expect(engine.nextPruneAt()).toBeLessThanOrEqual(clock);
      const result = engine.pruneRetention();
      expect(result).toEqual({ ledgerRows: oldSeqs.length, nonces: 0, more: false });

      const left = all();
      expect(left.map((e) => e.event)).toEqual(["agent_registered", "agent_registered", "agent_registered", "ledger_pruned"]);
      expect(left.slice(0, 3).map((e) => e.seq)).toEqual(keptSeqs);
      const summary = left[3];
      expect(summary.ts).toBe(clock);
      expect(summary.detail).toBe(`deleted ${oldSeqs.length} ledger row(s), seq ${oldSeqs[0]} to ${oldSeqs[oldSeqs.length - 1]}; 0 nonce result(s)`);
      expect(summary.seq).toBeGreaterThan(keptSeqs[2]); // sequence numbers are never reused
    });

    it("does nothing when nothing is due, even if the alarm fires early", () => {
      retain({ ledgerMaxAgeMs: 2 * HOUR });
      fill(5);
      const before = all();
      clock += HOUR; // not yet old enough
      expect(engine.nextPruneAt()).toBe(100 * DAY + 2 * HOUR + 1); // when the oldest row passes the limit
      expect(engine.pruneRetention()).toEqual({ ledgerRows: 0, nonces: 0, more: false });
      expect(all()).toEqual(before);
    });

    it("no limit means no age pruning, and nothing to schedule for the ledger", () => {
      retain({ ledgerMaxAgeMs: null, ledgerMaxRows: null });
      fill(5);
      clock += 400 * DAY;
      expect(engine.pruneRetention().ledgerRows).toBe(0);
      expect(all().filter((e) => e.event === "agent_registered")).toHaveLength(5);
    });
  });

  describe("ledger row cap", () => {
    it("keeps the newest N sequence numbers and prunes the rest, whatever their age", () => {
      retain({ ledgerMaxRows: 1000, ledgerMaxAgeMs: null });
      fill(1200);
      const max = all().slice(-1)[0].seq!;
      expect(engine.nextPruneAt()).toBe(clock);

      const result = engine.pruneRetention();
      expect(result.more).toBe(false);
      const left = all();
      const original = left.filter((e) => e.event !== "ledger_pruned");
      // The summary row takes one of the N places.
      expect(original).toHaveLength(999);
      expect(original[0].seq).toBe(max - 999 + 1);
      expect(original[original.length - 1].seq).toBe(max);
      expect(events("ledger_pruned")).toEqual([expect.objectContaining({ seq: max + 1 })]);
      expect(left).toHaveLength(1000);
      expect(result.ledgerRows).toBe(max - 999); // seq 1 up to the line
    });

    it("leaves the ledger exactly at the cap, with nothing due until it grows, then waits out the pause", () => {
      retain({ ledgerMaxRows: 1000, ledgerMaxAgeMs: null });
      fill(1100);
      engine.pruneRetention();
      expect(engine.nextPruneAt()).toBe(metricsExpiry(100)); // an idle workspace settles: only its metrics are left to expire

      fill(10);
      expect(engine.nextPruneAt()).toBe(clock + PRUNE_INTERVAL_MS); // over again, but one run per pause
      expect(engine.pruneRetention().ledgerRows).toBe(0);
      clock += PRUNE_INTERVAL_MS;
      expect(engine.pruneRetention().ledgerRows).toBe(11); // the 10 new rows, and one to make room for the summary
      expect(all()).toHaveLength(1000);
    });
  });

  describe("protected rows", () => {
    it("keeps every row that names a live lease, and releases them once the lease ends", () => {
      retain({ ledgerMaxAgeMs: 2 * HOUR });
      const a = engine.registerAgent("holder").id;
      const lease = (engine.claim({ agentId: a, key: "migrations", ttlMs: 3 * DAY, nonce: "c1" }) as any).lease;
      fill(5);
      clock += 3 * HOUR;
      engine.heartbeat(a); // still live

      const result = engine.pruneRetention();
      const left = all();
      // The grant names a live lease: kept, though it is the oldest row there is.
      expect(left.filter((e) => e.leaseId === lease.id).map((e) => e.event)).toEqual(["claim_granted"]);
      expect(left.some((e) => e.event === "resource_defined")).toBe(false); // old rows before it still went
      expect(result.ledgerRows).toBeGreaterThan(0);

      expect(engine.release(a, lease.id)).toBe(true);
      clock += PRUNE_INTERVAL_MS + 1;
      engine.pruneRetention();
      clock += 3 * HOUR;
      engine.pruneRetention();
      expect(all().filter((e) => e.event === "claim_granted")).toEqual([]);
    });

    it("never deletes rows from the unread cursor on, even past the limits", () => {
      retain({ ledgerMaxAgeMs: 2 * HOUR });
      fill(10);
      const seqs = all().map((e) => e.seq!);
      const unreadFrom = seqs[6];
      clock += 5 * HOUR;

      const result = engine.pruneRetention({ unreadFrom });
      expect(result.ledgerRows).toBe(6);
      const left = all();
      expect(left.filter((e) => e.event !== "ledger_pruned").map((e) => e.seq)).toEqual(seqs.slice(6));

      // Once the reader has caught up, the rest goes.
      clock += PRUNE_INTERVAL_MS + 1;
      engine.pruneRetention({ unreadFrom: undefined });
      expect(all().filter((e) => e.event === "agent_registered")).toEqual([]);
    });

    it("keeps gate_result rows for commits still watched, and the gate results themselves are untouched", () => {
      retain({ ledgerMaxAgeMs: 2 * HOUR });
      const a = engine.registerAgent("gate-runner").id;
      const watched = "a".repeat(40);
      const closed = "b".repeat(40);
      engine.recordGate(a, { sha: watched, status: "pending" });
      engine.recordGate(a, { sha: closed, status: "passed" });
      engine.recordGate(a, { sha: watched, status: "passed" });
      clock += 5 * HOUR;

      engine.pruneRetention({ keepGateShas: new Set([watched]) });
      const rows = all().filter((e) => e.event === "gate_result");
      expect(rows.map((e) => e.detail)).toEqual([`${watched} pending`, `${watched} passed`]); // the closed pull request's row went
      expect(store.gatesForSha(closed)).toHaveLength(1); // the verdicts are not ledger rows

      // The pull request is closed: its rows go on the next run.
      clock += PRUNE_INTERVAL_MS + 1;
      engine.pruneRetention({ keepGateShas: new Set() });
      expect(all().filter((e) => e.event === "gate_result")).toEqual([]);
    });

    it("a run blocked only by protected rows is paused, so it cannot spin the alarm", () => {
      retain({ ledgerMaxAgeMs: 2 * HOUR });
      fill(3);
      clock += 5 * HOUR;
      const first = all()[0].seq!;
      expect(engine.pruneRetention({ unreadFrom: first })).toEqual({ ledgerRows: 0, nonces: 0, more: false });
      expect(engine.nextPruneAt()).toBe(clock + PRUNE_INTERVAL_MS);
    });
  });

  describe("batches", () => {
    it("deletes at most PRUNE_BATCH rows a run, says there is more, and continues on the next run", () => {
      retain({ ledgerMaxAgeMs: 2 * HOUR });
      const total = PRUNE_BATCH * 2 + 300;
      fill(total);
      clock += 3 * HOUR;
      fill(2); // fresh rows that must survive
      const fresh = all().slice(-2).map((e) => e.seq!);

      const r1 = engine.pruneRetention();
      expect(r1).toEqual({ ledgerRows: PRUNE_BATCH, nonces: 0, more: true });
      expect(engine.nextPruneAt()).toBe(clock + PRUNE_CONTINUE_MS);
      expect(engine.pruneRetention().ledgerRows).toBe(0); // not due yet: the alarm fired early

      clock += PRUNE_CONTINUE_MS;
      expect(engine.pruneRetention()).toEqual({ ledgerRows: PRUNE_BATCH, nonces: 0, more: true });
      clock += PRUNE_CONTINUE_MS;
      const r3 = engine.pruneRetention();
      expect(r3.more).toBe(false);
      // The settings_changed row and the resource row were old too.
      expect(r1.ledgerRows + PRUNE_BATCH + r3.ledgerRows).toBe(total + 2);

      const left = all();
      expect(left.filter((e) => e.event === "agent_registered").map((e) => e.seq)).toEqual(fresh);
      expect(events("ledger_pruned")).toHaveLength(3);
      expect(engine.nextPruneAt()).toBeGreaterThanOrEqual(clock + PRUNE_INTERVAL_MS); // the normal pause now
    });
  });

  describe("summary rows", () => {
    it("pruning only earlier summaries is silent, so an idle workspace settles", () => {
      retain({ ledgerMaxAgeMs: 2 * HOUR });
      fill(3);
      clock += 3 * HOUR;
      engine.pruneRetention();
      expect(events("ledger_pruned")).toHaveLength(1);

      clock += 3 * HOUR;
      const result = engine.pruneRetention();
      expect(result.ledgerRows).toBe(1);
      expect(all()).toEqual([]); // the old summary went, and no new one was written
      expect(engine.nextPruneAt()).toBe(metricsExpiry(100)); // only the pilot metrics of that day are left (issue 112)
      clock = metricsExpiry(100);
      engine.pruneRetention();
      expect(all()).toEqual([]);
      expect(engine.nextPruneAt()).toBeUndefined(); // and then nothing at all
    });
  });

  describe("nonce results", () => {
    it("are replayed inside the window and deleted after it", () => {
      const a = engine.registerAgent("a").id;
      const first = engine.claim({ agentId: a, key: "migrations", nonce: "retry-me" });
      expect(first.status).toBe("granted");

      clock += DAY - 1000;
      expect(engine.claim({ agentId: a, key: "migrations", nonce: "retry-me" })).toEqual(first); // still the original answer
      expect(engine.pruneRetention().nonces).toBe(0);
      expect(store.getNonceResult(a, "retry-me")).toBeDefined();

      clock += 2000;
      expect(engine.nextPruneAt()).toBeLessThanOrEqual(clock);
      expect(engine.pruneRetention().nonces).toBe(1);
      expect(store.getNonceResult(a, "retry-me")).toBeUndefined();
    });

    it("follow the configured window", () => {
      retain({ nonceWindowMs: 60_000 });
      const a = engine.registerAgent("a").id;
      engine.claim({ agentId: a, key: "migrations", nonce: "n" });
      clock += 61_000;
      expect(engine.pruneRetention().nonces).toBe(1);
    });

    it("go in batches too", () => {
      retain({ nonceWindowMs: 60_000 });
      for (let i = 0; i < PRUNE_BATCH + 5; i++) store.putNonceResult("a", `n${i}`, "{}", clock);
      clock += 61_000;
      expect(engine.pruneRetention()).toEqual({ ledgerRows: 0, nonces: PRUNE_BATCH, more: true });
      clock += PRUNE_CONTINUE_MS;
      expect(engine.pruneRetention()).toEqual({ ledgerRows: 0, nonces: 5, more: false });
    });
  });
}
