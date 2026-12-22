import { describe, expect, it as vitestIt } from "vitest";
import { CoordinationEngine } from "../src/core/engine";
import { verifyStore } from "../src/core/invariants";
import { InputError } from "../src/core/limits";
import { MAX_HOLD_SAMPLES_PER_DAY, MAX_METRICS_DAYS, METRICS_KEEP_DAYS, metricsReport, rollUpMetrics, type MetricCounts } from "../src/core/metrics";
import type { ProbeOutcome } from "../src/core/probes";
import { MemoryStore, type Store } from "../src/core/store";
import type { LedgerEvent, ProbeEvidence } from "../src/core/types";

/**
 * Pilot metrics (docs/issues/087), shared by every Store implementation: tests/metrics.test.ts runs
 * them over MemoryStore, tests/runtime/metrics.test.ts over SqlStore. See engineSuite for makeStore
 * and run.
 */
export function metricsSuite(
  makeStore: () => Store | Promise<Store>,
  run: (fn: () => Promise<void>) => Promise<void> = (fn) => fn(),
): void {
  const MIN = 60_000;
  const HOUR = 60 * MIN;
  const DAY = 24 * HOUR;
  /** Wednesday 23 December 2026, noon UTC. */
  const NOW = Date.UTC(2026, 11, 23, 12);
  const at = (date: number, hour = 0, minute = 0) => Date.UTC(2026, 11, date, hour, minute);
  const SHA = "a".repeat(40);

  let clock = 0;
  let ids = 0;
  let store: Store;
  let engine: CoordinationEngine;

  const setup = async () => {
    clock = NOW;
    ids = 0;
    store = await makeStore();
    engine = new CoordinationEngine(store, () => clock, () => `id${++ids}`, { heartbeatIntervalMs: MIN, staleFactor: 3, defaultTtlMs: 15 * MIN });
  };
  const it = (name: string, fn: () => void | Promise<void>) => vitestIt(name, () => run(async () => { await setup(); await fn(); }));

  const zero: MetricCounts = {
    claimsGranted: 0, conflictsRefused: 0, upgradeConflicts: 0, rankViolations: 0,
    takeovers: { serverProbed: 0, clientAsserted: 0 }, escalations: { requested: 0, granted: 0 },
    mergeChecks: { passed: 0, blockedByLeases: 0, failedOther: 0 }, gateResults: { passed: 0, failed: 0, pending: 0 },
    activeAgents: 0, holds: 0, medianHoldMs: null,
  };

  const serverProbe: ProbeEvidence = { source: "server", verdict: "free", latencyMs: 5, checks: [] };
  const clientProbe: ProbeEvidence = { source: "client", confirmed: true };

  /** Ledger rows in the shapes the engine writes, over three calendar weeks. Keys and texts are marked secret. */
  function seed(): void {
    const row = (ts: number, event: LedgerEvent["event"], extra: Partial<LedgerEvent> = {}) => store.appendLedger({ ts, event, ...extra });
    const k = (n: number) => `path:secret-dir/file${n}.ts`;
    const grant = (ts: number, agentId: string, leaseId: string, key: string) => row(ts, "claim_granted", { agentId, leaseId, key, fencingToken: 1, detail: "SECRET purpose" });
    const denied = (ts: number, agentId: string, key: string, detail: string) => row(ts, "claim_denied", { agentId, key, detail });
    const release = (ts: number, agentId: string, leaseId: string, key: string) => row(ts, "release", { agentId, leaseId, key });

    // Week of 7 December (from the 10th in a 14 day window). One lease granted the day before the window.
    grant(at(9, 0, 30), "agent-a1", "old", k(0));
    release(at(10, 0, 30), "agent-a1", "old", k(0)); // hold: 1 day
    grant(at(10, 1), "agent-a1", "L1", k(1));
    denied(at(10, 1, 2), "agent-a2", k(1), "conflict");
    denied(at(10, 1, 3), "agent-a2", k(0), `rank_violation: holds ${k(1)}@0`);
    release(at(10, 1, 10), "agent-a1", "L1", k(1)); // 10 min
    grant(at(11, 1), "agent-a2", "L2", k(1));
    denied(at(11, 1, 1), "agent-a1", k(1), "upgrade_conflict");
    denied(at(11, 1, 2), "agent-a1", "secret-resource", "unknown_resource");
    release(at(11, 1, 20), "agent-a2", "L2", k(1)); // 20 min

    // Week of 14 December.
    grant(at(15, 1), "agent-a1", "L3", k(2));
    grant(at(15, 1, 5), "agent-a1", "L3", k(2)); // a re-claim: counted as a grant, one hold
    row(at(15, 1, 30), "takeover_denied", { agentId: "agent-a2", leaseId: "L3", key: k(2), detail: "rank_violation: holds x@0" });
    row(at(15, 1, 40), "takeover_denied", { agentId: "agent-a2", leaseId: "L3", key: k(2), detail: "heartbeat_fresh" });
    row(at(15, 2), "takeover", { agentId: "agent-a3", leaseId: "L4", key: k(2), detail: "from agent-a1", probe: serverProbe }); // L3: 1 h
    row(at(15, 2, 30), "expire", { agentId: "agent-a3", leaseId: "L4", key: k(2) }); // 30 min
    grant(at(16, 1), "agent-a2", "L5", k(3));
    row(at(16, 1, 5), "takeover", { agentId: "agent-a1", leaseId: "L6", key: k(3), detail: "from agent-a2", probe: clientProbe }); // L5: 5 min
    release(at(16, 1, 20), "agent-a1", "L6", k(3)); // 15 min
    row(at(16, 2), "escalation_requested", { agentId: "agent-a1", leaseId: "L7", detail: "SECRET reason" });
    row(at(16, 2), "escalation_granted", { agentId: "agent-a1", leaseId: "L7", fencingToken: 9 });
    release(at(16, 2, 10), "agent-a1", "L7", "*"); // an escalation is not a hold
    row(at(16, 2, 10), "escalation_ended", { agentId: "agent-a1", leaseId: "L7", detail: "released" });
    row(at(16, 3), "escalation_denied", { agentId: "agent-a2", detail: "escalation_conflict: active by agent-a1" });
    row(at(16, 3, 1), "escalation_denied", { agentId: "agent-a3", detail: "rank_violation: holds x@0" });
    for (const verdict of ["blocked", "blocked", "passed", "failed"]) row(at(17, 1), "merge_check", { agentId: "agent-a1", detail: `${SHA} ${verdict} pr=1 blocking=1` });
    for (const status of ["passed", "passed", "failed", "pending"]) row(at(17, 2), "gate_result", { agentId: "agent-a1", detail: `${SHA} ${status} SECRET note` });

    // Week of 21 December.
    grant(at(22, 0), "agent-a4", "L8", k(4));
    row(at(22, 1), "heartbeat", { agentId: "agent-a4", detail: "1 lease(s)" });
    row(at(22, 1, 1), "agent_registered", { agentId: "agent-a5", detail: "SECRET name" }); // not activity
    row(at(22, 1, 2), "token_issued", { agentId: "agent-a5", detail: "tok role=agent" });
    row(at(22, 2), "release", { agentId: "agent-a4", leaseId: "L8", key: k(4), detail: "revoked" }); // 2 h
    denied(at(23, 1), "agent-a4", k(4), "conflict");
    denied(at(23, 1, 1), "agent-a4", k(4), "conflict");
    row(at(23, 2), "expire", { agentId: "agent-a6", leaseId: "never-seen", key: k(5) });
  }

  const week1: MetricCounts = { ...zero, claimsGranted: 2, conflictsRefused: 1, upgradeConflicts: 1, rankViolations: 1, activeAgents: 2, holds: 3, medianHoldMs: 20 * MIN };
  const week2: MetricCounts = {
    ...zero, claimsGranted: 3, rankViolations: 2, takeovers: { serverProbed: 1, clientAsserted: 1 }, escalations: { requested: 1, granted: 1 },
    mergeChecks: { passed: 1, blockedByLeases: 2, failedOther: 1 }, gateResults: { passed: 2, failed: 1, pending: 1 },
    // holds: 1 h, 30 min, 5 min, 15 min
    activeAgents: 3, holds: 4, medianHoldMs: (15 * MIN + 30 * MIN) / 2,
  };
  const week3: MetricCounts = { ...zero, claimsGranted: 1, conflictsRefused: 2, activeAgents: 1, holds: 1, medianHoldMs: 2 * HOUR };
  const total: MetricCounts = {
    claimsGranted: 6, conflictsRefused: 3, upgradeConflicts: 1, rankViolations: 3, takeovers: { serverProbed: 1, clientAsserted: 1 },
    escalations: { requested: 1, granted: 1 }, mergeChecks: { passed: 1, blockedByLeases: 2, failedOther: 1 },
    gateResults: { passed: 2, failed: 1, pending: 1 }, activeAgents: 4, holds: 8,
    // 5, 10, 15, 20, 30 min, 1 h, 2 h, 1 day: between the 4th and 5th
    medianHoldMs: (20 * MIN + 30 * MIN) / 2,
  };

  const counts = (w: MetricCounts & { weekOf?: string; from?: number; to?: number }): MetricCounts => {
    const { weekOf: _w, from: _f, to: _t, ...rest } = w;
    return rest;
  };

  describe("metrics over a seeded ledger", () => {
    it("counts each metric exactly, per calendar week and in total", () => {
      seed();
      const report = metricsReport(store, NOW, 14);
      expect(report.window).toEqual({ days: 14, from: at(10), to: NOW });
      expect(report.generatedAt).toBe(NOW);
      expect(report.coveredFrom).toBe(at(9, 0, 30));
      expect(report.weeks.map((w) => [w.weekOf, w.from, w.to])).toEqual([
        ["2026-12-07", at(10), at(14)],
        ["2026-12-14", at(14), at(21)],
        ["2026-12-21", at(21), NOW],
      ]);
      expect(report.weeks.map(counts)).toEqual([week1, week2, week3]);
      expect(report.totals).toEqual(total);
    });

    it("defaults to the last 7 UTC days, today included", () => {
      seed();
      const report = metricsReport(store, NOW);
      expect(report.window).toEqual({ days: 7, from: at(17), to: NOW });
      expect(report.weeks.map((w) => w.weekOf)).toEqual(["2026-12-14", "2026-12-21"]);
      // Of week two, only the 17th is in the window: its merge checks and gate results.
      expect(counts(report.weeks[0])).toEqual({ ...zero, mergeChecks: week2.mergeChecks, gateResults: week2.gateResults, activeAgents: 1 });
      expect(counts(report.weeks[1])).toEqual(week3);
    });

    it("reaches back 90 days and no further", () => {
      store.appendLedger({ ts: NOW - 90 * DAY, event: "claim_denied", agentId: "old", key: "k", detail: "conflict" });
      store.appendLedger({ ts: NOW - 89 * DAY, event: "claim_denied", agentId: "kept", key: "k", detail: "conflict" });
      const report = metricsReport(store, NOW, "90");
      expect(report.totals).toEqual({ ...zero, conflictsRefused: 1, activeAgents: 1 });
      expect(report.weeks).toHaveLength(14);
      expect(report.weeks.reduce((n, w) => n + w.conflictsRefused, 0)).toBe(1);
    });

    it("refuses a window that is not a whole number of days from 1 to 90", () => {
      for (const bad of [0, 91, 1.5, -1, "", "abc", "7d", "1e1", {}]) {
        expect(() => metricsReport(store, NOW, bad), JSON.stringify(bad)).toThrow(InputError);
      }
      expect(metricsReport(store, NOW, 1).window).toEqual({ days: 1, from: at(23), to: NOW });
    });

    it("reports nothing for an empty ledger", () => {
      const report = metricsReport(store, NOW);
      expect(report.totals).toEqual(zero);
      expect(report.coveredFrom).toBeNull();
    });

    it("holds counts, times and dates only: no keys, names, ids, purposes, reasons or notes", () => {
      seed();
      const text = JSON.stringify(metricsReport(store, NOW, 90));
      expect(text).not.toMatch(/secret|SECRET|path:|agent-a|\.ts|aaaa/);
    });

    it("keeps at most a bounded number of hold times for a day, and still counts every hold", () => {
      const extra = 5;
      for (let i = 0; i < MAX_HOLD_SAMPLES_PER_DAY + extra; i++) {
        store.appendLedger({ ts: at(22), event: "claim_granted", agentId: "a", leaseId: `h${i}`, key: `k${i}` });
        store.appendLedger({ ts: at(22, 0, 1), event: "release", agentId: "a", leaseId: `h${i}`, key: `k${i}` });
      }
      const report = metricsReport(store, NOW, 7);
      expect(report.totals.holds).toBe(MAX_HOLD_SAMPLES_PER_DAY + extra);
      expect(report.totals.medianHoldMs).toBe(MIN);
    });
  });

  describe("metrics and retention", () => {
    it("reports the same numbers when rolled up in parts, and after the rows are gone", () => {
      seed();
      const live = metricsReport(store, NOW, 14);
      for (let more = true; more; ) {
        more = store.transaction(() => rollUpMetrics(store, 3)).more;
        expect(metricsReport(store, NOW, 14)).toEqual(live); // rolled and not yet rolled rows add up
      }
      store.deleteLedgerRows(store.readLedger(0, 10_000).map((e) => e.seq!));
      expect(store.readLedger()).toEqual([]);
      expect(metricsReport(store, NOW, 14)).toEqual(live);
      // Rolling up again counts nothing twice.
      store.transaction(() => rollUpMetrics(store));
      expect(metricsReport(store, NOW, 14)).toEqual(live);
    });

    it("counts rows before the engine's prune deletes them", () => {
      seed();
      engine.updateSettings({ retention: { ledgerMaxAgeMs: HOUR } });
      const before = metricsReport(store, NOW, 14);
      clock = NOW + HOUR; // every seeded row is now over the age limit
      expect(engine.pruneRetention().ledgerRows).toBeGreaterThan(40);
      expect(store.readLedger(0, 10_000).map((e) => e.event)).toEqual(["settings_changed", "ledger_pruned"]);
      expect(engine.metrics(14)).toMatchObject({ totals: before.totals, weeks: before.weeks.map(counts), coveredFrom: before.coveredFrom });
    });

    it("never prunes a row it has not counted", () => {
      // 5,000 rows retention must keep fill the first roll-up. The rows after them are over the limit too.
      for (let i = 0; i < 5000; i++) store.appendLedger({ ts: at(20), event: "gate_result", agentId: "a", detail: `${SHA} passed` });
      for (let i = 0; i < 10; i++) store.appendLedger({ ts: at(20), event: "claim_denied", agentId: "a", key: "k", detail: "conflict" });
      engine.updateSettings({ retention: { ledgerMaxAgeMs: HOUR } });
      const keep = { keepGateShas: new Set([SHA]) };
      expect(engine.pruneRetention(keep)).toMatchObject({ ledgerRows: 0, more: true });
      clock += MIN;
      expect(engine.pruneRetention(keep)).toMatchObject({ ledgerRows: 10 });
      expect(engine.metrics(7).totals).toMatchObject({ conflictsRefused: 10, gateResults: { passed: 5000, failed: 0, pending: 0 } });
    });
  });

  describe("age limit of the daily entries (issue 112)", () => {
    const dayOf = (ts: number) => Math.floor(ts / DAY);
    /** The daily entries stored now, by day. */
    const stored = () =>
      Array.from({ length: 100 }, (_, slot) => store.getSetting(`metrics_day_${slot}`))
        .flatMap((text) => (text === undefined ? [] : [JSON.parse(text) as { day: number; agents: string[] }]))
        .sort((a, b) => a.day - b.day);
    const days = () => stored().map((b) => b.day);
    /** What the alarm does while nobody uses the workspace: sleep until the next due time, then prune. Returns the wake-ups. */
    function idle(until = Infinity): number[] {
      const wakes: number[] = [];
      for (let at = engine.nextPruneAt(); at !== undefined && at < until; at = engine.nextPruneAt()) {
        clock = Math.max(clock, at);
        wakes.push(clock);
        engine.pruneRetention();
        if (wakes.length > 50) throw new Error("the workspace never settles");
      }
      return wakes;
    }
    /** One agent that claims and releases, on the clock's day. */
    function work(name: string): string {
      const id = engine.registerAgent(name).id;
      const r = engine.claim({ agentId: id, key: "path:src/a.ts", nonce: `${name}-1` });
      if (r.status !== "granted") throw new Error(r.status);
      engine.release(id, r.lease.id);
      return id;
    }

    it("keeps a day for as long as a report can reach it, and no longer", () => {
      expect(METRICS_KEEP_DAYS).toBe(MAX_METRICS_DAYS);
      work("alpha");
      const last = (dayOf(NOW) + METRICS_KEEP_DAYS) * DAY; // the first moment the longest report leaves that day out
      idle(last);
      expect(days()).toContain(dayOf(NOW));
      expect(metricsReport(store, last - 1, 90).totals).toMatchObject({ claimsGranted: 1, activeAgents: 1 });
      expect(metricsReport(store, last, 90).totals).toEqual(zero);
      clock = last;
      engine.pruneRetention();
      expect(days()).not.toContain(dayOf(NOW));
    });

    it("removes them from a workspace nobody uses, which then has nothing left to wake up for", () => {
      const agent = work("alpha");
      idle(NOW + 40 * DAY); // the ledger's 30 days pass first: only the daily entries still name the agent
      expect(store.readLedger(0, 10_000).some((e) => e.agentId === agent)).toBe(false);
      expect(stored().flatMap((b) => b.agents)).toEqual([agent]);

      const wakes = idle();
      expect(stored()).toEqual([]);
      expect(store.readLedger(0, 10_000)).toEqual([]);
      expect(engine.nextPruneAt()).toBeUndefined();
      expect(wakes.length).toBeLessThan(10);
      expect(clock).toBeLessThan(NOW + (30 + METRICS_KEEP_DAYS + 1) * DAY); // the ledger's last summary row counts for its own day
      // And it works as before when somebody comes back.
      work("beta");
      expect(engine.metrics(7).totals).toMatchObject({ claimsGranted: 1, activeAgents: 1 });
      expect(engine.nextPruneAt()).toBeDefined();
    });

    it("applies whatever the ledger's limits are, and writes no ledger row", () => {
      engine.updateSettings({ retention: { ledgerMaxAgeMs: null, ledgerMaxRows: null } });
      work("alpha");
      idle(NOW + 2 * DAY); // the nonce results' window ends, which is what counts the rows here
      expect(days()).toEqual([dayOf(NOW)]);
      const rows = store.readLedger(0, 10_000);
      idle();
      expect(stored()).toEqual([]);
      expect(store.readLedger(0, 10_000)).toEqual(rows);
      expect(engine.nextPruneAt()).toBeUndefined();
    });

    it("deletes only the days past the limit", () => {
      work("alpha");
      idle(NOW + 2 * DAY);
      clock = NOW + 60 * DAY;
      const beta = work("beta");
      idle(NOW + METRICS_KEEP_DAYS * DAY);
      expect(days()).not.toContain(dayOf(NOW));
      expect(stored().find((b) => b.day === dayOf(NOW + 60 * DAY))?.agents).toEqual([beta]);
      expect(engine.metrics(90).totals).toMatchObject({ claimsGranted: 1, activeAgents: 1 });
    });

    it("finds entries stored before there was a limit, and one it cannot read", () => {
      const [old, recent] = [dayOf(NOW) - 95, dayOf(NOW) - 5];
      const scratch = new MemoryStore();
      for (const day of [old, recent]) scratch.appendLedger({ ts: day * DAY, event: "claim_granted", agentId: `agent-${day}`, leaseId: `l${day}`, key: "k" });
      rollUpMetrics(scratch);
      // As the version before left it: entries and a cursor, but no record of when they expire. One is damaged.
      for (const day of [old, recent]) store.putSetting(`metrics_day_${day % 100}`, scratch.getSetting(`metrics_day_${day % 100}`)!);
      store.putSetting(`metrics_day_${(recent + 1) % 100}`, "{not json");
      store.putMeta("metrics_cursor", scratch.getMeta("metrics_cursor")!);

      expect(engine.nextPruneAt()).toBeLessThanOrEqual(clock); // it looks at once
      engine.pruneRetention();
      expect(days()).toEqual([recent]); // reading them all shows that the damaged one went too
      expect(idle()).toHaveLength(1);
      expect(stored()).toEqual([]);
      expect(engine.nextPruneAt()).toBeUndefined();
    });

    it("rows counted late, for a day already past the limit, do not leave an entry behind", () => {
      engine.updateSettings({ retention: { ledgerMaxAgeMs: 200 * DAY, ledgerMaxRows: null } });
      store.appendLedger({ ts: NOW, event: "gate_result", agentId: "late", detail: `${SHA} passed` });
      clock = NOW + 200 * DAY + 1; // first counted when the ledger lets go of them
      engine.pruneRetention();
      expect(stored().flatMap((b) => b.agents)).toEqual([]);
    });
  });

  describe("metrics from the engine's own rows", () => {
    it("counts a refused batch claim as one conflict, and each key of a granted batch as a claim", () => {
      engine.defineResource({ key: "migrations", rank: 10 });
      engine.defineResource({ key: "schema", rank: 20 });
      const a = engine.registerAgent("alpha").id;
      const b = engine.registerAgent("beta").id;
      expect(engine.claimBatch({ agentId: a, keys: ["schema", "migrations"], nonce: "batch-1" }).status).toBe("granted");
      expect(engine.claimBatch({ agentId: b, keys: ["migrations", "schema"], nonce: "batch-2" }).status).toBe("conflict");
      expect(engine.metrics().totals).toMatchObject({ claimsGranted: 2, conflictsRefused: 1, activeAgents: 2 });
    });

    it("counts a refused batch upgrade as an upgrade conflict", () => {
      engine.defineResource({ key: "migrations", rank: 10 });
      const a = engine.registerAgent("alpha").id;
      const b = engine.registerAgent("beta").id;
      for (const [agentId, nonce] of [[a, "s1"], [b, "s2"]] as const) engine.claim({ agentId, key: "migrations", mode: "shared", nonce });
      expect(engine.claimBatch({ agentId: a, keys: ["migrations"], mode: "exclusive", nonce: "batch-3" }).status).toBe("upgrade_conflict");
      expect(engine.metrics().totals).toMatchObject({ upgradeConflicts: 1, conflictsRefused: 0 });
    });

    const probeOutcome = (): ProbeOutcome => ({
      spec: { prefix: "deploy", url: "https://probe.example.com/free" },
      check: { prefix: "deploy", host: "probe.example.com", verdict: "free", latencyMs: 1, attempts: 1, status: 200 },
    });

    it("counts what claims, takeovers, escalations, gates and merge checks write", () => {
      let n = 0;
      const nonce = () => `n${++n}`;
      engine.defineResource({ key: "migrations", rank: 10 });
      engine.defineResource({ key: "schema", rank: 20 });
      engine.defineResource({ key: "deploy", rank: 30 });
      engine.defineProbe({ prefix: "deploy", url: "https://probe.example.com/free" });
      const a = engine.registerAgent("alpha").id;
      const b = engine.registerAgent("beta").id;
      engine.registerAgent("idle");
      const grant = (agentId: string, key: string, mode: "exclusive" | "shared" = "exclusive") => {
        const r = engine.claim({ agentId, key, mode, nonce: nonce() });
        if (r.status !== "granted") throw new Error(`expected a grant of ${key}, got ${r.status}`);
        return r.lease;
      };
      const step = (ms: number) => { clock += ms; };

      const m = grant(a, "migrations");
      expect(engine.claim({ agentId: b, key: "migrations", nonce: nonce() }).status).toBe("conflict");
      grant(b, "schema");
      expect(engine.claim({ agentId: b, key: "migrations", nonce: nonce() }).status).toBe("rank_violation");
      step(2 * MIN);
      expect(engine.release(a, m.id)).toBe(true);

      // Shared, then an upgrade refused because the other holds it too.
      const sa = grant(a, "migrations", "shared");
      for (const l of engine.state().leases.filter((x) => x.agentId === b)) engine.release(b, l.id);
      const sb = grant(b, "migrations", "shared");
      expect(engine.claim({ agentId: a, key: "migrations", mode: "exclusive", nonce: nonce() }).status).toBe("upgrade_conflict");
      engine.release(a, sa.id);
      engine.release(b, sb.id);

      // A client-asserted takeover, then a server-probed one, each of a stale holder.
      const s = grant(a, "schema");
      step(5 * MIN);
      const client = engine.takeover({ agentId: b, leaseId: s.id, nonce: nonce(), probeConfirmedFree: true });
      expect(client.status).toBe("granted");
      if (client.status === "granted") engine.release(b, client.lease.id);
      const d = grant(a, "deploy");
      step(5 * MIN);
      const probed = engine.takeover({ agentId: b, leaseId: d.id, nonce: nonce() }, [probeOutcome()]);
      expect(probed.status).toBe("granted");
      if (probed.status === "granted") engine.release(b, probed.lease.id);

      const escalation = engine.escalate({ agentId: a, reason: "migrate", nonce: nonce() });
      expect(escalation.status).toBe("granted");
      if (escalation.status === "granted") engine.release(a, escalation.lease.id);

      engine.recordGate(a, { sha: SHA, status: "failed" });
      engine.recordGate(a, { sha: SHA, status: "passed" });
      engine.recordMergeCheck({ sha: SHA, pr: 7, verdict: "blocked", agentId: a, blocking: 2 });
      engine.recordMergeCheck({ sha: SHA, pr: 7, verdict: "passed", blocking: 0 });

      const report = engine.metrics();
      expect(report.totals).toEqual({
        claimsGranted: 6,
        conflictsRefused: 1,
        upgradeConflicts: 1,
        rankViolations: 1,
        takeovers: { serverProbed: 1, clientAsserted: 1 },
        escalations: { requested: 1, granted: 1 },
        mergeChecks: { passed: 1, blockedByLeases: 1, failedOther: 0 },
        gateResults: { passed: 1, failed: 1, pending: 0 },
        activeAgents: 2,
        holds: 8,
        // a: migrations 2 min; b: schema 2 min; the shared pair 0; schema 5 min until taken over, then 0;
        // deploy 5 min until taken over, then 0. Sorted: 0 0 0 0 | 2 2 5 5 (minutes).
        medianHoldMs: MIN,
      });
      // The new row is a ledger row like any other: the invariant check still passes.
      expect(verifyStore(store, clock).violations).toEqual([]);
    });
  });
}
