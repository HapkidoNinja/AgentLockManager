import { describe, expect, it as vitestIt } from "vitest";
import { CoordinationEngine, compareOrder } from "../src/core/engine";
import type { Store } from "../src/core/store";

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
      expect(r).toEqual({ status: "denied", reason: "probe_not_confirmed" });
    });

    it("is granted with both conditions and fences out the old holder", () => {
      const { a, b, lease } = setup();
      clock += 4 * MIN;
      const r = engine.takeover({ agentId: b, leaseId: lease.id, nonce: nonce(), probeConfirmedFree: true });
      expect(r.status).toBe("granted");
      if (r.status !== "granted") return;
      expect(r.previousHolder).toBe(a);
      expect(r.lease.fencingToken).toBeGreaterThan(lease.fencingToken);
      expect(engine.validateFence("migrations", lease.fencingToken)).toBe(false);
      expect(engine.validateFence("migrations", r.lease.fencingToken)).toBe(true);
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

}
