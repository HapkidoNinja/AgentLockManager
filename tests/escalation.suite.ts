import { describe, expect, it as vitestIt } from "vitest";
import { compareOrder, CoordinationEngine, isEscalation } from "../src/core/engine";
import { InputError } from "../src/core/limits";
import type { Store } from "../src/core/store";
import { ESCALATION_KEY, ESCALATION_RANK, type ClaimResult, type EscalationResult, type Lease } from "../src/core/types";

/**
 * Workspace escalation (docs/issues/017), shared by every Store implementation: tests/engine.test.ts
 * runs it over MemoryStore, tests/runtime/sql-store.test.ts over SqlStore in the Workers runtime.
 */
export function escalationSuite(
  makeStore: () => Store | Promise<Store>,
  run: (fn: () => Promise<void>) => Promise<void> = (fn) => fn(),
): void {
  const MIN = 60_000;
  let clock = 0;
  let ids = 0;
  let n = 0;
  let store: Store;
  let engine: CoordinationEngine;
  const nonce = () => `n${++n}`;

  const setup = async () => {
    clock = 1_000_000;
    ids = 0;
    store = await makeStore();
    engine = new CoordinationEngine(store, () => clock, () => `id${++ids}`, { heartbeatIntervalMs: MIN, staleFactor: 3, defaultTtlMs: 15 * MIN });
    engine.defineResource({ key: "migrations", rank: 10 });
    engine.defineResource({ key: "db:schema", rank: 20 });
    engine.defineResource({ key: "deploy:prod", rank: 30, modes: ["exclusive"] });
  };
  const it = (name: string, fn: () => void | Promise<void>) => vitestIt(name, () => run(async () => { await setup(); await fn(); }));

  const agent = (name: string) => engine.registerAgent(name).id;
  const claim = (agentId: string, key: string, extra: Partial<{ mode: "exclusive" | "shared"; ttlMs: number }> = {}) =>
    engine.claim({ agentId, key, nonce: nonce(), ...extra });
  const escalate = (agentId: string, extra: Partial<{ ttlMs: number; reason: string; nonce: string }> = {}) =>
    engine.escalate({ agentId, reason: "drop legacy tables in prod", nonce: nonce(), ...extra });
  const granted = (r: ClaimResult) => {
    expect(r.status).toBe("granted");
    return (r as Extract<ClaimResult, { status: "granted" }>).lease;
  };
  const lease = (r: EscalationResult) => {
    expect(r.status === "granted" || r.status === "pending").toBe(true);
    return (r as { lease: Lease }).lease;
  };
  const events = () => engine.ledger(0, 10_000);

  /** The safety property: an active escalation never coexists with another agent's live lease. */
  function assertExclusive() {
    const { leases, escalation } = engine.state();
    const live = leases.filter(isEscalation);
    expect(live.length).toBeLessThanOrEqual(1);
    if (escalation?.escalation?.state === "active") {
      expect(leases.filter((l) => !isEscalation(l) && l.agentId !== escalation.agentId)).toEqual([]);
    }
    if (escalation?.escalation?.state === "pending") {
      // A pending escalator holds nothing anyone waits on.
      expect(leases.filter((l) => !isEscalation(l) && l.agentId === escalation.agentId)).toEqual([]);
    }
  }

  describe("workspace escalation (issue 017)", () => {
    it("is granted at once when nobody holds anything, with a new fencing token and prominent ledger rows", () => {
      const [a, e] = [agent("a"), agent("e")];
      const before = granted(claim(a, "migrations"));
      engine.release(a, before.id);
      const r = escalate(e, { reason: "force-push main" });
      expect(r.status).toBe("granted");
      const l = lease(r);
      expect(l).toMatchObject({ key: ESCALATION_KEY, agentId: e, mode: "exclusive", rank: ESCALATION_RANK, purpose: "force-push main", ttlMs: 5 * MIN, escalation: { state: "active", requestedAt: clock } });
      expect(l.fencingToken).toBeGreaterThan(before.fencingToken);
      expect(engine.state().escalation).toEqual(l);
      const rows = events().filter((x) => x.event.startsWith("escalation_"));
      expect(rows.map((x) => [x.event, x.agentId, x.key, x.leaseId, x.fencingToken, x.detail])).toEqual([
        ["escalation_requested", e, ESCALATION_KEY, l.id, undefined, "force-push main"],
        ["escalation_granted", e, ESCALATION_KEY, l.id, l.fencingToken, "force-push main"],
      ]);
      assertExclusive();
    });

    it("requires a reason and a short TTL; refused input logs nothing and keeps the nonce unused", () => {
      const e = agent("e");
      const seq = events().length;
      for (const reason of [undefined, "", " padded", "two\nlines"]) {
        expect(() => engine.escalate({ agentId: e, reason: reason as string, nonce: "x" })).toThrow(InputError);
      }
      expect(() => escalate(e, { ttlMs: 10 * MIN + 1, nonce: "x" })).toThrow(/at most 600000 ms/);
      expect(() => escalate(e, { ttlMs: 500, nonce: "x" })).toThrow(InputError);
      expect(events().length).toBe(seq);
      expect(lease(escalate(e, { ttlMs: 10 * MIN, nonce: "x" })).ttlMs).toBe(10 * MIN);
    });

    it("comes first in the order: an agent holding a lease must release it first", () => {
      const e = agent("e");
      const held = granted(claim(e, "migrations"));
      const r = escalate(e);
      expect(r).toEqual({ status: "rank_violation", requested: { key: ESCALATION_KEY, rank: ESCALATION_RANK }, highestHeld: { key: "migrations", rank: 10 } });
      expect(events().at(-1)).toMatchObject({ event: "escalation_denied", agentId: e, detail: "rank_violation: holds migrations@10" });
      expect(engine.state().escalation).toBeUndefined();
      engine.release(e, held.id);
      expect(escalate(e).status).toBe("granted");
      expect(compareOrder({ key: ESCALATION_KEY, rank: ESCALATION_RANK }, { key: "a", rank: Number.MIN_SAFE_INTEGER })).toBeLessThan(0);
    });

    it("waits for holders to drain: holders may finish in order, agents holding nothing are refused", () => {
      const [a, b, e] = [agent("a"), agent("b"), agent("e")];
      const lp = granted(claim(a, "path:src/", { mode: "shared" }));
      const la = granted(claim(a, "migrations"));

      const r = escalate(e);
      expect(r.status).toBe("pending");
      const pending = lease(r);
      expect(pending).toMatchObject({ escalation: { state: "pending" }, fencingToken: 0 });
      // In acquisition order: path keys have rank 0, migrations 10.
      expect((r as Extract<EscalationResult, { status: "pending" }>).waitingOn.map((h) => [h.agentId, h.key])).toEqual([
        [a, "path:src/"],
        [a, "migrations"],
      ]);
      assertExclusive();

      // b holds nothing: it may not start, not even on a free resource.
      const refused = claim(b, "deploy:prod");
      expect(refused).toEqual({ status: "escalated", escalation: pending });
      expect(events().at(-1)).toMatchObject({ event: "claim_denied", agentId: b, key: "deploy:prod", detail: `escalated: pending by ${e}` });
      // The escalator waits holding nothing, so it may not claim either.
      expect(claim(e, "deploy:prod").status).toBe("escalated");
      // a holds leases: it may go on claiming in rank order, refresh, and finish.
      const ld = granted(claim(a, "deploy:prod"));
      expect(granted(claim(a, "deploy:prod")).id).toBe(ld.id);
      assertExclusive();

      // Still pending while a holds anything.
      engine.release(a, la.id);
      engine.release(a, ld.id);
      expect(escalate(e).status).toBe("pending");
      engine.release(a, lp.id);

      const active = escalate(e);
      expect(active.status).toBe("granted");
      const l = lease(active);
      expect(l.id).toBe(pending.id);
      expect(l.escalation).toEqual({ state: "active", requestedAt: pending.grantedAt });
      // Fencing stays monotonic: newer than every token issued during the drain.
      expect(l.fencingToken).toBeGreaterThan(Math.max(la.fencingToken, lp.fencingToken, ld.fencingToken));
      assertExclusive();
      expect(events().filter((x) => x.event.startsWith("escalation_")).map((x) => x.event)).toEqual(["escalation_requested", "escalation_granted"]);
    });

    it("while active, refuses every other claim and takeover, lets the escalator claim, and ends on release", () => {
      const [a, e] = [agent("a"), agent("e")];
      const la = granted(claim(a, "db:schema", { ttlMs: 10 * MIN }));
      clock += 4 * MIN; // a's heartbeat is stale now
      const l = lease(escalate(e));
      expect(l.escalation?.state).toBe("pending");
      clock += 4 * MIN;
      engine.heartbeat(e); // keeps the pending escalation (TTL 5 minutes)
      clock += 3 * MIN; // a's lease lapses
      const active = lease(escalate(e));
      expect(active.escalation?.state).toBe("active");
      expect(events().some((x) => x.event === "expire" && x.leaseId === la.id)).toBe(true);

      for (const key of ["migrations", "db:schema", "path:anything.md"]) {
        const r = claim(a, key);
        expect(r).toMatchObject({ status: "escalated", escalation: { id: active.id, escalation: { state: "active" } } });
      }
      expect(events().at(-1)?.detail).toBe(`escalated: active by ${e}`);

      // The escalator may claim anything: the escalation sorts before every resource.
      const mine = granted(claim(e, "migrations"));
      expect(mine.fencingToken).toBeGreaterThan(active.fencingToken);
      expect(granted(claim(e, "deploy:prod")).key).toBe("deploy:prod");
      assertExclusive();

      // Another agent cannot take over the escalator's stale leases, nor the escalation itself. The
      // escalation is checked before the heartbeat, so no probe is planned either.
      clock += 4 * MIN; // mine is stale; the escalation (TTL 5 minutes) is still live
      const t = engine.takeover({ agentId: a, leaseId: mine.id, nonce: nonce(), probeConfirmedFree: true });
      expect(t).toMatchObject({ status: "denied", reason: "escalated", escalation: { id: active.id } });
      expect(engine.takeover({ agentId: a, leaseId: active.id, nonce: nonce(), probeConfirmedFree: true })).toEqual({ status: "denied", reason: "escalation_lease" });
      expect(engine.planTakeover({ agentId: a, leaseId: mine.id, nonce: nonce() })).toBeUndefined();
      expect(events().filter((x) => x.event === "takeover_denied").map((x) => x.detail)).toEqual([`escalated: active by ${e}`, "escalation_lease"]);

      expect(engine.release(e, active.id)).toBe(true);
      expect(events().slice(-2).map((x) => [x.event, x.leaseId, x.fencingToken, x.detail])).toEqual([
        ["release", active.id, active.fencingToken, undefined],
        ["escalation_ended", active.id, active.fencingToken, "released (active)"],
      ]);
      expect(engine.state().escalation).toBeUndefined();
      // Over: the stale lease the escalator kept is ordinary again and can be taken over.
      expect(engine.takeover({ agentId: a, leaseId: mine.id, nonce: nonce(), probeConfirmedFree: true }).status).toBe("granted");
    });

    it("is never queued: a second escalation is refused while one is pending or active", () => {
      const [a, e1, e2] = [agent("a"), agent("e1"), agent("e2")];
      const la = granted(claim(a, "migrations"));
      const p = lease(escalate(e1));
      expect(escalate(e2)).toEqual({ status: "escalation_conflict", escalation: p });
      expect(events().at(-1)).toMatchObject({ event: "escalation_denied", agentId: e2, leaseId: p.id, detail: `escalation_conflict: pending by ${e1}` });
      engine.release(a, la.id);
      const act = lease(escalate(e1));
      expect(escalate(e2)).toMatchObject({ status: "escalation_conflict", escalation: { id: act.id, escalation: { state: "active" } } });
      engine.release(e1, act.id);
      expect(escalate(e2).status).toBe("granted");
      assertExclusive();
    });

    it("a lapsed escalation blocks nobody, even before the sweep, and its expiry is logged once", () => {
      const [a, b, e] = [agent("a"), agent("b"), agent("e")];
      granted(claim(a, "migrations", { ttlMs: 60 * MIN }));
      const p = lease(escalate(e, { ttlMs: 2 * MIN }));
      expect(claim(b, "db:schema").status).toBe("escalated");
      clock += 2 * MIN;
      // Read paths see it gone at once (no sweep has run).
      expect(engine.state().escalation).toBeUndefined();
      expect(engine.checkChange({ paths: ["a.ts"] }).escalation).toBeUndefined();
      // The next claim sweeps it and is granted.
      expect(claim(b, "db:schema").status).toBe("granted");
      const ends = events().filter((x) => x.event === "escalation_ended");
      expect(ends).toEqual([expect.objectContaining({ agentId: e, leaseId: p.id, fencingToken: 0, detail: "expired (pending)" })]);
      expect(engine.expireStale().expired).toEqual([]);
      expect(events().filter((x) => x.event === "escalation_ended")).toHaveLength(1);
    });

    it("heartbeats keep it; revoking the escalator ends it", () => {
      const [a, e] = [agent("a"), agent("e")];
      granted(claim(a, "migrations", { ttlMs: 60 * MIN }));
      const p = lease(escalate(e));
      for (let i = 0; i < 10; i++) {
        clock += 2 * MIN;
        expect(engine.heartbeat(e).map((l) => l.id)).toEqual([p.id]);
      }
      expect(engine.state().escalation?.id).toBe(p.id);
      engine.revokeAgent(e);
      expect(events().slice(-2).map((x) => [x.event, x.detail])).toEqual([
        ["release", "revoked"],
        ["escalation_ended", "revoked (pending)"],
      ]);
      expect(engine.state().escalation).toBeUndefined();
    });

    it("is idempotent by nonce; asking again while active changes nothing", () => {
      const [a, e] = [agent("a"), agent("e")];
      const la = granted(claim(a, "migrations"));
      const first = escalate(e, { nonce: "esc-1" });
      expect(first.status).toBe("pending");
      engine.release(a, la.id);
      // The same nonce returns the stored answer, even though it could be granted now.
      expect(escalate(e, { nonce: "esc-1" })).toEqual(first);
      const active = escalate(e, { nonce: "esc-2" });
      expect(active.status).toBe("granted");
      const seq = events().length;
      expect(escalate(e, { nonce: "esc-3" })).toEqual(active);
      expect(escalate(e, { nonce: "esc-2" })).toEqual(active);
      expect(events().length).toBe(seq);
    });

    it("during a pending escalation, only takers that hold leases may take over", () => {
      const [a, b, c, e] = [agent("a"), agent("b"), agent("c"), agent("e")];
      const la = granted(claim(a, "db:schema", { ttlMs: 60 * MIN }));
      granted(claim(b, "migrations", { ttlMs: 60 * MIN }));
      lease(escalate(e, { ttlMs: 10 * MIN }));
      clock += 4 * MIN;
      engine.heartbeat(b);
      engine.heartbeat(e);
      // c holds nothing: refused before the heartbeat and probe checks, so no probe is planned.
      expect(engine.planTakeover({ agentId: c, leaseId: la.id, nonce: "p" })).toBeUndefined();
      expect(engine.takeover({ agentId: c, leaseId: la.id, nonce: nonce(), probeConfirmedFree: true })).toMatchObject({ status: "denied", reason: "escalated" });
      // b holds migrations (rank 10), so taking over db:schema (rank 20) is in order, and allowed.
      const t = engine.takeover({ agentId: b, leaseId: la.id, nonce: nonce(), probeConfirmedFree: true });
      expect(t.status).toBe("granted");
      assertExclusive();
    });

    it("fencing: an active escalation's token is valid for writes to every key; a pending one's is not", () => {
      const [a, e] = [agent("a"), agent("e")];
      const la = granted(claim(a, "path:src/"));
      const p = lease(escalate(e));
      expect(engine.fence("path:src/a.ts", la.fencingToken).valid).toBe(true); // the holder may finish
      expect(engine.fence("db:schema", 0)).toMatchObject({ valid: false, problem: "not_held" });
      engine.release(a, la.id);
      const act = lease(escalate(e));
      expect(act.id).toBe(p.id);
      for (const key of ["db:schema", "deploy:prod", "path:src/a.ts", "path:**", "path:src/**/*.ts", ESCALATION_KEY]) {
        expect(engine.fence(key, act.fencingToken)).toMatchObject({ valid: true, lease: { id: act.id, key: ESCALATION_KEY, agentId: e, mode: "exclusive" } });
      }
      // The drained holder's old token is superseded by the escalation.
      expect(engine.fence("path:src/a.ts", la.fencingToken)).toMatchObject({ valid: false, problem: "superseded", currentToken: act.fencingToken });
      // A claim the escalator makes under it gets its own, newer token. Both are live and cover the key, so both validate.
      const mine = granted(claim(e, "db:schema"));
      expect(mine.fencingToken).toBeGreaterThan(act.fencingToken);
      expect(engine.fence("db:schema", act.fencingToken)).toMatchObject({ valid: true, lease: { id: act.id } });
      expect(engine.fence("db:schema", mine.fencingToken)).toMatchObject({ valid: true, lease: { id: mine.id } });
      expect(engine.fence("deploy:prod", act.fencingToken).valid).toBe(true);
      engine.release(e, act.id);
      expect(engine.fence("deploy:prod", act.fencingToken)).toMatchObject({ valid: false, problem: "not_held" });
      expect(engine.validateFence("path:src/a.ts", act.fencingToken)).toBe(false);
    });

    it("merge check: an active escalation blocks other agents' changes; a pending one is shown but blocks nothing", () => {
      const [a, e] = [agent("a"), agent("e")];
      const la = granted(claim(a, "path:docs/"));
      const p = lease(escalate(e));
      const pending = engine.checkChange({ agentId: a, paths: ["docs/x.md"], fences: [{ key: la.key, fencingToken: la.fencingToken }] });
      expect(pending.ok).toBe(true);
      expect(pending.escalation).toEqual({
        lease: { id: p.id, agentId: e, fencingToken: 0, grantedAt: p.grantedAt, heartbeatAt: p.heartbeatAt, etaAt: undefined, purpose: p.purpose, state: "pending", requestedAt: p.grantedAt },
        agentName: "e",
        own: false,
        blocks: false,
      });
      engine.release(a, la.id);
      const act = lease(escalate(e));
      const other = engine.checkChange({ agentId: a, paths: ["README.md"] });
      expect(other.ok).toBe(false);
      expect(other.blocking).toEqual([]);
      expect(other.escalation).toMatchObject({ lease: { id: act.id, state: "active", fencingToken: act.fencingToken }, own: false, blocks: true });
      expect(engine.checkChange({ paths: ["README.md"] }).ok).toBe(false); // no agent named: blocked too
      const own = engine.checkChange({ agentId: e, paths: ["README.md"] });
      expect(own.ok).toBe(true);
      expect(own.escalation).toMatchObject({ own: true, blocks: false });
      engine.release(e, act.id);
      expect(engine.checkChange({ agentId: a, paths: ["README.md"] })).toMatchObject({ ok: true });
      expect(engine.checkChange({ agentId: a, paths: ["README.md"] }).escalation).toBeUndefined();
    });

    it("reserves its key: it cannot be claimed or defined", () => {
      const a = agent("a");
      expect(claim(a, ESCALATION_KEY)).toMatchObject({ status: "invalid_key", key: ESCALATION_KEY });
      expect(() => engine.defineResource({ key: ESCALATION_KEY, rank: 1 })).toThrow(InputError);
      expect(engine.state().leases).toEqual([]);
    });

    it("cannot deadlock: a holder waiting on another holder still finishes, and the escalation then wins", () => {
      // a holds migrations and wants db:schema, which b holds. Both are mid-task when e escalates.
      const [a, b, c, e] = [agent("a"), agent("b"), agent("c"), agent("e")];
      const la = granted(claim(a, "migrations"));
      const lb = granted(claim(b, "db:schema"));
      expect(claim(a, "db:schema").status).toBe("conflict");
      lease(escalate(e));
      // b finishes its task: it takes deploy:prod (after db:schema), then releases everything.
      const lb2 = granted(claim(b, "deploy:prod"));
      engine.release(b, lb2.id);
      engine.release(b, lb.id);
      // b now holds nothing, so it cannot start again; c never could.
      expect(claim(b, "db:schema").status).toBe("escalated");
      expect(claim(c, "migrations").status).toBe("escalated");
      // a still holds migrations, so it gets db:schema and finishes.
      const la2 = granted(claim(a, "db:schema"));
      expect(escalate(e).status).toBe("pending");
      engine.release(a, la2.id);
      engine.release(a, la.id);
      expect(escalate(e).status).toBe("granted");
      assertExclusive();
    });

    it("random interleavings never break exclusivity, ordering or fencing monotonicity", () => {
      // A seeded run of claims, releases, heartbeats, escalations and time steps by five agents.
      let seed = 17;
      const rand = (k: number) => {
        seed = (seed * 1103515245 + 12345) % 2 ** 31;
        return seed % k;
      };
      const agents = ["a", "b", "c", "d", "e"].map(agent);
      const keys = ["migrations", "db:schema", "deploy:prod", "path:src/", "path:src/a.ts", "path:docs/"];
      for (let step = 0; step < 600; step++) {
        const who = agents[rand(agents.length)];
        const op = rand(10);
        if (op < 4) claim(who, keys[rand(keys.length)], { mode: rand(3) === 0 ? "shared" : "exclusive", ttlMs: (1 + rand(10)) * MIN });
        else if (op < 6) {
          const mine = engine.state().leases.filter((l) => l.agentId === who);
          if (mine.length) engine.release(who, mine[rand(mine.length)].id);
        } else if (op < 7) engine.heartbeat(who);
        else if (op < 9) escalate(who, { ttlMs: (1 + rand(10)) * MIN });
        else clock += rand(3) * MIN;
        assertExclusive();
      }
      // Every grant's fencing token is newer than every grant before it, in ledger order.
      const tokens = events()
        .filter((x) => x.event === "claim_granted" || x.event === "takeover" || x.event === "escalation_granted")
        .map((x) => x.fencingToken!);
      expect(tokens.length).toBeGreaterThan(50);
      for (let i = 1; i < tokens.length; i++) expect(tokens[i]).toBeGreaterThan(tokens[i - 1]);
      expect(events().filter((x) => x.event === "escalation_granted").length).toBeGreaterThan(0);
      // No escalation was granted while another agent held a live lease: checked at every step above.
    });
  });
}
