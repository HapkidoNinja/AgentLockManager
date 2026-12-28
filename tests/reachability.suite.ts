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

  describe("signing off (docs/issues/148)", () => {
    /** Any request an agent makes, as the adapter reports it: the contact first, then the operation. */
    const signOff = (id: string, leaseIds?: unknown) => {
      engine.recordContact(id, "sign_off");
      return engine.signOff(id, leaseIds);
    };
    const wait = (agentId: string, key: string) => {
      const r = engine.claim({ agentId, key, nonce: `n${++n}`, wait: {} });
      if (r.status !== "conflict" || !r.wait || !("id" in r.wait)) throw new Error(`expected a wait, got ${JSON.stringify(r)}`);
      return r.wait.id;
    };

    it("with nothing held: a state of its own, one row, never dark, and nothing left to wake for", () => {
      const a = agent("alpha");
      engine.recordContact(a, "claim");
      clock += 2 * SEC; // within CONTACT_RESOLUTION_MS of the last contact
      const at = clock;
      expect(signOff(a)).toEqual({ status: "signed_off", signedOffAt: at, released: [] });
      expect(view(a)).toEqual({ agentId: a, name: "alpha", state: "signed_off", lastContactAt: at, via: "sign_off", silentMs: 0, signedOffAt: at, leases: [] });
      expect(events("agent_signed_off")).toEqual([expect.objectContaining({ agentId: a, ts: at, detail: "released 0 lease(s), withdrew 0 wait(s)" })]);
      expect(engine.nextDarkAt()).toBeUndefined();
      expect(engine.planAlarm(at + DARK)).toEqual({ action: "delete" });

      clock += 1_000 * HOUR;
      expect(engine.markDarkAgents()).toEqual({ dark: [] });
      expect(stateOf(a)).toBe("signed_off");
      expect(events("agent_dark")).toEqual([]);
    });

    it("does not hide an agent that can still go dark, and is not swept along with it", () => {
      const [a, b] = [agent(), agent()];
      signOff(a);
      clock += 10 * SEC;
      engine.recordContact(b, "heartbeat");
      expect(engine.nextDarkAt()).toBe(clock + DARK);
      clock += DARK;
      expect(engine.markDarkAgents()).toEqual({ dark: [b] });
      expect(engine.reachability().agents.map((x) => x.state)).toEqual(["dark", "signed_off"]);
    });

    it("with a lease it did not name: refused, with every lease listed, and nothing changed, its waits included", () => {
      const [a, b] = [agent(), agent()];
      const taken = claim(b, "db:schema");
      const [first, second] = [claim(a, "path:src/"), claim(a, "migrations")];
      wait(a, "db:schema");
      const before = { rows: all().length, waits: engine.state().waits };
      for (const named of [undefined, [], [first.id], [second.id, taken.id], ["no-such-lease"]]) {
        const r = engine.signOff(a, named);
        expect(r).toMatchObject({ status: "holding" });
        expect((r as { leases: { id: string }[] }).leases.map((l) => l.id)).toEqual([first.id, second.id]); // in acquisition order
      }
      expect({ rows: all().length, waits: engine.state().waits }).toEqual(before);
      expect(engine.state().leases).toHaveLength(3);
      expect(signOff(a)).toMatchObject({ status: "holding" });
      expect(stateOf(a)).toBe("active"); // asking was contact, as any request is
    });

    it("releases the leases named, each with its row, and never another agent's", () => {
      const [a, b] = [agent(), agent()];
      const theirs = claim(b, "path:docs/");
      const mine = [claim(a, "path:src/"), claim(a, "migrations")];
      expect(signOff(a, [theirs.id, mine[1].id, mine[0].id, "no-such-lease"])).toMatchObject({ status: "signed_off", released: [{ id: mine[0].id }, { id: mine[1].id }] });
      expect(events("release").map((e) => [e.leaseId, e.fencingToken])).toEqual(mine.map((l) => [l.id, l.fencingToken]));
      expect(events("agent_signed_off").map((e) => e.detail)).toEqual(["released 2 lease(s), withdrew 0 wait(s)"]);
      expect(engine.state().leases.map((l) => l.id)).toEqual([theirs.id]);
      claim(b, "path:src/"); // free at once
    });

    it("counts an escalation as a lease, pending or active, and ends it only when it is named", () => {
      const [a, b] = [agent(), agent()];
      const held = claim(b, "migrations");
      const asked = engine.escalate({ agentId: a, reason: "drop tables", nonce: "e1" });
      if (asked.status !== "pending") throw new Error(asked.status);
      expect(engine.signOff(a)).toMatchObject({ status: "holding", leases: [{ id: asked.lease.id }] });
      engine.release(b, held.id);
      expect(engine.escalate({ agentId: a, reason: "drop tables", nonce: "e2" })).toMatchObject({ status: "granted" });
      expect(engine.signOff(a)).toMatchObject({ status: "holding" });
      expect(signOff(a, [asked.lease.id])).toMatchObject({ status: "signed_off" });
      expect(events("escalation_ended")).toHaveLength(1);
      claim(b, "migrations");
    });

    it("is not held up by a lease that has lapsed but is not swept yet", () => {
      const a = agent();
      claim(a, "migrations", 60 * SEC);
      clock += 60 * SEC;
      expect(signOff(a)).toMatchObject({ status: "signed_off", released: [] });
      expect(engine.expireStale().expired).toHaveLength(1); // it ends as any lapsed lease does
      expect(events("release")).toEqual([]);
    });

    it("withdraws its own waits, and nobody else's", () => {
      const [a, b, c] = [agent(), agent(), agent()];
      claim(a, "migrations");
      claim(a, "db:schema");
      wait(b, "migrations");
      wait(b, "db:schema");
      const other = wait(c, "migrations");
      clock += 7 * SEC;
      expect(signOff(b)).toMatchObject({ status: "signed_off" });
      expect(engine.state().waits.map((w) => w.id)).toEqual([other]);
      expect(events("wait_ended").map((e) => [e.agentId, e.detail])).toEqual(Array(2).fill([b, "withdrawn after 7s; signed off"]));
      expect(events("agent_signed_off")[0].detail).toBe("released 0 lease(s), withdrew 2 wait(s)");
    });

    it("twice, or as a retry after a lost answer: the same state, no second row, and no return in between", () => {
      const a = agent();
      const lease = claim(a, "migrations");
      const at = clock;
      expect(signOff(a, [lease.id])).toMatchObject({ status: "signed_off", released: [{ id: lease.id }] });
      const rows = all().length;
      for (const pause of [1, HOUR]) {
        clock += pause;
        expect(signOff(a, [lease.id])).toEqual({ status: "signed_off", signedOffAt: at, released: [] });
      }
      expect(all()).toHaveLength(rows);
      expect(view(a)).toMatchObject({ state: "signed_off", lastContactAt: at });
    });

    it("comes back with its next request, however soon: one row, and it can go dark again", () => {
      const a = agent();
      signOff(a);
      clock += 1; // far within CONTACT_RESOLUTION_MS
      expect(engine.recordContact(a, "read")).toEqual({ recorded: true, reachable: true, back: true });
      expect(view(a)).toMatchObject({ state: "active", lastContactAt: clock });
      expect(view(a).signedOffAt).toBeUndefined();
      clock += 1;
      expect(engine.recordContact(a, "read")).toEqual({ recorded: false, reachable: false, back: false });
      expect(events("agent_back").map((e) => e.detail)).toEqual(["contact via read after 0s signed off"]);
      clock += DARK;
      expect(engine.markDarkAgents()).toEqual({ dark: [a] });
      signOff(a); // from dark: it was heard from, and then signed off
      expect(all().slice(-3).map((e) => e.event)).toEqual(["agent_dark", "agent_back", "agent_signed_off"]);
      expect(view(a).darkSince).toBeUndefined();
    });

    it("a report of a refused write does not bring an agent back (docs/issues/130)", () => {
      const a = agent();
      signOff(a);
      engine.recordContact(a, "report_refusal");
      expect(stateOf(a)).toBe("signed_off");
    });

    it("refuses an unknown or revoked agent, and a bad list of leases, and changes nothing", () => {
      const [a, b] = [agent(), agent()];
      signOff(a);
      engine.revokeAgent(a);
      expect(engine.reachability(a).agents).toEqual([]);
      const rows = all().length;
      for (const id of [a, "nobody"]) expect(engine.signOff(id)).toEqual({ status: "unknown_agent", agentId: id });
      for (const bad of ["all", { 0: "x" }, true, [1], [""], Array(501).fill("x")]) expect(() => engine.signOff(b, bad)).toThrow(InputError);
      expect(all()).toHaveLength(rows);
      expect(stateOf(b)).toBe("unseen");
    });

    it("is one step: if its row cannot be written, no lease is released and no wait ends", () => {
      const [a, b] = [agent(), agent()];
      claim(b, "db:schema");
      const lease = claim(a, "migrations");
      wait(a, "db:schema");
      engine.recordContact(a, "read");
      const append = store.appendLedger.bind(store);
      const before = JSON.stringify([engine.state(), engine.reachability()]);
      store.appendLedger = (e) => {
        if (e.event === "agent_signed_off") throw new Error("storage failed");
        return append(e);
      };
      expect(() => engine.signOff(a, [lease.id])).toThrow("storage failed");
      store.appendLedger = append;
      expect(JSON.stringify([engine.state(), engine.reachability()])).toBe(before);
    });

    it("goes ahead when the waiting code fails: the wait then lapses by itself", () => {
      const [a, b] = [agent(), agent()];
      claim(b, "migrations");
      wait(a, "migrations");
      const remove = store.deleteWait.bind(store);
      store.deleteWait = () => { throw new Error("storage failed"); };
      expect(engine.signOff(a)).toMatchObject({ status: "signed_off" });
      store.deleteWait = remove;
      expect(stateOf(a)).toBe("signed_off");
      clock += 10 * MIN;
      engine.expireStale();
      expect(engine.state().waits).toEqual([]);
    });

    // No lock rule reads the state: the same requests get the same answers whether or not agents sign off in between.
    vitestIt("changes no grant, refusal, takeover or fencing token", async () => {
      const outcomes: { decided: unknown[]; signedOff: number }[] = [];
      for (const signing of [false, true]) {
        await run(async () => {
          await setup();
          let x = 7;
          const random = (max: number) => ((x = (Math.imul(x, 48_271) >>> 0) % 2_147_483_647) >>> 3) % max;
          const agents = [agent(), agent(), agent()];
          const keys = ["migrations", "db:schema", "path:src/", "path:src/a.ts", "path:docs/"];
          const decided: unknown[] = [];
          let signedOff = 0;
          for (let i = 0; i < 400; i++) {
            clock += random(60) * SEC;
            const [agentId, key, op, nth] = [agents[random(3)], keys[random(keys.length)], random(10), random(100)];
            const mine = store.leasesForAgent(agentId).sort((p, q) => p.fencingToken - q.fencingToken);
            const held = store.allLeases().sort((p, q) => p.fencingToken - q.fencingToken);
            engine.recordContact(agentId, "claim");
            if (op < 5) decided.push(engine.claim({ agentId, key, mode: nth % 3 ? "exclusive" : "shared", ttlMs: nth % 2 ? 5 * MIN : 40 * MIN, nonce: `r${i}` }));
            else if (op < 7 && mine.length) decided.push(engine.release(agentId, mine[nth % mine.length].id));
            else if (op === 7) decided.push(engine.heartbeat(agentId));
            else if (op === 8 && held.length) decided.push(engine.takeover({ agentId, leaseId: held[nth % held.length].id, probeConfirmedFree: true, nonce: `r${i}` }));
            decided.push(engine.expireStale().expired);
            if (signing) for (const id of agents) if (signOff(id).status === "signed_off") signedOff++;
          }
          decided.push(all().filter((e) => !e.event.startsWith("agent_")).map(({ seq: _seq, ...e }) => e));
          outcomes.push({ decided, signedOff });
        });
      }
      expect(outcomes[1].signedOff).toBeGreaterThan(100); // it did exercise it
      expect(outcomes[1].decided).toEqual(outcomes[0].decided);
      expect(JSON.stringify(outcomes[0].decided)).toMatch(/"heartbeat_fresh".*"status":"granted"|"status":"granted".*"heartbeat_fresh"/);
    });
  });
}
