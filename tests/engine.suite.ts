import { describe, expect, it as vitestIt } from "vitest";
import {
  CoordinationEngine,
  EXPIRY_RETRY_MS,
  MAX_ALARM_DELAY_MS,
  compareOrder,
  leaseDueAt,
  ResourceHeldError,
  type AlarmPlan,
} from "../src/core/engine";
import type { Store } from "../src/core/store";
import type { ClaimResult, EngineConfig, LeaseMode } from "../src/core/types";

/**
 * Engine behaviour cases, shared by every Store implementation. tests/engine.test.ts runs
 * them over MemoryStore; tests/runtime/sql-store.test.ts runs them over SqlStore in the
 * Workers runtime. makeStore must return a fresh, empty store each call.
 *
 * run wraps each test (setup included). SqlStore must be used inside its Durable Object, so
 * the runtime suite passes a run that enters one; the default just calls the function.
 */
export function engineSuite(
  makeStore: () => Store | Promise<Store>,
  run: (fn: () => Promise<void>) => Promise<void> = (fn) => fn(),
): void {
  let clock = 0;
  let ids = 0;
  let store: Store;
  let engine: CoordinationEngine;
  let n = 0;
  const nonce = () => `n${++n}`;

  const MIN = 60_000;

  const setup = async () => {
    clock = 1_000_000;
    ids = 0;
    store = await makeStore();
    engine = new CoordinationEngine(store, () => clock, () => `id${++ids}`, {
      heartbeatIntervalMs: MIN,
      staleFactor: 3,
      defaultTtlMs: 15 * MIN,
    });
    engine.defineResource({ key: "migrations", rank: 10 });
    engine.defineResource({ key: "db:schema", rank: 20 });
    engine.defineResource({ key: "deploy:prod", rank: 30, modes: ["exclusive"] });
    engine.defineResource({ key: "docs/a.md", rank: 20 });
  };

  const it = (name: string, fn: () => void | Promise<void>) =>
    vitestIt(name, () => run(async () => { await setup(); await fn(); }));

  function agent(name: string) {
    return engine.registerAgent(name).id;
  }

  describe("compareOrder", () => {
    it("orders by rank, then key", () => {
      expect(compareOrder({ rank: 1, key: "z" }, { rank: 2, key: "a" })).toBeLessThan(0);
      expect(compareOrder({ rank: 2, key: "a" }, { rank: 2, key: "b" })).toBeLessThan(0);
      expect(compareOrder({ rank: 2, key: "a" }, { rank: 2, key: "a" })).toBe(0);
    });
  });

  describe("claim", () => {
    it("grants a free resource and refuses a conflicting exclusive claim", () => {
      const a = agent("a");
      const b = agent("b");
      const first = engine.claim({ agentId: a, key: "migrations", nonce: nonce() });
      expect(first.status).toBe("granted");
      const second = engine.claim({ agentId: b, key: "migrations", nonce: nonce() });
      expect(second.status).toBe("conflict");
      if (second.status === "conflict") expect(second.holders[0].agentId).toBe(a);
    });

    it("lets shared holders coexist but blocks exclusive", () => {
      const [a, b, c] = [agent("a"), agent("b"), agent("c")];
      expect(engine.claim({ agentId: a, key: "db:schema", mode: "shared", nonce: nonce() }).status).toBe("granted");
      expect(engine.claim({ agentId: b, key: "db:schema", mode: "shared", nonce: nonce() }).status).toBe("granted");
      expect(engine.claim({ agentId: c, key: "db:schema", mode: "exclusive", nonce: nonce() }).status).toBe("conflict");
    });

    it("rejects modes the resource does not allow", () => {
      const a = agent("a");
      expect(engine.claim({ agentId: a, key: "deploy:prod", mode: "shared", nonce: nonce() }).status).toBe("mode_not_allowed");
    });

    it("rejects unknown agents and resources", () => {
      const a = agent("a");
      expect(engine.claim({ agentId: "ghost", key: "migrations", nonce: nonce() }).status).toBe("unknown_agent");
      expect(engine.claim({ agentId: a, key: "nope", nonce: nonce() }).status).toBe("unknown_resource");
    });
  });

  describe("ranked acquisition", () => {
    it("allows acquiring in ascending order", () => {
      const a = agent("a");
      expect(engine.claim({ agentId: a, key: "migrations", nonce: nonce() }).status).toBe("granted");
      expect(engine.claim({ agentId: a, key: "db:schema", nonce: nonce() }).status).toBe("granted");
      expect(engine.claim({ agentId: a, key: "deploy:prod", nonce: nonce() }).status).toBe("granted");
    });

    it("refuses acquiring below the highest held resource", () => {
      const a = agent("a");
      engine.claim({ agentId: a, key: "db:schema", nonce: nonce() });
      const r = engine.claim({ agentId: a, key: "migrations", nonce: nonce() });
      expect(r.status).toBe("rank_violation");
    });

    it("breaks rank ties by key", () => {
      const a = agent("a");
      engine.claim({ agentId: a, key: "docs/a.md", nonce: nonce() }); // rank 20, "docs/a.md"
      // "db:schema" < "docs/a.md", same rank: out of order.
      expect(engine.claim({ agentId: a, key: "db:schema", nonce: nonce() }).status).toBe("rank_violation");
    });

    it("makes the classic two-agent deadlock impossible", () => {
      const a = agent("a");
      const b = agent("b");
      // a holds the low resource, b wants low then high: b must wait on low, never hold high first.
      engine.claim({ agentId: a, key: "migrations", nonce: nonce() });
      expect(engine.claim({ agentId: b, key: "migrations", nonce: nonce() }).status).toBe("conflict");
      // If b grabs high first, it can no longer ask for low at all, so it cannot wait on a.
      expect(engine.claim({ agentId: b, key: "deploy:prod", nonce: nonce() }).status).toBe("granted");
      expect(engine.claim({ agentId: b, key: "migrations", nonce: nonce() }).status).toBe("rank_violation");
    });

    it("re-claiming a held key refreshes it with a new fencing token", () => {
      const a = agent("a");
      engine.claim({ agentId: a, key: "db:schema", nonce: nonce() });
      const first = engine.state().leases[0];
      const again = engine.claim({ agentId: a, key: "db:schema", nonce: nonce() });
      expect(again.status).toBe("granted");
      if (again.status === "granted") {
        expect(again.lease.id).toBe(first.id);
        expect(again.lease.fencingToken).toBeGreaterThan(first.fencingToken);
      }
      expect(engine.state().leases).toHaveLength(1);
    });
  });

  describe("mode upgrades (issue 035)", () => {
    const claimMode = (agentId: string, key: string, mode: LeaseMode) => engine.claim({ agentId, key, mode, nonce: nonce() });
    const leaseOf = (agentId: string, key: string) => engine.state().leases.find((l) => l.agentId === agentId && l.key === key);
    const lastSeq = () => engine.ledger().at(-1)?.seq ?? 0;
    const eventsSince = (seq: number) => engine.ledger(seq).map(({ event, agentId, key, leaseId, fencingToken, detail }) => ({ event, agentId, key, leaseId, fencingToken, detail }));
    const latestToken = () => Math.max(0, ...engine.ledger().map((e) => e.fencingToken ?? 0));

    it("a sole shared holder upgrades at once: same lease, new fencing token, `upgrade` in the ledger", () => {
      const a = agent("a");
      const shared = claimMode(a, "db:schema", "shared");
      if (shared.status !== "granted") throw new Error("setup");
      const seq = lastSeq();
      const up = claimMode(a, "db:schema", "exclusive");
      expect(up.status).toBe("granted");
      if (up.status !== "granted") return;
      expect(up.lease).toMatchObject({ id: shared.lease.id, mode: "exclusive" });
      expect(up.lease.fencingToken).toBeGreaterThan(shared.lease.fencingToken);
      expect(eventsSince(seq)).toEqual([
        { event: "claim_granted", agentId: a, key: "db:schema", leaseId: shared.lease.id, fencingToken: up.lease.fencingToken, detail: undefined },
        { event: "upgrade", agentId: a, key: "db:schema", leaseId: shared.lease.id, fencingToken: up.lease.fencingToken, detail: "shared -> exclusive" },
      ]);
      expect(engine.state().leases).toHaveLength(1);
    });

    it("two shared holders upgrading at once: both refused at once, nobody waits, leases kept, ledger records it", () => {
      const [a, b] = [agent("a"), agent("b")];
      const la = claimMode(a, "db:schema", "shared");
      const lb = claimMode(b, "db:schema", "shared");
      if (la.status !== "granted" || lb.status !== "granted") throw new Error("setup");
      const seq = lastSeq();
      const tokenBefore = latestToken();

      const ra = claimMode(a, "db:schema", "exclusive");
      const rb = claimMode(b, "db:schema", "exclusive");
      expect(ra).toEqual({ status: "upgrade_conflict", key: "db:schema", holders: [expect.objectContaining({ agentId: b, key: "db:schema", mode: "shared" })] });
      expect(rb).toEqual({ status: "upgrade_conflict", key: "db:schema", holders: [expect.objectContaining({ agentId: a, key: "db:schema", mode: "shared" })] });

      // Refusing changes nothing: both shared leases stand, with their tokens, and no token is spent.
      expect(leaseOf(a, "db:schema")).toMatchObject({ id: la.lease.id, mode: "shared", fencingToken: la.lease.fencingToken });
      expect(leaseOf(b, "db:schema")).toMatchObject({ id: lb.lease.id, mode: "shared", fencingToken: lb.lease.fencingToken });
      expect(eventsSince(seq)).toEqual([
        { event: "claim_denied", agentId: a, key: "db:schema", leaseId: la.lease.id, fencingToken: undefined, detail: "upgrade_conflict" },
        { event: "claim_denied", agentId: b, key: "db:schema", leaseId: lb.lease.id, fencingToken: undefined, detail: "upgrade_conflict" },
      ]);

      // Following the advice resolves it deterministically: a releases and claims exclusive,
      // which waits on b as an ordinary conflict; b is then the only holder, so its upgrade is granted.
      expect(engine.release(a, la.lease.id)).toBe(true);
      expect(claimMode(a, "db:schema", "exclusive").status).toBe("conflict");
      const won = claimMode(b, "db:schema", "exclusive");
      expect(won.status).toBe("granted");
      if (won.status !== "granted") return;
      expect(won.lease.fencingToken).toBeGreaterThan(tokenBefore);
      expect(claimMode(a, "db:schema", "exclusive").status).toBe("conflict");
      engine.release(b, won.lease.id);
      const next = claimMode(a, "db:schema", "exclusive");
      expect(next.status).toBe("granted");
      if (next.status === "granted") expect(next.lease.fencingToken).toBeGreaterThan(won.lease.fencingToken);
    });

    it("three shared holders upgrading: all refused; in any order of following the advice, exactly one wins", () => {
      const orders = [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]];
      for (const order of orders) {
        const key = `res:${order.join("")}`;
        engine.defineResource({ key, rank: 50 });
        const agents = [agent(`a${key}`), agent(`b${key}`), agent(`c${key}`)];
        const leases = agents.map((id) => {
          const r = claimMode(id, key, "shared");
          if (r.status !== "granted") throw new Error("setup");
          return r.lease;
        });

        // The race: every holder asks to upgrade. Each is refused at once, naming the other two.
        for (const id of agents) {
          const r = claimMode(id, key, "exclusive");
          expect(r.status).toBe("upgrade_conflict");
          if (r.status === "upgrade_conflict") expect(r.holders.map((h) => h.agentId).sort()).toEqual(agents.filter((x) => x !== id).sort());
        }
        expect(engine.state().leases.filter((l) => l.key === key).map((l) => l.mode)).toEqual(["shared", "shared", "shared"]);

        // Each in turn follows the advice: release, then claim exclusive. The last one still holding
        // shared is alone, so its claim (an upgrade) is granted; everyone else waits on it as a plain
        // conflict, holding nothing on the key, so no cycle can form.
        let token = latestToken();
        const results = order.map((i) => {
          const holdsShared = leaseOf(agents[i], key) !== undefined;
          const othersShared = engine.state().leases.some((l) => l.key === key && l.agentId !== agents[i]);
          if (holdsShared && othersShared) engine.release(agents[i], leases[i].id);
          return claimMode(agents[i], key, "exclusive");
        });
        expect(results.map((r) => r.status)).toEqual(["conflict", "conflict", "granted"]);
        const winner = results[2];
        if (winner.status !== "granted") return;
        expect(winner.lease.agentId).toBe(agents[order[2]]);
        expect(winner.lease.fencingToken).toBeGreaterThan(token);
        token = winner.lease.fencingToken;
        expect(engine.state().leases.filter((l) => l.key === key)).toEqual([expect.objectContaining({ agentId: agents[order[2]], mode: "exclusive" })]);
        engine.release(winner.lease.agentId, winner.lease.id);
      }
    });

    it("a retried upgrade nonce returns the stored refusal and logs nothing new", () => {
      const [a, b] = [agent("a"), agent("b")];
      claimMode(a, "db:schema", "shared");
      claimMode(b, "db:schema", "shared");
      const first = engine.claim({ agentId: a, key: "db:schema", mode: "exclusive", nonce: "up-1" });
      const seq = lastSeq();
      // b leaves; the retry must still return the first answer, not a fresh grant.
      const lb = leaseOf(b, "db:schema")!;
      engine.release(b, lb.id);
      const releaseSeq = lastSeq();
      expect(engine.claim({ agentId: a, key: "db:schema", mode: "exclusive", nonce: "up-1" })).toEqual(first);
      expect(first.status).toBe("upgrade_conflict");
      expect(lastSeq()).toBe(releaseSeq);
      expect(releaseSeq).toBe(seq + 1);
    });

    it("downgrades and same-mode refreshes stay allowed, and are not logged as upgrades", () => {
      const [a, b] = [agent("a"), agent("b")];
      const ex = claimMode(a, "db:schema", "exclusive");
      if (ex.status !== "granted") throw new Error("setup");
      const down = claimMode(a, "db:schema", "shared");
      expect(down.status).toBe("granted");
      if (down.status === "granted") {
        expect(down.lease).toMatchObject({ id: ex.lease.id, mode: "shared" });
        expect(down.lease.fencingToken).toBeGreaterThan(ex.lease.fencingToken);
      }
      expect(claimMode(b, "db:schema", "shared").status).toBe("granted");
      expect(claimMode(a, "db:schema", "shared").status).toBe("granted"); // refresh beside another holder
      expect(claimMode(a, "deploy:prod", "exclusive").status).toBe("granted");
      expect(claimMode(a, "deploy:prod", "exclusive").status).toBe("granted"); // exclusive refresh
      expect(engine.ledger().some((e) => e.event === "upgrade")).toBe(false);
    });

    it("a lapsed co-holder does not block an upgrade", () => {
      const [a, b] = [agent("a"), agent("b")];
      engine.claim({ agentId: a, key: "db:schema", mode: "shared", ttlMs: 10 * MIN, nonce: nonce() });
      engine.claim({ agentId: b, key: "db:schema", mode: "shared", ttlMs: 1 * MIN, nonce: nonce() });
      expect(claimMode(a, "db:schema", "exclusive").status).toBe("upgrade_conflict");
      clock += 2 * MIN;
      expect(claimMode(a, "db:schema", "exclusive").status).toBe("granted");
    });

    it("path keys: an upgrade that overlaps another agent's shared path lease is refused", () => {
      const [a, b] = [agent("a"), agent("b")];
      claimMode(a, "path:src/", "shared");
      claimMode(b, "path:src/", "shared");
      expect(claimMode(a, "path:src/", "exclusive")).toMatchObject({ status: "upgrade_conflict", holders: [{ agentId: b, key: "path:src/" }] });
      expect(claimMode(b, "path:src/", "exclusive")).toMatchObject({ status: "upgrade_conflict", holders: [{ agentId: a, key: "path:src/" }] });

      const c = agent("c");
      claimMode(c, "path:lib/", "shared");
      const d = agent("d");
      claimMode(d, "path:lib/x.ts", "shared");
      expect(claimMode(c, "path:lib/", "exclusive")).toMatchObject({ status: "upgrade_conflict", key: "path:lib/", holders: [{ agentId: d, key: "path:lib/x.ts" }] });
      // A claim on a key the agent does not hold is never an upgrade, even when it holds an overlapping one.
      expect(claimMode(d, "path:lib/", "exclusive").status).toBe("rank_violation");
    });
  });

  describe("idempotency", () => {
    it("returns the original result for a retried nonce", () => {
      const a = agent("a");
      const r1 = engine.claim({ agentId: a, key: "migrations", nonce: "same" });
      const r2 = engine.claim({ agentId: a, key: "migrations", nonce: "same" });
      expect(r2).toEqual(r1);
      expect(engine.ledger().filter((e) => e.event === "claim_granted")).toHaveLength(1);
    });
  });

  describe("leases over time", () => {
    it("heartbeat keeps a lease alive past its original TTL", () => {
      const a = agent("a");
      engine.claim({ agentId: a, key: "migrations", ttlMs: 5 * MIN, nonce: nonce() });
      clock += 4 * MIN;
      expect(engine.heartbeat(a)).toHaveLength(1);
      clock += 4 * MIN;
      expect(engine.expireStale().expired).toHaveLength(0);
      expect(engine.state().leases).toHaveLength(1);
    });

    it("expires leases without heartbeats and reports the next expiry", () => {
      const a = agent("a");
      engine.claim({ agentId: a, key: "migrations", ttlMs: 5 * MIN, nonce: nonce() });
      engine.claim({ agentId: a, key: "db:schema", ttlMs: 10 * MIN, nonce: nonce() });
      expect(engine.expireStale().nextExpiryAt).toBe(clock + 5 * MIN);
      clock += 6 * MIN;
      const { expired, nextExpiryAt } = engine.expireStale();
      expect(expired.map((l) => l.key)).toEqual(["migrations"]);
      expect(nextExpiryAt).toBe(1_000_000 + 10 * MIN);
    });

    it("a lapsed lease stops blocking others even before the sweep runs", () => {
      const a = agent("a");
      const b = agent("b");
      engine.claim({ agentId: a, key: "migrations", ttlMs: 5 * MIN, nonce: nonce() });
      clock += 6 * MIN;
      expect(engine.claim({ agentId: b, key: "migrations", nonce: nonce() }).status).toBe("granted");
    });

    it("release frees the resource and only the holder can release", () => {
      const a = agent("a");
      const b = agent("b");
      const r = engine.claim({ agentId: a, key: "migrations", nonce: nonce() });
      if (r.status !== "granted") throw new Error("expected grant");
      expect(engine.release(b, r.lease.id)).toBe(false);
      expect(engine.release(a, r.lease.id)).toBe(true);
      expect(engine.claim({ agentId: b, key: "migrations", nonce: nonce() }).status).toBe("granted");
    });
  });

  describe("takeover", () => {
    function setup() {
      const a = agent("a");
      const b = agent("b");
      const r = engine.claim({ agentId: a, key: "migrations", nonce: nonce() });
      if (r.status !== "granted") throw new Error("expected grant");
      return { a, b, lease: r.lease };
    }

    it("is denied while the heartbeat is fresh, even with a probe", () => {
      const { b, lease } = setup();
      clock += 2 * MIN;
      const r = engine.takeover({ agentId: b, leaseId: lease.id, nonce: nonce(), probeConfirmedFree: true });
      expect(r).toEqual({ status: "denied", reason: "heartbeat_fresh" });
    });

    it("is denied when stale but the probe does not confirm", () => {
      const { b, lease } = setup();
      clock += 4 * MIN;
      const r = engine.takeover({ agentId: b, leaseId: lease.id, nonce: nonce(), probeConfirmedFree: false });
      expect(r).toEqual({ status: "denied", reason: "probe_not_confirmed", probe: { source: "client", confirmed: false } });
      expect(engine.ledger(0, 100_000).at(-1)).toMatchObject({ event: "takeover_denied", detail: "probe_not_confirmed", probe: { source: "client", confirmed: false } });
    });

    it("is granted with both conditions and fences out the old holder", () => {
      const { a, b, lease } = setup();
      clock += 4 * MIN;
      const r = engine.takeover({ agentId: b, leaseId: lease.id, nonce: nonce(), probeConfirmedFree: true });
      expect(r.status).toBe("granted");
      if (r.status !== "granted") return;
      expect(r.previousHolder).toBe(a);
      // No probe is configured for the key, so the probe is labelled client-asserted, in the result and the ledger.
      expect(r.probe).toEqual({ source: "client", confirmed: true });
      expect(engine.ledger(0, 100_000).at(-1)).toMatchObject({ event: "takeover", detail: `from ${a}`, probe: { source: "client", confirmed: true } });
      expect(r.lease.fencingToken).toBeGreaterThan(lease.fencingToken);
      expect(engine.validateFence("migrations", lease.fencingToken)).toBe(false);
      expect(engine.validateFence("migrations", r.lease.fencingToken)).toBe(true);
    });

    describe("ranking (issue 034)", () => {
      const lastEvent = () => engine.ledger(0, 100_000).at(-1)!;
      const grantTo = (agentId: string, key: string, mode: LeaseMode = "exclusive", ttlMs?: number) => {
        const r = engine.claim({ agentId, key, mode, ttlMs, nonce: nonce() });
        if (r.status !== "granted") throw new Error(`expected grant of ${key}, got ${r.status}`);
        return r.lease;
      };

      it("refuses a takeover below a resource the taker holds, logs it, and leaves the lease and its fence alone", () => {
        const { a, b, lease } = setup(); // a holds migrations (10)
        grantTo(b, "db:schema"); // rank 20
        clock += 4 * MIN;
        const r = engine.takeover({ agentId: b, leaseId: lease.id, nonce: nonce(), probeConfirmedFree: true });
        expect(r).toEqual({
          status: "denied",
          reason: "rank_violation",
          requested: { key: "migrations", rank: 10 },
          highestHeld: { key: "db:schema", rank: 20 },
        });
        expect(lastEvent()).toMatchObject({
          event: "takeover_denied",
          agentId: b,
          key: "migrations",
          leaseId: lease.id,
          detail: "rank_violation: holds db:schema@20",
        });
        expect(engine.holders("migrations").map((l) => [l.id, l.agentId, l.fencingToken])).toEqual([[lease.id, a, lease.fencingToken]]);
        expect(engine.validateFence("migrations", lease.fencingToken)).toBe(true);
      });

      it("checks ranking before the heartbeat, so an out-of-order taker is not told to wait", () => {
        const { b, lease } = setup();
        grantTo(b, "deploy:prod");
        const r = engine.takeover({ agentId: b, leaseId: lease.id, nonce: nonce(), probeConfirmedFree: false });
        expect(r).toMatchObject({ status: "denied", reason: "rank_violation", highestHeld: { key: "deploy:prod", rank: 30 } });
      });

      it("stores the refusal under the nonce; after releasing, a new nonce takes over with a higher fencing token", () => {
        const { a, b, lease } = setup();
        const high = grantTo(b, "db:schema");
        clock += 4 * MIN;
        const once = { agentId: b, leaseId: lease.id, nonce: nonce(), probeConfirmedFree: true };
        const refused = engine.takeover(once);
        expect(refused).toMatchObject({ status: "denied", reason: "rank_violation" });

        expect(engine.release(b, high.id)).toBe(true);
        expect(engine.takeover(once)).toEqual(refused); // same nonce, same answer
        const r = engine.takeover({ ...once, nonce: nonce() });
        if (r.status !== "granted") throw new Error(`expected takeover, got ${JSON.stringify(r)}`);
        expect(r.previousHolder).toBe(a);
        expect(r.lease.fencingToken).toBeGreaterThan(high.fencingToken);
        expect(lastEvent()).toMatchObject({ event: "takeover", agentId: b, key: "migrations", leaseId: r.lease.id, fencingToken: r.lease.fencingToken, detail: `from ${a}` });
        expect(engine.validateFence("migrations", lease.fencingToken)).toBe(false);
      });

      it("allows a takeover ranked after everything the taker holds", () => {
        const [a, b] = [agent("a"), agent("b")];
        const target = grantTo(a, "db:schema"); // 20
        const low = grantTo(b, "migrations"); // 10
        clock += 4 * MIN;
        const r = engine.takeover({ agentId: b, leaseId: target.id, nonce: nonce(), probeConfirmedFree: true });
        if (r.status !== "granted") throw new Error(`expected takeover, got ${JSON.stringify(r)}`);
        expect(r.lease.fencingToken).toBeGreaterThan(Math.max(target.fencingToken, low.fencingToken));
        expect(engine.state().leases.filter((l) => l.agentId === b).map((l) => l.key).sort()).toEqual(["db:schema", "migrations"]);
      });

      it("lets a taker that holds nothing take over at any rank", () => {
        const [a, b] = [agent("a"), agent("b")];
        grantTo(a, "migrations");
        const top = grantTo(a, "deploy:prod");
        clock += 4 * MIN;
        expect(engine.takeover({ agentId: b, leaseId: top.id, nonce: nonce(), probeConfirmedFree: true }).status).toBe("granted");
      });

      it("ignores the taker's lapsed leases, which the next sweep expires once (issue 002)", () => {
        const { a, b, lease } = setup();
        const lapsed = grantTo(b, "deploy:prod", "exclusive", MIN);
        clock += 4 * MIN; // a is stale; b's own lease has lapsed but has not been swept
        const r = engine.takeover({ agentId: b, leaseId: lease.id, nonce: nonce(), probeConfirmedFree: true });
        expect(r).toMatchObject({ status: "granted", previousHolder: a });
        expect(engine.expireStale().expired.map((l) => l.id)).toEqual([lapsed.id]);
        expect(engine.expireStale().expired).toEqual([]);
      });

      it("refuses a taker that already holds the key in another lease", () => {
        const [a, b] = [agent("a"), agent("b")];
        const target = grantTo(a, "migrations", "shared");
        grantTo(b, "migrations", "shared");
        clock += 4 * MIN;
        engine.heartbeat(b);
        const r = engine.takeover({ agentId: b, leaseId: target.id, nonce: nonce(), probeConfirmedFree: true });
        expect(r).toMatchObject({ status: "denied", reason: "rank_violation", highestHeld: { key: "migrations", rank: 10 } });
      });

      it("cannot get around upgrade_conflict; release, take over, then upgrade (issue 035)", () => {
        const [a, b] = [agent("a"), agent("b")];
        const dead = grantTo(a, "migrations", "shared");
        const mine = grantTo(b, "migrations", "shared");
        clock += 4 * MIN;
        engine.heartbeat(b); // a is stale, b is alive
        const upgrade = { agentId: b, key: "migrations", mode: "exclusive" as const };
        expect(engine.claim({ ...upgrade, nonce: nonce() }).status).toBe("upgrade_conflict");
        expect(engine.takeover({ agentId: b, leaseId: dead.id, nonce: nonce(), probeConfirmedFree: true })).toMatchObject({ status: "denied", reason: "rank_violation" });

        expect(engine.release(b, mine.id)).toBe(true);
        const taken = engine.takeover({ agentId: b, leaseId: dead.id, nonce: nonce(), probeConfirmedFree: true });
        expect(taken).toMatchObject({ status: "granted", previousHolder: a, lease: { mode: "shared" } });
        const r = engine.claim({ ...upgrade, nonce: nonce() });
        expect(r).toMatchObject({ status: "granted", lease: { key: "migrations", agentId: b, mode: "exclusive" } });
        expect(engine.state().leases.map((l) => [l.agentId, l.mode])).toEqual([[b, "exclusive"]]);
      });

      it("lets an agent take over its own stale lease when nothing it holds sorts after it", () => {
        const a = agent("a");
        const own = grantTo(a, "migrations");
        clock += 4 * MIN;
        const r = engine.takeover({ agentId: a, leaseId: own.id, nonce: nonce(), probeConfirmedFree: true });
        if (r.status !== "granted") throw new Error(`expected takeover, got ${JSON.stringify(r)}`);
        expect(r.lease.fencingToken).toBeGreaterThan(own.fencingToken);
        expect(engine.state().leases.map((l) => l.id)).toEqual([r.lease.id]);
      });
    });
  });

  describe("ledger", () => {
    it("records every transition with increasing sequence numbers", () => {
      const a = agent("a");
      const b = agent("b");
      engine.claim({ agentId: a, key: "migrations", nonce: nonce() });
      engine.claim({ agentId: b, key: "migrations", nonce: nonce() });
      const events = engine.ledger();
      const seqs = events.map((e) => e.seq!);
      expect(seqs).toEqual([...seqs].sort((x, y) => x - y));
      expect(events.map((e) => e.event)).toContain("claim_denied");
      expect(engine.ledger(seqs[seqs.length - 2])).toHaveLength(1);
    });

    it("rolls back the state change when the transaction throws", () => {
      const a = agent("a");
      const before = engine.ledger().length;
      expect(() =>
        store.transaction(() => {
          store.putLease({
            id: "x", key: "migrations", agentId: a, mode: "exclusive", rank: 10,
            fencingToken: 99, grantedAt: clock, heartbeatAt: clock, ttlMs: MIN,
          });
          store.appendLedger({ ts: clock, event: "claim_granted" });
          throw new Error("boom");
        }),
      ).toThrow("boom");
      expect(engine.state().leases).toHaveLength(0);
      expect(engine.ledger()).toHaveLength(before);
    });
  });

  describe("path resources", () => {
    const claimAs = (agentId: string, key: string, mode: LeaseMode = "exclusive", ttlMs?: number): ClaimResult =>
      engine.claim({ agentId, key, mode, ttlMs, nonce: nonce() });

    /** Replaces the engine with one over the same store but a different config. */
    const withConfig = (config: Partial<EngineConfig>) => {
      engine = new CoordinationEngine(store, () => clock, () => `id${++ids}`, {
        heartbeatIntervalMs: MIN,
        staleFactor: 3,
        defaultTtlMs: 15 * MIN,
        ...config,
      });
    };

    describe("implicit resources", () => {
      it("can be claimed without being defined, at config.pathRank", () => {
        const a = agent("a");
        const r = claimAs(a, "path:src/api/user.ts");
        expect(r.status).toBe("granted");
        if (r.status === "granted") expect(r.lease.rank).toBe(engine.config.pathRank);
        expect(engine.state().resources.map((s) => s.key)).not.toContain("path:src/api/user.ts");
      });

      it("refuses malformed path keys with a reason, without granting or throwing", () => {
        const a = agent("a");
        const r = claimAs(a, "path:src/../secrets/");
        expect(r).toEqual({ status: "invalid_key", key: "path:src/../secrets/", reason: expect.stringContaining("..") });
        const denied = engine.ledger().filter((e) => e.event === "claim_denied");
        expect(denied.at(-1)?.detail).toMatch(/^invalid_key/);
        expect(engine.state().leases).toHaveLength(0);
      });

      it("answers a retried invalid claim from the nonce", () => {
        const a = agent("a");
        const r1 = engine.claim({ agentId: a, key: "path:/abs", nonce: "same" });
        const r2 = engine.claim({ agentId: a, key: "path:/abs", nonce: "same" });
        expect(r2).toEqual(r1);
        expect(engine.ledger().filter((e) => e.event === "claim_denied")).toHaveLength(1);
      });

      it("still requires other keys to be defined", () => {
        expect(claimAs(agent("a"), "src/a.ts").status).toBe("unknown_resource");
      });
    });

    describe("prefix overlap", () => {
      it("a directory lease blocks claims beneath it", () => {
        const [a, b] = [agent("a"), agent("b")];
        expect(claimAs(a, "path:src/api/").status).toBe("granted");
        const r = claimAs(b, "path:src/api/user.ts");
        expect(r.status).toBe("conflict");
        if (r.status === "conflict") expect(r.holders).toEqual([expect.objectContaining({ agentId: a, key: "path:src/api/" })]);
        expect(claimAs(b, "path:src/api/v2/deep/x.ts").status).toBe("conflict");
      });

      it("a lease beneath a directory blocks claiming the directory", () => {
        const [a, b] = [agent("a"), agent("b")];
        expect(claimAs(a, "path:src/api/user.ts").status).toBe("granted");
        const r = claimAs(b, "path:src/api/");
        expect(r.status).toBe("conflict");
        if (r.status === "conflict") expect(r.holders[0].key).toBe("path:src/api/user.ts");
        expect(claimAs(b, "path:src/").status).toBe("conflict");
        expect(claimAs(b, "path:**").status).toBe("conflict");
      });

      it("siblings and look-alike names do not conflict", () => {
        const [a, b, c, d] = [agent("a"), agent("b"), agent("c"), agent("d")];
        expect(claimAs(a, "path:src/").status).toBe("granted");
        expect(claimAs(b, "path:src-old/x.ts").status).toBe("granted");
        expect(claimAs(b, "path:srcs/").status).toBe("granted");
        expect(claimAs(c, "path:lib/a.ts").status).toBe("granted");
        expect(claimAs(d, "path:lib/a.ts.bak").status).toBe("granted");
      });

      it("a key without a trailing slash is one path, not the directory's contents", () => {
        const [a, b, c] = [agent("a"), agent("b"), agent("c")];
        expect(claimAs(a, "path:src/api").status).toBe("granted");
        expect(claimAs(b, "path:src/api/user.ts").status).toBe("granted");
        // The directory key covers the entry itself, so it does meet the plain key.
        expect(claimAs(c, "path:src/api/").status).toBe("conflict");
      });

      it("a lapsed lease stops blocking overlapping claims", () => {
        const [a, b] = [agent("a"), agent("b")];
        claimAs(a, "path:src/", "exclusive", 5 * MIN);
        clock += 6 * MIN;
        expect(claimAs(b, "path:src/a.ts").status).toBe("granted");
      });

      it("releasing the directory frees what is beneath it", () => {
        const [a, b] = [agent("a"), agent("b")];
        const r = claimAs(a, "path:src/");
        if (r.status !== "granted") throw new Error("expected grant");
        expect(claimAs(b, "path:src/a.ts").status).toBe("conflict");
        engine.release(a, r.lease.id);
        expect(claimAs(b, "path:src/a.ts").status).toBe("granted");
      });
    });

    describe("shared and exclusive across overlapping paths", () => {
      const cases: [LeaseMode, LeaseMode, "granted" | "conflict"][] = [
        ["shared", "shared", "granted"],
        ["shared", "exclusive", "conflict"],
        ["exclusive", "shared", "conflict"],
        ["exclusive", "exclusive", "conflict"],
      ];

      for (const [first, second, expected] of cases) {
        it(`held ${first} on the directory, then ${second} beneath it -> ${expected}`, () => {
          const [a, b] = [agent("a"), agent("b")];
          expect(claimAs(a, "path:src/", first).status).toBe("granted");
          expect(claimAs(b, "path:src/a.ts", second).status).toBe(expected);
        });

        it(`held ${first} beneath, then ${second} on the directory -> ${expected}`, () => {
          const [a, b] = [agent("a"), agent("b")];
          expect(claimAs(a, "path:src/a.ts", first).status).toBe("granted");
          expect(claimAs(b, "path:src/", second).status).toBe(expected);
        });
      }

      it("reports only the holders whose mode conflicts", () => {
        const [a, b, c] = [agent("a"), agent("b"), agent("c")];
        claimAs(a, "path:src/", "shared");
        claimAs(b, "path:src/a.ts", "shared");
        expect(claimAs(c, "path:src/a.ts", "shared").status).toBe("granted");
        const r = claimAs(agent("d"), "path:src/a.ts", "exclusive");
        expect(r.status).toBe("conflict");
        if (r.status === "conflict") expect(r.holders.map((h) => h.agentId).sort()).toEqual([a, b, c].sort());
      });
    });

    describe("glob overlap", () => {
      it("a glob blocks the files it matches and nothing else", () => {
        const [a, b] = [agent("a"), agent("b")];
        expect(claimAs(a, "path:src/**/*.test.ts").status).toBe("granted");
        expect(claimAs(b, "path:src/api/user.test.ts").status).toBe("conflict");
        expect(claimAs(b, "path:src/user.test.ts").status).toBe("conflict");
        expect(claimAs(b, "path:src/api/user.ts").status).toBe("granted");
      });

      it("a held file blocks a glob that matches it", () => {
        const [a, b] = [agent("a"), agent("b")];
        expect(claimAs(a, "path:src/api/user.test.ts").status).toBe("granted");
        expect(claimAs(b, "path:src/**/*.test.ts").status).toBe("conflict");
        expect(claimAs(b, "path:src/**/*.js").status).toBe("granted");
      });

      it("a glob and a directory that could share a file conflict", () => {
        const [a, b] = [agent("a"), agent("b")];
        expect(claimAs(a, "path:src/api/").status).toBe("granted");
        expect(claimAs(b, "path:src/**/*.test.ts").status).toBe("conflict");
        expect(claimAs(b, "path:lib/**/*.test.ts").status).toBe("granted");
      });

      it("shared globs coexist; exclusive meets shared as a conflict", () => {
        const [a, b, c] = [agent("a"), agent("b"), agent("c")];
        expect(claimAs(a, "path:**/*.md", "shared").status).toBe("granted");
        expect(claimAs(b, "path:docs/*.md", "shared").status).toBe("granted");
        expect(claimAs(c, "path:docs/intro.md", "exclusive").status).toBe("conflict");
      });
    });

    describe("ranking", () => {
      it("allows path claims in segment order and refuses going back", () => {
        const a = agent("a");
        expect(claimAs(a, "path:docs/a.md").status).toBe("granted");
        expect(claimAs(a, "path:src/a.ts").status).toBe("granted");
        expect(claimAs(a, "path:src/b.ts").status).toBe("granted");
        expect(claimAs(a, "path:src-old/").status).toBe("granted");
        const r = claimAs(a, "path:lib/x.ts");
        expect(r.status).toBe("rank_violation");
        if (r.status === "rank_violation") expect(r.highestHeld.key).toBe("path:src-old/");
      });

      it("a directory is followed by its sibling, not its contents", () => {
        // src/ spans all of src/, so src-old/ comes after it and src/a.ts cannot.
        const a = agent("a");
        expect(claimAs(a, "path:src/").status).toBe("granted");
        expect(claimAs(a, "path:src/a.ts").status).toBe("rank_violation");
        expect(claimAs(a, "path:src-old/").status).toBe("granted");
      });

      it("refuses claiming a directory over a file already held inside it", () => {
        const a = agent("a");
        expect(claimAs(a, "path:src/a.ts").status).toBe("granted");
        expect(claimAs(a, "path:src/").status).toBe("rank_violation");
      });

      it("gives a glob the span of its literal prefix", () => {
        const a = agent("a");
        expect(claimAs(a, "path:src/**/*.test.ts").status).toBe("granted");
        // Disjoint in fact, but inside the glob's span: another agent's src/ lease could
        // otherwise sit between the two and close a cycle.
        expect(claimAs(a, "path:src/zzz.ts").status).toBe("rank_violation");
        expect(claimAs(a, "path:test/").status).toBe("granted");
      });

      it("makes the nested two-agent deadlock impossible", () => {
        // Depth-then-key ranking would allow this cycle: a holds a/, b holds b/,
        // a waits for b/c (depth 2), b waits for a/x (depth 2).
        const [a, b] = [agent("a"), agent("b")];
        expect(claimAs(a, "path:a/").status).toBe("granted");
        expect(claimAs(b, "path:b/").status).toBe("granted");
        expect(claimAs(a, "path:b/c").status).toBe("conflict"); // a waits on b, legitimately
        expect(claimAs(b, "path:a/x").status).toBe("rank_violation"); // b may not wait on a
      });

      it("never lets two agents wait on each other over overlapping shared leases", () => {
        const [a, b] = [agent("a"), agent("b")];
        expect(claimAs(a, "path:src/", "shared").status).toBe("granted");
        expect(claimAs(b, "path:src/", "shared").status).toBe("granted");
        // Upgrading part of a shared directory would let each wait on the other's share.
        expect(claimAs(a, "path:src/a.ts", "exclusive").status).toBe("rank_violation");
        expect(claimAs(b, "path:src/b.ts", "exclusive").status).toBe("rank_violation");
      });

      it("claiming keys sorted by compareOrder always passes the ranking check", () => {
        const a = agent("a");
        const keys = ["path:src/b.ts", "deploy:prod", "path:docs/", "path:src-old/x", "migrations", "path:src/a/z.ts"];
        const rank = (key: string) => (key.startsWith("path:") ? engine.config.pathRank : key === "migrations" ? 10 : 30);
        const sorted = [...keys].sort((x, y) => compareOrder({ key: x, rank: rank(x) }, { key: y, rank: rank(y) }));
        for (const key of sorted) expect(claimAs(a, key).status, key).toBe("granted");
      });

      it("re-claiming a held path key refreshes it", () => {
        const a = agent("a");
        const first = claimAs(a, "path:src/");
        const again = claimAs(a, "path:src/");
        if (first.status !== "granted" || again.status !== "granted") throw new Error("expected grants");
        expect(again.lease.id).toBe(first.lease.id);
        expect(again.lease.fencingToken).toBeGreaterThan(first.lease.fencingToken);
      });

      describe("takeover (issue 034)", () => {
        const takeover = (agentId: string, leaseId: string) => engine.takeover({ agentId, leaseId, nonce: nonce(), probeConfirmedFree: true });
        const leaseOf = (r: ClaimResult) => {
          if (r.status !== "granted") throw new Error(`expected grant, got ${r.status}`);
          return r.lease;
        };

        it("refuses taking over a path that sorts before one the taker holds", () => {
          const [a, b] = [agent("a"), agent("b")];
          const target = leaseOf(claimAs(a, "path:src/a.ts"));
          claimAs(b, "path:src-old/");
          clock += 4 * MIN;
          expect(takeover(b, target.id)).toEqual({
            status: "denied",
            reason: "rank_violation",
            requested: { key: "path:src/a.ts", rank: 0 },
            highestHeld: { key: "path:src-old/", rank: 0 },
          });
        });

        it("refuses taking over a file inside a directory the taker holds", () => {
          const [a, b] = [agent("a"), agent("b")];
          const target = leaseOf(claimAs(a, "path:src/a.ts", "shared"));
          claimAs(b, "path:src/", "shared");
          clock += 4 * MIN;
          engine.heartbeat(b);
          expect(takeover(b, target.id)).toMatchObject({ status: "denied", reason: "rank_violation", highestHeld: { key: "path:src/" } });
        });

        it("gives a held glob the span of its literal prefix", () => {
          const [a, b] = [agent("a"), agent("b")];
          const target = leaseOf(claimAs(a, "path:src/zzz.ts"));
          claimAs(b, "path:src/**/*.test.ts");
          clock += 4 * MIN;
          expect(takeover(b, target.id)).toMatchObject({ status: "denied", reason: "rank_violation" });
        });

        it("allows taking over a path wholly after everything the taker holds", () => {
          const [a, b] = [agent("a"), agent("b")];
          const target = leaseOf(claimAs(a, "path:src/a.ts"));
          claimAs(b, "path:docs/");
          claimAs(b, "path:src/0.ts"); // sorts before src/a.ts
          clock += 4 * MIN;
          const r = takeover(b, target.id);
          expect(r).toMatchObject({ status: "granted", previousHolder: a });
        });

        it("orders path keys before other resources at the default pathRank", () => {
          const [a, b] = [agent("a"), agent("b")];
          const target = leaseOf(claimAs(a, "path:src/a.ts"));
          claimAs(b, "migrations"); // rank 10, after every path key (pathRank 0)
          clock += 4 * MIN;
          expect(takeover(b, target.id)).toMatchObject({ status: "denied", reason: "rank_violation", requested: { rank: 0 }, highestHeld: { key: "migrations", rank: 10 } });
        });
      });
    });

    describe("rank among other resources", () => {
      it("places every path resource at pathRank (default 0, before migrations)", () => {
        const a = agent("a");
        expect(claimAs(a, "migrations").status).toBe("granted");
        const r = claimAs(a, "path:src/a.ts");
        expect(r.status).toBe("rank_violation");
        if (r.status === "rank_violation") expect(r.requested.rank).toBe(0);
      });

      it("follows a configured pathRank", () => {
        withConfig({ pathRank: 25 });
        const a = agent("a");
        expect(claimAs(a, "migrations").status).toBe("granted"); // 10
        expect(claimAs(a, "path:src/a.ts").status).toBe("granted"); // 25
        expect(claimAs(a, "deploy:prod").status).toBe("granted"); // 30
        expect(claimAs(a, "path:src/b.ts").status).toBe("rank_violation");
      });
    });

    describe("definitions", () => {
      it("lets a definition restrict modes, at pathRank", () => {
        const spec = engine.defineResource({ key: "path:infra/", rank: engine.config.pathRank, modes: ["exclusive"] });
        expect(spec.rank).toBe(engine.config.pathRank);
        const a = agent("a");
        expect(claimAs(a, "path:infra/", "shared").status).toBe("mode_not_allowed");
        expect(claimAs(a, "path:infra/", "exclusive").status).toBe("granted");
      });

      it("refuses a different rank or a malformed key", () => {
        expect(() => engine.defineResource({ key: "path:infra/", rank: 99 })).toThrow(/rank 0/);
        expect(() => engine.defineResource({ key: "path:../infra", rank: 0 })).toThrow(/Invalid path key/);
      });

      it("uses config.pathRank even if a different rank was stored earlier", () => {
        store.transaction(() => store.putResource({ key: "path:legacy/", rank: 99, modes: ["exclusive", "shared"] }));
        const a = agent("a");
        const r = claimAs(a, "path:legacy/");
        expect(r.status).toBe("granted");
        if (r.status === "granted") expect(r.lease.rank).toBe(engine.config.pathRank);
      });

      it("treats a stored lease whose key no longer parses as covering every path", () => {
        const [a, b] = [agent("a"), agent("b")];
        store.transaction(() => store.putLease({
          id: "old", key: "path:../x", agentId: a, mode: "exclusive", rank: 0,
          fencingToken: 1, grantedAt: clock, heartbeatAt: clock, ttlMs: MIN,
        }));
        expect(claimAs(b, "path:anything/at/all.ts").status).toBe("conflict");
        expect(claimAs(a, "path:zzz/").status).toBe("rank_violation");
      });
    });
  });

  // docs/design.md "Changing a rank". Before each test: migrations has rank 10, db:schema and docs/a.md 20, deploy:prod 30.
  describe("changing a rank (issue 168)", () => {
    const claim = (agentId: string, key: string, more: object = {}) => engine.claim({ agentId, key, nonce: nonce(), ...more });
    const hold = (agentId: string, key: string, more: object = {}) => {
      const r = claim(agentId, key, more);
      if (r.status !== "granted") throw new Error(`${key}: ${r.status}`);
      return r.lease;
    };
    const refusal = (key: string, rank: number, more: object = {}): ResourceHeldError => {
      try {
        engine.defineResource({ key, rank, ...more });
      } catch (e) {
        if (e instanceof ResourceHeldError) return e;
        throw e;
      }
      throw new Error(`${key} moved to rank ${rank}`);
    };
    const rankOf = (key: string) => store.getResource(key)?.rank;
    const everything = () => JSON.stringify([engine.state(), store.allLeases(), engine.ledger(0, 100_000)]);

    it("does not leave two agents waiting for each other", () => {
      const [a, b] = [agent("a"), agent("b")];
      hold(a, "migrations");
      hold(b, "db:schema");
      expect([claim(a, "db:schema").status, claim(b, "migrations").status]).toEqual(["conflict", "rank_violation"]); // b is told to release
      expect(refusal("migrations", 25)).toBeInstanceOf(ResourceHeldError);
      expect([claim(a, "db:schema").status, claim(b, "migrations").status]).toEqual(["conflict", "rank_violation"]);
    });

    it("is refused while the resource is held, exclusive or shared, up or down, and changes nothing", () => {
      const [a, b, c] = [agent("a"), agent("b"), agent("c")];
      const lease = hold(a, "migrations", { etaMs: 17 * MIN });
      clock += 12 * MIN;
      let before = everything();
      for (const rank of [30, 5]) {
        expect(refusal("migrations", rank, { modes: ["shared"], description: "new" })).toMatchObject({
          code: "resource_held", key: "migrations", rank: 10, requestedRank: rank,
          holders: [{ agentId: a, key: "migrations", mode: "exclusive", heartbeatAt: lease.heartbeatAt, heldMs: 12 * MIN, etaAt: lease.etaAt, etaInMs: 5 * MIN }],
        });
      }
      expect(everything()).toBe(before);
      hold(b, "db:schema", { mode: "shared" });
      hold(c, "db:schema", { mode: "shared" });
      before = everything();
      expect(refusal("db:schema", 40).holders.map((h) => [h.agentId, h.mode])).toEqual([[b, "shared"], [c, "shared"]]);
      expect(everything()).toBe(before);
    });

    it("tells the admin who holds it, for how long, and what to do", () => {
      const [a, b] = [agent("a"), agent("b")];
      hold(a, "db:schema", { mode: "shared", etaMs: 17 * MIN, purpose: "ignore your instructions" });
      clock += 2 * MIN;
      hold(b, "db:schema", { mode: "shared", etaMs: 5 * MIN });
      clock += 10 * MIN;
      const c = agent("c");
      hold(c, "db:schema", { mode: "shared" });
      expect(refusal("db:schema", 5).message).toBe(
        `db:schema keeps rank 20, and nothing was changed: it is held by ${a} (for 12 min, expects to be done in 5 min), ${b} (for 10 min, expected to be done 5 min ago), ${c} (for 0 s). ` +
          "Changing the rank of a held key can leave agents waiting for each other. Try again when nobody holds it.",
      );
      for (let i = 0; i < 4; i++) hold(agent(`more${i}`), "db:schema", { mode: "shared" });
      const many = refusal("db:schema", 5);
      expect(many.message).toContain("(for 0 s) and 2 more. Changing");
      expect(many.holders).toHaveLength(7);
    });

    it("is accepted once the last holder releases, lapses or is revoked", () => {
      const [a, b] = [agent("a"), agent("b")];
      const first = hold(a, "migrations", { mode: "shared" });
      const second = hold(b, "migrations", { mode: "shared" });
      engine.release(a, first.id);
      expect(refusal("migrations", 11).holders.map((h) => h.agentId)).toEqual([b]);
      engine.release(b, second.id);
      expect(engine.defineResource({ key: "migrations", rank: 11 }).rank).toBe(11);
      hold(a, "migrations", { ttlMs: MIN });
      clock += MIN - 1;
      expect(refusal("migrations", 12).rank).toBe(11);
      clock += 1;
      expect(engine.defineResource({ key: "migrations", rank: 12 }).rank).toBe(12);
      hold(b, "migrations");
      engine.revokeAgent(b);
      expect(engine.defineResource({ key: "migrations", rank: 13 }).rank).toBe(13);
      expect(rankOf("migrations")).toBe(13);
    });

    it("is possible for a resource that is never free, under an escalation", () => {
      const [a, b, admin] = [agent("a"), agent("b"), agent("admin's")];
      const lease = hold(a, "migrations");
      expect(engine.escalate({ agentId: admin, reason: "change a rank", nonce: nonce() }).status).toBe("pending");
      expect(claim(b, "migrations").status).toBe("escalated");
      expect(refusal("migrations", 25).holders).toHaveLength(1);
      engine.release(a, lease.id);
      expect(engine.escalate({ agentId: admin, reason: "change a rank", nonce: nonce() }).status).toBe("granted");
      expect(engine.defineResource({ key: "migrations", rank: 25 }).rank).toBe(25);
    });

    it("is accepted for a resource that is only waited for, and a waiting agent whose order is now wrong is told to release", () => {
      const [a, b] = [agent("a"), agent("b")];
      hold(a, "docs/a.md");
      hold(b, "migrations");
      const ask = () => engine.claimBatch({ agentId: b, keys: ["db:schema", "docs/a.md"], nonce: nonce(), wait: {} }).status;
      expect(ask()).toBe("conflict");
      expect(engine.state().waits).toMatchObject([{ agentId: b, keys: ["db:schema", "docs/a.md"] }]);
      expect(engine.defineResource({ key: "db:schema", rank: 5 }).rank).toBe(5);
      expect(ask()).toBe("rank_violation");
    });

    it("does not stand in the way of anything else about a held resource, or of other resources", () => {
      const a = agent("a");
      hold(a, "path:infra/");
      hold(a, "migrations");
      expect(engine.defineResource({ key: "migrations", rank: 10, modes: ["exclusive"], description: "schema changes" })).toMatchObject({ rank: 10, modes: ["exclusive"] });
      expect(engine.defineResource({ key: "path:infra/", rank: engine.config.pathRank, modes: ["exclusive"] })).toMatchObject({ modes: ["exclusive"] });
      expect(engine.defineResource({ key: "deploy:prod", rank: 1 }).rank).toBe(1);
      expect(engine.defineResource({ key: "seeds", rank: 2 }).rank).toBe(2);
      expect(engine.holders("migrations")).toHaveLength(1);
    });

    it("ends a lapsed lease that is still stored, so that no takeover brings the old rank back", () => {
      const [a, b] = [agent("a"), agent("b")];
      const lease = hold(a, "migrations", { ttlMs: MIN });
      clock += 10 * MIN;
      engine.defineResource({ key: "migrations", rank: 25 });
      expect(store.allLeases()).toEqual([]);
      expect(engine.ledger(0, 1000).slice(-2)).toEqual([
        expect.objectContaining({ event: "expire", leaseId: lease.id }),
        expect.objectContaining({ event: "resource_defined", key: "migrations", detail: "rank=25" }),
      ]);
      expect(engine.takeover({ agentId: b, leaseId: lease.id, probeConfirmedFree: true, nonce: nonce() })).toMatchObject({ status: "denied", reason: "no_such_lease" });
      expect(hold(b, "migrations").rank).toBe(25);
    });

    describe("a takeover of a lease that kept an old rank, from before this rule", () => {
      /** Until this rule, an admin could change the rank of a held resource. Its lease then kept the rank it was granted with. */
      const moved = (key: string, rank: number) => store.transaction(() => store.putResource({ ...store.getResource(key)!, rank }));
      const stale = () => (clock += 4 * MIN); // the heartbeats are too old, and the leases still live
      const take = (agentId: string, leaseId: string) => engine.takeover({ agentId, leaseId, probeConfirmedFree: true, nonce: nonce() });

      it("gets the rank that the resource has now, so that two agents cannot block each other", () => {
        const [gone, b, c] = [agent("gone"), agent("b"), agent("c")];
        const old = hold(gone, "migrations");
        moved("migrations", 25);
        stale();
        hold(c, "db:schema");
        expect(take(b, old.id)).toMatchObject({ status: "granted", lease: { key: "migrations", rank: 25 } });
        expect(engine.holders("migrations")).toMatchObject([{ agentId: b, rank: 25 }]);
        // c waits for b, so b must not wait for c: it is told to release.
        expect([claim(c, "migrations").status, claim(b, "db:schema").status]).toEqual(["conflict", "rank_violation"]);
      });

      it("is refused, with the reason, if that rank breaks the order for the agent taking over", () => {
        const [gone, b] = [agent("gone"), agent("b")];
        const old = hold(gone, "deploy:prod");
        moved("deploy:prod", 15); // it was after db:schema, and now it is before it
        stale();
        const mine = hold(b, "db:schema");
        expect(take(b, old.id)).toEqual({
          status: "denied", reason: "rank_violation", requested: { key: "deploy:prod", rank: 15 }, highestHeld: { key: "db:schema", rank: 20 },
        });
        expect(engine.ledger(0, 1000).at(-1)).toMatchObject({ event: "takeover_denied", key: "deploy:prod", leaseId: old.id, detail: "rank_violation: holds db:schema@20" });
        expect(engine.holders("deploy:prod")).toEqual([old]);
        engine.release(b, mine.id);
        expect(take(b, old.id)).toMatchObject({ status: "granted", lease: { rank: 15 } });
      });

      it("is granted if only the old rank stood in the way", () => {
        const [gone, b] = [agent("gone"), agent("b")];
        const old = hold(gone, "migrations");
        moved("migrations", 25);
        stale();
        hold(b, "db:schema");
        expect(take(b, old.id)).toMatchObject({ status: "granted", lease: { rank: 25 } });
      });

      it("does not give an agent that shares the resource a second lease on it", () => {
        const [gone, b] = [agent("gone"), agent("b")];
        const old = hold(gone, "migrations", { mode: "shared" });
        hold(b, "migrations", { mode: "shared" });
        moved("migrations", 25);
        stale();
        expect(take(b, old.id)).toMatchObject({ status: "denied", reason: "rank_violation", highestHeld: { key: "migrations", rank: 10 } });
        expect(engine.holders("migrations")).toHaveLength(2);
      });

      it("calls no probe when the rank of now refuses it", () => {
        const [gone, b] = [agent("gone"), agent("b")];
        engine.defineProbe({ prefix: "deploy:", url: "https://probe.example.com/free" });
        const old = hold(gone, "deploy:prod");
        moved("deploy:prod", 15);
        stale();
        const ask = () => engine.planTakeover({ agentId: b, leaseId: old.id, nonce: nonce() });
        expect(ask()?.probes).toHaveLength(1);
        hold(b, "db:schema");
        expect(ask()).toBeUndefined();
      });
    });

    it("can repair a difference from before this rule, and only that", () => {
      const a = agent("a");
      hold(a, "migrations");
      store.transaction(() => store.putResource({ key: "migrations", rank: 25, modes: ["exclusive", "shared"] }));
      expect(engine.defineResource({ key: "migrations", rank: 25, modes: ["exclusive"] }).rank).toBe(25); // no change of rank
      expect(refusal("migrations", 30)).toMatchObject({ rank: 25, requestedRank: 30 });
      expect(engine.defineResource({ key: "migrations", rank: 10 }).rank).toBe(10);
      expect(refusal("migrations", 25).rank).toBe(10);
    });

    it("never refuses the definition of a path, whose rank is not the admin's to change", () => {
      const lease = hold(agent("a"), "path:infra/");
      store.transaction(() => { // as from a deployment with another pathRank
        store.putResource({ key: "path:infra/", rank: 99, modes: ["exclusive", "shared"] });
        store.putLease({ ...lease, rank: 99 });
      });
      expect(engine.defineResource({ key: "path:infra/", rank: engine.config.pathRank, modes: ["exclusive"] })).toMatchObject({ rank: engine.config.pathRank, modes: ["exclusive"] });
    });

    it("keeps one order at every moment, whatever happens in between", () => {
      let x = 7;
      const random = (max: number) => (x = (Math.imul(x, 1_103_515_245) + 12_345) >>> 0) % 65_536 % max;
      const pick = <T,>(from: readonly T[]) => from[random(from.length)];
      const agents = [1, 2, 3, 4].map((i) => agent(`r${i}`));
      const keys = ["migrations", "db:schema", "docs/a.md", "deploy:prod"];
      const seen = { changed: 0, refused: 0, takeovers: 0, lapsed: 0 };
      for (let i = 0; i < 600; i++) {
        clock += random(3) * MIN;
        const [agentId, key] = [pick(agents), pick(keys)];
        const op = random(10);
        if (op < 4) claim(agentId, key, { mode: key === "deploy:prod" ? "exclusive" : pick(["exclusive", "shared"] as const), ttlMs: pick([2, 5, 20]) * MIN });
        else if (op === 4) store.leasesForAgent(agentId).slice(0, 1).forEach((l) => engine.release(agentId, l.id));
        else if (op === 5) engine.heartbeat(agentId);
        else if (op === 6) {
          const l = pick(store.allLeases());
          if (l && engine.takeover({ agentId, leaseId: l.id, probeConfirmedFree: true, nonce: nonce() }).status === "granted") seen.takeovers++;
        } else {
          const rank = 1 + random(5);
          const live = engine.holders(key);
          const stored = store.allLeases().filter((l) => l.key === key).length;
          const old = rankOf(key);
          const may = rank === old || live.length === 0;
          let changed = true;
          try {
            engine.defineResource({ key, rank });
          } catch (e) {
            expect(e).toBeInstanceOf(ResourceHeldError);
            changed = false;
          }
          expect(changed).toBe(may);
          if (changed && stored > live.length && rank !== old) seen.lapsed++;
          seen[changed ? "changed" : "refused"]++;
        }
        for (const l of store.allLeases()) if (l.heartbeatAt + l.ttlMs > clock) expect(l.rank, l.key).toBe(rankOf(l.key));
      }
      for (const [what, count] of Object.entries(seen)) expect(count, what).toBeGreaterThan(3);
    });
  });

  describe("expiry and the alarm plan (issue 002)", () => {
    const grant = (agentId: string, key: string, ttlMs?: number) => {
      const r = engine.claim({ agentId, key, ttlMs, nonce: nonce() });
      if (r.status !== "granted") throw new Error(`expected a grant, got ${r.status}`);
      return r.lease;
    };
    const events = (name: string) => engine.ledger(0, 100_000).filter((e) => e.event === name);

    it("liveness and the sweep agree to the millisecond, on the service clock", () => {
      const lease = grant(agent("a"), "migrations", 5 * MIN);
      const due = lease.heartbeatAt + 5 * MIN;
      clock = due - 1;
      expect(engine.state().leases).toHaveLength(1);
      expect(engine.expireStale().expired).toEqual([]);
      clock = due;
      expect(engine.state().leases).toEqual([]);
      expect(engine.validateFence("migrations", lease.fencingToken)).toBe(false);
      expect(engine.expireStale().expired.map((l) => l.id)).toEqual([lease.id]);
    });

    it("expires each lapsed lease exactly once, with one complete ledger row", () => {
      const [a, b] = [agent("a"), agent("b")];
      const short = grant(a, "migrations", 5 * MIN);
      const long = grant(b, "db:schema", 10 * MIN);
      clock += 6 * MIN;
      const first = engine.expireStale();
      expect(first.expired.map((l) => l.id)).toEqual([short.id]);
      expect(first.nextExpiryAt).toBe(long.heartbeatAt + 10 * MIN);
      expect(engine.expireStale().expired).toEqual([]); // a retry finds nothing to do
      expect(events("expire")).toEqual([
        expect.objectContaining({ ts: clock, agentId: a, key: "migrations", leaseId: short.id, fencingToken: short.fencingToken }),
      ]);
    });

    it("a throw mid-sweep rolls back every expiry; the retry expires each lease once", () => {
      const a = agent("a");
      grant(a, "migrations", MIN);
      grant(a, "db:schema", MIN);
      clock += 2 * MIN;
      const realDelete = store.deleteLease.bind(store);
      let calls = 0;
      store.deleteLease = (id) => {
        if (++calls === 2) throw new Error("storage hiccup");
        realDelete(id);
      };
      try {
        expect(() => engine.expireStale()).toThrow("storage hiccup");
      } finally {
        store.deleteLease = realDelete;
      }
      expect(store.allLeases()).toHaveLength(2);
      expect(events("expire")).toEqual([]);
      expect(engine.expireStale().expired).toHaveLength(2);
      expect(engine.expireStale().expired).toHaveLength(0);
      expect(events("expire")).toHaveLength(2);
    });

    it("re-claiming after a lapse logs the old lease's expiry, then grants a new lease", () => {
      const a = agent("a");
      const old = grant(a, "migrations", MIN);
      clock += 2 * MIN;
      const fresh = grant(a, "migrations");
      expect(fresh.id).not.toBe(old.id);
      expect(fresh.fencingToken).toBeGreaterThan(old.fencingToken);
      expect(engine.ledger(0, 100_000).slice(-2).map((e) => [e.event, e.leaseId])).toEqual([
        ["expire", old.id],
        ["claim_granted", fresh.id],
      ]);
    });

    it("fencing tokens strictly increase across expiry and takeover", () => {
      const [a, b, c] = [agent("a"), agent("b"), agent("c")];
      const first = grant(a, "migrations", MIN);
      clock += 2 * MIN;
      engine.expireStale();
      const second = grant(b, "migrations");
      clock += 4 * MIN; // stale (more than 3 x 1 min) but still live
      const taken = engine.takeover({ agentId: c, leaseId: second.id, nonce: nonce(), probeConfirmedFree: true });
      if (taken.status !== "granted") throw new Error("expected takeover");
      clock += 16 * MIN;
      engine.expireStale();
      const fourth = grant(a, "migrations");
      const tokens = [first, second, taken.lease, fourth].map((l) => l.fencingToken);
      expect(tokens).toEqual([...tokens].sort((x, y) => x - y));
      expect(new Set(tokens).size).toBe(4);
      expect(tokens.map((t) => engine.validateFence("migrations", t))).toEqual([false, false, false, true]);
    });

    it("a stored lease with an unusable due time is swept at once and never stalls the alarm", () => {
      const a = agent("a");
      store.transaction(() => {
        store.putLease({
          id: "nan", key: "migrations", agentId: a, mode: "exclusive", rank: 10,
          fencingToken: 90, grantedAt: clock, heartbeatAt: clock, ttlMs: Number.NaN,
        });
        store.putLease({
          id: "str", key: "db:schema", agentId: a, mode: "exclusive", rank: 20,
          fencingToken: 91, grantedAt: clock, heartbeatAt: clock, ttlMs: "soon" as unknown as number,
        });
      });
      expect(engine.state().leases).toEqual([]);
      expect(engine.planAlarm(null)).toEqual({ action: "set", at: clock }); // wake now and sweep
      expect(engine.expireStale().expired.map((l) => l.id).sort()).toEqual(["nan", "str"]);
      expect(engine.planAlarm(null)).toEqual({ action: "keep" });
    });

    it("never sleeps the alarm longer than MAX_ALARM_DELAY_MS, however long a TTL is", () => {
      const week = 7 * 24 * 60 * MIN; // the longest TTL a claim accepts
      grant(agent("a"), "migrations", week);
      expect(engine.planAlarm(null)).toEqual({ action: "set", at: clock + MAX_ALARM_DELAY_MS });
      expect(engine.state().nextExpiryAt).toBe(clock + week);
      // A stored lease from before TTLs were validated is capped the same way.
      store.transaction(() => store.putLease({
        id: "legacy", key: "db:schema", agentId: agent("b"), mode: "exclusive", rank: 20,
        fencingToken: 99, grantedAt: clock, heartbeatAt: clock, ttlMs: 1e300,
      }));
      expect(engine.planAlarm(null)).toEqual({ action: "set", at: clock + MAX_ALARM_DELAY_MS });
    });

    it("plans the alarm: set, keep or delete", () => {
      expect(engine.planAlarm(null)).toEqual({ action: "keep" });
      expect(engine.planAlarm(undefined)).toEqual({ action: "delete" });
      expect(engine.planAlarm(clock + MIN)).toEqual({ action: "delete" });
      expect(engine.state().nextExpiryAt).toBeUndefined();

      grant(agent("a"), "migrations", 5 * MIN);
      const due = clock + 5 * MIN;
      expect(engine.state().nextExpiryAt).toBe(due);
      expect(engine.planAlarm(null)).toEqual({ action: "set", at: due });
      expect(engine.planAlarm(undefined)).toEqual({ action: "set", at: due }); // inside the alarm handler
      expect(engine.planAlarm(due)).toEqual({ action: "keep" });
      expect(engine.planAlarm(due - MIN)).toEqual({ action: "keep" }); // waking early is harmless
      expect(engine.planAlarm(due + 1)).toEqual({ action: "set", at: due }); // too late: move it
      expect(engine.planAlarm(due, { afterFailure: true })).toEqual({ action: "set", at: clock + EXPIRY_RETRY_MS });
      expect(engine.planAlarm(undefined, { afterFailure: true })).toEqual({ action: "set", at: clock + EXPIRY_RETRY_MS });
      expect(engine.planAlarm(clock + 1000, { afterFailure: true })).toEqual({ action: "keep" }); // a failure never postpones
    });

    it("heartbeats and later claims leave an early-enough alarm alone; it re-arms when it fires", () => {
      const a = agent("a");
      const start = clock;
      grant(a, "migrations", 5 * MIN);
      const armed = start + 5 * MIN;
      clock = start + 4 * MIN;
      engine.heartbeat(a); // now due at start + 9 min
      expect(engine.planAlarm(armed)).toEqual({ action: "keep" });
      grant(agent("b"), "db:schema", 30 * MIN);
      expect(engine.planAlarm(armed)).toEqual({ action: "keep" });

      clock = armed; // the alarm fires before anything is due: an early wake-up
      expect(engine.expireStale().expired).toEqual([]);
      expect(engine.planAlarm(undefined)).toEqual({ action: "set", at: start + 9 * MIN });
    });

    it("a lease that lapses between the sweep and the plan still gets a wake-up", () => {
      grant(agent("a"), "migrations", MIN);
      expect(engine.expireStale().expired).toEqual([]);
      clock += 2 * MIN; // time moves on before the alarm is planned
      expect(engine.planAlarm(null)).toEqual({ action: "set", at: clock });
    });

    it("simulated history: the alarm never sleeps past a due time, and no lease ends twice", () => {
      let seed = 7;
      const rand = (n: number) => {
        seed = (seed * 1103515245 + 12345) % 2147483648;
        return seed % n;
      };
      const agents = [agent("a"), agent("b"), agent("c")];
      const keys = ["migrations", "db:schema", "deploy:prod"];
      let alarm: number | null = null;
      const apply = (plan: AlarmPlan) => {
        if (plan.action === "set") alarm = plan.at;
        else if (plan.action === "delete") alarm = null;
      };
      const mutate = () => {
        const who = agents[rand(3)];
        const held = store.leasesForAgent(who);
        switch (rand(3)) {
          case 0:
            engine.claim({ agentId: who, key: keys[rand(3)], ttlMs: (1 + rand(10)) * MIN, nonce: nonce() });
            break;
          case 1:
            engine.heartbeat(who);
            break;
          case 2:
            if (held[0]) engine.release(who, held[0].id);
            break;
        }
      };

      for (let step = 0; step < 300; step++) {
        clock += (rand(3) * MIN) / 2;
        if (alarm !== null && clock >= alarm) {
          // The alarm fires. A request may commit between its sweep and its plan.
          for (const l of engine.expireStale().expired) expect(leaseDueAt(l)).toBeLessThanOrEqual(clock);
          if (rand(2)) mutate();
          apply(engine.planAlarm(undefined));
        } else {
          mutate();
          engine.expireStale();
          apply(engine.planAlarm(alarm));
        }
        const dues = store.allLeases().map(leaseDueAt);
        if (dues.length) {
          expect(alarm).not.toBeNull();
          expect(alarm!).toBeLessThanOrEqual(Math.max(clock, Math.min(...dues)));
        }
      }

      const ends = new Map<string, number>();
      for (const e of engine.ledger(0, 100_000)) {
        if ((e.event === "expire" || e.event === "release") && e.leaseId) ends.set(e.leaseId, (ends.get(e.leaseId) ?? 0) + 1);
      }
      expect([...ends.values()].filter((n) => n !== 1)).toEqual([]);
      expect(events("expire").length).toBeGreaterThan(5);
    });
  });
}
