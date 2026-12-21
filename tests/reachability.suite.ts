import { describe, expect, it as vitestIt } from "vitest";
import { CoordinationEngine } from "../src/core/engine";
import { InputError } from "../src/core/limits";
import { CONTACT_RESOLUTION_MS, DEFAULT_REACHABILITY } from "../src/core/reachability";
import type { Store } from "../src/core/store";
import type { LedgerEvent, ReachabilityPolicy } from "../src/core/types";

/**
 * Reachability cases (docs/issues/019), shared by every Store implementation.
 * tests/reachability.test.ts runs them over MemoryStore; tests/runtime/sql-store.test.ts runs them
 * over SqlStore in the Workers runtime. See engineSuite for makeStore and run.
 */
export function reachabilitySuite(
  makeStore: () => Store | Promise<Store>,
  run: (fn: () => Promise<void>) => Promise<void> = (fn) => fn(),
): void {
  const SEC = 1_000;
  const MIN = 60 * SEC;
  const HOUR = 60 * MIN;
  const { quietAfterMs: QUIET, darkAfterMs: DARK } = DEFAULT_REACHABILITY;
  let clock = 0;
  let ids = 0;
  let n = 0;
  let store: Store;
  let engine: CoordinationEngine;

  const setup = async () => {
    clock = 1_000 * HOUR;
    ids = 0;
    n = 0;
    store = await makeStore();
    engine = new CoordinationEngine(store, () => clock, () => `id${++ids}`);
    engine.defineResource({ key: "migrations", rank: 10 });
    engine.defineResource({ key: "db:schema", rank: 20 });
  };
  const it = (name: string, fn: () => void | Promise<void>) =>
    vitestIt(name, () => run(async () => { await setup(); await fn(); }));

  const all = (): LedgerEvent[] => engine.ledger(0, 100_000);
  const events = (name: string) => all().filter((e) => e.event === name);
  const agent = (name = `agent-${++n}`) => engine.registerAgent(name).id;
  const view = (id: string) => engine.reachability(id).agents[0];
  const stateOf = (id: string) => view(id)?.state;
  const claim = (agentId: string, key: string, ttlMs?: number) => {
    const r = engine.claim({ agentId, key, ttlMs, nonce: `n${++n}` });
    if (r.status !== "granted") throw new Error(`expected a grant, got ${JSON.stringify(r)}`);
    return r.lease;
  };
  const reach = (input: unknown) => (engine.updateSettings({ reachability: input }) as { reachability: ReachabilityPolicy }).reachability;

  describe("contact and states", () => {
    it("an agent is unseen until it makes a request: registration is not contact", () => {
      const a = agent("alpha");
      expect(view(a)).toEqual({ agentId: a, name: "alpha", state: "unseen", leases: [] });
      expect(engine.nextDarkAt()).toBeUndefined();
      expect(engine.markDarkAgents()).toEqual({ dark: [] });
    });

    it("goes active on contact, quiet after quietAfterMs and dark after darkAfterMs, on the service clock", () => {
      const a = agent();
      const t0 = clock;
      expect(engine.recordContact(a, "heartbeat")).toEqual({ recorded: true, reachable: true, back: false });
      expect(view(a)).toMatchObject({ state: "active", lastContactAt: t0, via: "heartbeat", silentMs: 0, quietAt: t0 + QUIET, darkAt: t0 + DARK });
      clock = t0 + QUIET - 1;
      expect(stateOf(a)).toBe("active");
      clock = t0 + QUIET;
      expect(stateOf(a)).toBe("quiet");
      clock = t0 + DARK - 1;
      expect(stateOf(a)).toBe("quiet");
      // Past the threshold it already reads dark, before the alarm records it, as a lapsed lease blocks nobody before the sweep.
      clock = t0 + DARK;
      expect(stateOf(a)).toBe("dark");
      expect(view(a).darkSince).toBeUndefined();
      expect(events("agent_dark")).toEqual([]); // quiet and dark are not logged on reads
    });

    it("writes contact at most once per CONTACT_RESOLUTION_MS, so most requests write nothing", () => {
      const a = agent();
      const t0 = clock;
      engine.recordContact(a, "claim");
      clock = t0 + CONTACT_RESOLUTION_MS - 1;
      expect(engine.recordContact(a, "read")).toEqual({ recorded: false, reachable: false, back: false });
      expect(view(a)).toMatchObject({ lastContactAt: t0, via: "claim" });
      clock = t0 + CONTACT_RESOLUTION_MS;
      expect(engine.recordContact(a, "read")).toEqual({ recorded: true, reachable: false, back: false });
      expect(view(a)).toMatchObject({ lastContactAt: clock, via: "read" });
    });

    it("ignores unknown and revoked agents, and forgets a revoked agent's contact", () => {
      expect(engine.recordContact("nobody", "read")).toMatchObject({ recorded: false });
      expect(engine.recordContact(undefined, "read")).toMatchObject({ recorded: false });
      expect(engine.recordContact("", "read")).toMatchObject({ recorded: false });
      const a = agent();
      engine.recordContact(a, "heartbeat");
      engine.revokeAgent(a);
      expect(store.getContact(a)).toBeUndefined();
      expect(engine.reachability().agents).toEqual([]);
      clock += CONTACT_RESOLUTION_MS;
      expect(engine.recordContact(a, "read")).toMatchObject({ recorded: false });
      expect(engine.nextDarkAt()).toBeUndefined();
    });

    it("lists active agents dark first, then quiet, active and unseen, with their live leases in acquisition order", () => {
      const [d, q, act, u] = [agent("d"), agent("q"), agent("act"), agent("u")];
      engine.recordContact(d, "heartbeat");
      const schema = claim(d, "db:schema");
      clock += DARK - QUIET;
      engine.recordContact(q, "heartbeat");
      clock += QUIET - 2 * SEC; // keep d's lease live: the default TTL is 15 minutes
      engine.recordContact(act, "heartbeat");
      clock += 2 * SEC;
      engine.markDarkAgents();
      const got = engine.reachability();
      expect(got).toMatchObject({ serverTime: clock, quietAfterMs: QUIET, darkAfterMs: DARK });
      expect(got.agents.map((a) => [a.agentId, a.state])).toEqual([[d, "dark"], [q, "quiet"], [act, "active"], [u, "unseen"]]);
      expect(got.agents[0].leases).toEqual([{ id: schema.id, key: "db:schema", mode: "exclusive", heartbeatAt: schema.heartbeatAt, ttlMs: schema.ttlMs }]);
      expect(() => engine.reachability("x".repeat(500))).toThrow(InputError);
      expect(engine.reachability("nobody").agents).toEqual([]);
    });
  });

  describe("transitions", () => {
    it("the sweep records each agent going dark once, with one agent_dark row, and an early or repeated sweep writes nothing", () => {
      const [a, b] = [agent(), agent()];
      const t0 = clock;
      engine.recordContact(a, "heartbeat");
      clock = t0 + 10 * SEC;
      engine.recordContact(b, "read");
      expect(engine.nextDarkAt()).toBe(t0 + DARK);

      clock = t0 + DARK - 1; // early: nothing due
      expect(engine.markDarkAgents()).toEqual({ dark: [] });
      clock = t0 + DARK;
      expect(engine.markDarkAgents()).toEqual({ dark: [a] });
      expect(view(a)).toMatchObject({ state: "dark", darkSince: t0 + DARK, darkAt: t0 + DARK });
      expect(engine.nextDarkAt()).toBe(t0 + 10 * SEC + DARK); // now b's
      expect(engine.markDarkAgents()).toEqual({ dark: [] }); // twice: nothing new

      clock = t0 + 10 * SEC + DARK + 5 * MIN;
      expect(engine.markDarkAgents()).toEqual({ dark: [b] });
      expect(engine.markDarkAgents()).toEqual({ dark: [] });
      expect(engine.nextDarkAt()).toBeUndefined(); // everyone dark: nothing left to wake for
      const dark = events("agent_dark");
      expect(dark.map((e) => [e.agentId, e.ts])).toEqual([[a, t0 + DARK], [b, clock]]);
      expect(dark[0].detail).toBe("no contact for 180s (last via heartbeat); holds 0 live lease(s)");
    });

    it("contact from a dark agent writes one agent_back row in the same transaction; later contact writes none", () => {
      const a = agent();
      const t0 = clock;
      engine.recordContact(a, "heartbeat");
      clock = t0 + DARK + 60 * SEC;
      engine.markDarkAgents();
      clock += 30 * SEC;
      expect(engine.recordContact(a, "read")).toEqual({ recorded: true, reachable: true, back: true });
      expect(view(a)).toMatchObject({ state: "active", lastContactAt: clock, via: "read" });
      expect(view(a).darkSince).toBeUndefined();
      expect(events("agent_back")).toEqual([expect.objectContaining({ agentId: a, ts: clock, detail: "contact via read after 270s without contact" })]);
      clock += CONTACT_RESOLUTION_MS;
      expect(engine.recordContact(a, "heartbeat")).toEqual({ recorded: true, reachable: false, back: false });
      expect(events("agent_back")).toHaveLength(1);
      // It can go dark again: a second episode, a second pair of rows.
      clock += DARK;
      engine.markDarkAgents();
      clock += 1;
      engine.recordContact(a, "claim");
      expect(events("agent_dark")).toHaveLength(2);
      expect(events("agent_back")).toHaveLength(2);
    });

    it("an agent that comes back before the sweep ran leaves no rows: rows record transitions the service observed", () => {
      const a = agent();
      engine.recordContact(a, "heartbeat");
      clock += DARK + SEC;
      expect(stateOf(a)).toBe("dark");
      expect(engine.recordContact(a, "heartbeat")).toEqual({ recorded: true, reachable: false, back: false });
      expect(stateOf(a)).toBe("active");
      expect(events("agent_dark")).toEqual([]);
      expect(events("agent_back")).toEqual([]);
    });
  });

  describe("information only", () => {
    it("going dark releases, expires and transfers nothing", () => {
      const a = agent();
      const b = agent();
      engine.recordContact(a, "claim");
      const lease = claim(a, "migrations", HOUR);
      clock += DARK + SEC; // dark, and the lease's heartbeat is now stale too (over 3 x 60 s)
      expect(engine.markDarkAgents().dark).toEqual([a]);
      expect(engine.state().leases).toEqual([lease]);
      expect(engine.holders("migrations")).toEqual([lease]);
      expect(engine.validateFence("migrations", lease.fencingToken)).toBe(true);
      expect(events("agent_dark")[0].detail).toMatch(/holds 1 live lease\(s\)$/);
      expect(all().filter((e) => ["release", "expire", "takeover"].includes(e.event))).toEqual([]);
      // Another agent is still refused, and must take over by the usual rules.
      expect(engine.claim({ agentId: b, key: "migrations", nonce: "b1" }).status).toBe("conflict");
      expect(engine.takeover({ agentId: b, leaseId: lease.id, nonce: "t1" })).toMatchObject({ status: "denied", reason: "probe_not_confirmed" });
      expect(engine.takeover({ agentId: b, leaseId: lease.id, nonce: "t2", probeConfirmedFree: true })).toMatchObject({ status: "granted", previousHolder: a });
    });

    it("a dark escalator keeps its escalation: it still stops others and is never taken over (docs/issues/017)", () => {
      const [e, b] = [agent("escalator"), agent()];
      engine.recordContact(e, "escalate");
      const r = engine.escalate({ agentId: e, reason: "drop legacy tables", nonce: "e1" });
      expect(r.status).toBe("granted");
      const lease = (r as { lease: { id: string } }).lease;
      clock += DARK + SEC; // within the escalation's 5-minute TTL
      expect(engine.markDarkAgents().dark).toEqual([e]);
      expect(view(e)).toMatchObject({ state: "dark", leases: [expect.objectContaining({ id: lease.id, key: "alm:escalation" })] });
      expect(engine.state().leases.map((l) => l.id)).toContain(lease.id);
      expect(engine.claim({ agentId: b, key: "migrations", nonce: "b1" }).status).toBe("escalated");
      expect(engine.takeover({ agentId: b, leaseId: lease.id, nonce: "t1", probeConfirmedFree: true })).toMatchObject({ status: "denied", reason: "escalation_lease" });
      expect(events("escalation_ended")).toEqual([]);
    });

    it("a dark agent's fresh lease heartbeat still refuses a takeover", () => {
      reach({ quietAfterMs: 10 * SEC, darkAfterMs: 20 * SEC }); // dark long before a heartbeat is stale (3 x 60 s)
      const [a, b] = [agent(), agent()];
      engine.recordContact(a, "claim");
      const lease = claim(a, "migrations");
      clock += 30 * SEC;
      expect(engine.markDarkAgents().dark).toEqual([a]);
      expect(engine.takeover({ agentId: b, leaseId: lease.id, nonce: "t1", probeConfirmedFree: true })).toEqual({ status: "denied", reason: "heartbeat_fresh" });
    });
  });

  describe("thresholds", () => {
    it("are a workspace setting: partial updates, a settings_changed row, and nothing written when unchanged", () => {
      expect(engine.settings().reachability).toEqual(DEFAULT_REACHABILITY);
      expect(engine.updateSettings({ reachability: { darkAfterMs: 5 * MIN } })).toEqual({
        status: "updated", reachability: { ...DEFAULT_REACHABILITY, darkAfterMs: 5 * MIN },
      });
      expect(engine.reachabilityPolicy()).toEqual({ quietAfterMs: QUIET, darkAfterMs: 5 * MIN });
      expect(events("settings_changed").map((e) => e.detail)).toEqual([`reachability: darkAfterMs ${DARK} -> ${5 * MIN}`]);
      const before = all().length;
      expect(engine.updateSettings({ reachability: { darkAfterMs: 5 * MIN } })).toMatchObject({ status: "unchanged" });
      expect(all()).toHaveLength(before);
    });

    it("refuse bad values with the field, and apply with the other settings or not at all", () => {
      const field = (input: unknown) => { try { engine.updateSettings({ mergeGate: "required", reachability: input }); } catch (e) { return (e as InputError).field; } };
      expect(field({ quietAfterMs: 1 })).toBe("quietAfterMs");
      expect(field({ darkAfterMs: 1.5 })).toBe("darkAfterMs");
      expect(field({ darkAfterMs: QUIET })).toBe("darkAfterMs"); // dark must come after quiet
      expect(field({ quietAfterMs: DARK })).toBe("quietAfterMs");
      expect(field({ dark: 1 })).toBe("dark");
      expect(field({})).toBe("reachability");
      expect(field(null)).toBe("reachability");
      expect(engine.settings()).toMatchObject({ mergeGate: "off", reachability: DEFAULT_REACHABILITY });
      expect(events("settings_changed")).toEqual([]);
    });

    it("a lower dark threshold applies at the next sweep; a higher one leaves recorded dark agents dark until they make contact", () => {
      const [a, b] = [agent(), agent()];
      engine.recordContact(a, "heartbeat");
      engine.recordContact(b, "heartbeat");
      clock += 60 * SEC;
      engine.recordContact(b, "heartbeat");
      reach({ quietAfterMs: 20 * SEC, darkAfterMs: 40 * SEC });
      expect(engine.nextDarkAt()).toBeLessThanOrEqual(clock); // a is overdue under the new rule
      expect(engine.markDarkAgents().dark).toEqual([a]);
      reach({ quietAfterMs: HOUR, darkAfterMs: 2 * HOUR });
      expect(stateOf(a)).toBe("dark"); // sticky
      expect(stateOf(b)).toBe("active");
      expect(engine.markDarkAgents().dark).toEqual([]);
    });
  });

  describe("the alarm plan", () => {
    it("wakes for the next agent going dark, alongside lease expiry, and settles when everyone is dark", () => {
      const a = agent();
      const t0 = clock;
      expect(engine.planAlarm(null)).toEqual({ action: "keep" }); // nothing to wake for
      engine.recordContact(a, "heartbeat");
      expect(engine.planAlarm(null)).toEqual({ action: "set", at: t0 + DARK });
      claim(a, "migrations", 60 * SEC);
      expect(engine.planAlarm(null)).toEqual({ action: "set", at: t0 + 60 * SEC }); // the lease lapses first
      expect(engine.planAlarm(t0 + 30 * SEC)).toEqual({ action: "keep" }); // an earlier alarm is kept

      clock = t0 + 60 * SEC;
      engine.expireStale();
      expect(engine.planAlarm(undefined)).toEqual({ action: "set", at: t0 + DARK });
      clock = t0 + DARK + 1;
      expect(engine.planAlarm(undefined)).toEqual({ action: "set", at: clock }); // overdue: now
      engine.markDarkAgents();
      expect(engine.planAlarm(t0 + DARK)).toEqual({ action: "delete" });
    });
  });

  describe("retention (docs/issues/020)", () => {
    it("pruning the ledger leaves contact alone, and keeps the agent_dark row of an agent still dark", () => {
      engine.updateSettings({ retention: { ledgerMaxAgeMs: HOUR } });
      const [a, b] = [agent(), agent()];
      engine.recordContact(a, "heartbeat");
      engine.recordContact(b, "heartbeat");
      clock += DARK;
      engine.markDarkAgents();
      engine.recordContact(b, "heartbeat"); // b came back; a is still dark
      const darkRows = events("agent_dark");
      expect(darkRows.map((e) => e.agentId)).toEqual([a, b]);

      clock += 2 * HOUR; // every row so far is past the age limit
      engine.recordContact(b, "heartbeat");
      engine.pruneRetention();
      const left = all();
      expect(left.some((e) => e.event === "ledger_pruned")).toBe(true);
      expect(left.filter((e) => e.event === "agent_dark").map((e) => e.seq)).toEqual([darkRows[0].seq]); // a's stays, b's went
      expect(left.some((e) => e.event === "agent_back")).toBe(false);
      expect(view(a)).toMatchObject({ state: "dark", darkSince: darkRows[0].ts });
      expect(view(b)).toMatchObject({ state: "active", lastContactAt: clock });

      // Once a is back, its row is no longer needed and ages out like any other.
      engine.recordContact(a, "heartbeat");
      clock += 2 * HOUR;
      engine.recordContact(a, "heartbeat");
      engine.pruneRetention();
      expect(all().filter((e) => e.event === "agent_dark")).toEqual([]);
    });
  });
}
