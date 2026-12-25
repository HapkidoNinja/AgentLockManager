import { describe, expect, it as vitestIt } from "vitest";
import { CoordinationEngine } from "../src/core/engine";
import { GRANT_LIMITS, type GrantDecision, type GrantPayload } from "../src/core/grants";
import { InputError } from "../src/core/limits";
import type { Store } from "../src/core/store";
import { ESCALATION_KEY, type Lease } from "../src/core/types";

/**
 * Who gets a signed grant, and for how long (docs/design.md "Signed grants"), shared by every Store implementation:
 * tests/grants.test.ts runs it over MemoryStore, tests/runtime/sql-store.test.ts over SqlStore. What a real database does
 * with the grants is tested in tests/postgres/issued.test.ts and service.test.ts.
 */
export function grantsSuite(makeStore: () => Store | Promise<Store>, run: (fn: () => Promise<void>) => Promise<void> = (fn) => fn()): void {
  const MIN = 60_000;
  const LIFE = GRANT_LIMITS.maxLifeMs;
  let clock = 0;
  let n = 0;
  let store: Store;
  let engine: CoordinationEngine;
  let a: string;
  let b: string;
  let secret: string;

  const setup = async () => {
    clock = 2_000_000;
    n = 0;
    store = await makeStore();
    engine = new CoordinationEngine(store, () => clock, () => `id${++n}`, { heartbeatIntervalMs: MIN, staleFactor: 3, defaultTtlMs: 15 * MIN });
    engine.defineResource({ key: "backfill", rank: 10 });
    engine.defineResource({ key: "other", rank: 20 });
    [a, b] = [engine.registerAgent("a").id, engine.registerAgent("b").id];
    secret = engine.defineGrantTarget({ resource: "db1", keys: ["backfill"] }, "ws").secret!;
  };
  const it = (name: string, fn: () => void | Promise<void>) => vitestIt(name, () => run(async () => { await setup(); await fn(); }));

  const claim = (agentId: string, key = "backfill", over: { mode?: "shared" | "exclusive"; ttlMs?: number } = {}): Lease => {
    const r = engine.claim({ agentId, key, nonce: `n${++n}`, ...over });
    if (r.status !== "granted") throw new Error(r.status);
    return r.lease;
  };
  const ask = (agentId: string, leaseId: string, over: Record<string, unknown> = {}): GrantDecision => engine.decideGrant({ agentId, leaseId, resource: "db1", epoch: "e1", ...over });
  const signed = (agentId: string, leaseId: string): GrantPayload => {
    const d = ask(agentId, leaseId);
    if (d.status !== "sign") throw new Error(d.reason);
    return d.payload;
  };
  const denied = (reason: string) => ({ status: "denied", reason });
  const ledger = () => engine.ledger(0, 100_000);
  const field = (fn: () => unknown): string | undefined => {
    try {
      fn();
    } catch (e) {
      if (e instanceof InputError) return e.field;
      throw e;
    }
  };

  describe("a grant", () => {
    it("states the lease as the engine has it, and the epoch as it was given", () => {
      const lease = claim(a);
      expect(signed(a, lease.id)).toEqual({ workspace: "ws", resource: "db1", key: "backfill", agent: a, generation: lease.fencingToken, issued: clock, expires: clock + LIFE, epoch: "e1" });
    });

    it("never outlives the lease, and is not a heartbeat", () => {
      const lease = claim(a, "backfill", { ttlMs: 8 * MIN });
      clock += 4 * MIN;
      expect(signed(a, lease.id).expires).toBe(lease.grantedAt + 8 * MIN);
      clock += 4 * MIN - 1;
      expect(signed(a, lease.id).expires).toBe(clock + 1);
      clock += 1;
      expect(ask(a, lease.id)).toEqual(denied("not_owner"));
    });

    it("is renewed after a heartbeat with the same generation and a later expiry", () => {
      const lease = claim(a, "backfill", { ttlMs: 2 * MIN });
      const first = signed(a, lease.id);
      clock += MIN;
      engine.heartbeat(a);
      expect(signed(a, lease.id)).toMatchObject({ generation: first.generation, issued: clock, expires: first.expires + MIN });
    });

    it("has the new generation after a re-claim", () => {
      const lease = claim(a);
      const again = claim(a);
      expect(again.id).toBe(lease.id);
      expect(signed(a, lease.id).generation).toBe(again.fencingToken);
    });

    it("lasts at most what the target allows, which can only be lowered", () => {
      engine.defineGrantTarget({ resource: "db1", keys: ["backfill"], maxLifeMs: 30_000 }, "ws");
      expect(signed(a, claim(a).id).expires).toBe(clock + 30_000);
      for (const maxLifeMs of [LIFE + 1, 9_999, 0, -1, 10_000.5, "30000", Infinity]) {
        expect(field(() => engine.defineGrantTarget({ resource: "db1", keys: ["backfill"], maxLifeMs }, "ws")), String(maxLifeMs)).toBe("maxLifeMs");
      }
    });
  });

  describe("no grant", () => {
    it("for a lease that is released, taken over or revoked", () => {
      const first = claim(a);
      engine.release(a, first.id);
      expect(ask(a, first.id)).toEqual(denied("not_owner"));

      const second = claim(a);
      clock += 3 * MIN + 1;
      expect(signed(a, second.id).generation).toBe(second.fencingToken); // stale, but still the owner
      const taken = engine.takeover({ agentId: b, leaseId: second.id, nonce: "t1", probeConfirmedFree: true });
      if (taken.status !== "granted") throw new Error(taken.status);
      expect(ask(a, second.id)).toEqual(denied("not_owner"));
      expect(ask(a, taken.lease.id)).toEqual(denied("not_owner"));
      expect(signed(b, taken.lease.id).generation).toBe(taken.lease.fencingToken);

      engine.revokeAgent(b);
      expect(ask(b, taken.lease.id)).toEqual(denied("not_owner"));
    });

    it("for another agent's lease, or one that never was", () => {
      const lease = claim(a);
      expect(ask(b, lease.id)).toEqual(denied("not_owner"));
      expect(ask(a, "nothing")).toEqual(denied("not_owner"));
    });

    it("for a shared lease, another key, or a resource that is not defined", () => {
      const shared = claim(a, "backfill", { mode: "shared" });
      expect(ask(a, shared.id)).toEqual(denied("shared_lease"));
      const other = claim(b, "other");
      expect(ask(b, other.id)).toEqual(denied("key_not_covered"));
      expect(ask(b, other.id, { resource: "db2" })).toEqual(denied("unknown_target"));
      engine.removeGrantTarget("db1");
      expect(ask(b, other.id)).toEqual(denied("unknown_target"));
    });

    it("for an escalation, which covers every key but no resource knows of it", () => {
      const r = engine.escalate({ agentId: a, reason: "wipe", nonce: "x1" });
      if (r.status !== "granted") throw new Error(r.status);
      expect(ask(a, r.lease.id)).toEqual(denied("key_not_covered"));
    });

    it("for an epoch that is not a plain word", () => {
      const lease = claim(a);
      for (const epoch of [undefined, null, 7, "", "a b", 'a"', "x".repeat(129), "é"]) expect(field(() => ask(a, lease.id, { epoch })), String(epoch)).toBe("epoch");
    });
  });

  describe("targets and their keys", () => {
    it("shows a secret once, and never in a list or the ledger", () => {
      expect(secret).toMatch(/^almgrant_[A-Za-z0-9_-]{43}$/);
      const again = engine.defineGrantTarget({ resource: "db1", keys: ["backfill", "other", "other"] }, "elsewhere");
      expect(again).toEqual({ target: { resource: "db1", workspace: "ws", keys: ["backfill", "other"], maxLifeMs: LIFE, definedAt: clock, kid: expect.stringMatching(/^k[0-9a-f]{16}$/) } });
      const next = engine.issueGrantKey("db1");
      signed(a, claim(a).id);
      const text = JSON.stringify([engine.listGrantTargets(), engine.state(), ledger()]);
      expect(text).toContain(next.kid);
      for (const s of [secret, next.secret, "almgrant_"]) expect(text).not.toContain(s);
    });

    it("signs with a new key only once it is activated, then forgets the old one", () => {
      const lease = claim(a);
      const signer = () => {
        const d = ask(a, lease.id);
        return d.status === "sign" ? [d.key.kid, d.key.secret] : d.reason;
      };
      const old = signer();
      const dropped = engine.issueGrantKey("db1");
      const next = engine.issueGrantKey("db1");
      expect(signer()).toEqual(old);
      expect(engine.listGrantTargets()[0]).toMatchObject({ kid: old[0], nextKid: next.kid });
      for (const kid of [dropped.kid, "k1", undefined]) expect(field(() => engine.activateGrantKey("db1", kid))).toBe("kid");
      expect(engine.activateGrantKey("db1", next.kid).oldGrantsEndBy).toBe(clock + LIFE);
      expect(signer()).toEqual([next.kid, next.secret]);
      expect(engine.activateGrantKey("db1", next.kid)).toEqual({ target: engine.listGrantTargets()[0] }); // a retry
      expect(field(() => engine.activateGrantKey("db1", old[0]))).toBe("kid");
      expect(JSON.stringify(store.listGrantTargets())).not.toContain(secret);
    });

    it("gives a target that is removed and defined again a new key", () => {
      expect(engine.removeGrantTarget("db1")).toBe(true);
      expect(engine.removeGrantTarget("db1")).toBe(false);
      expect(field(() => engine.issueGrantKey("db1"))).toBe("resource");
      const again = engine.defineGrantTarget({ resource: "db1", keys: ["backfill"] }, "ws").secret;
      expect(again).toMatch(/^almgrant_/);
      expect(again).not.toBe(secret);
    });

    it("covers exact keys only, within limits", () => {
      const define = (keys: unknown, resource: unknown = "db2") => field(() => engine.defineGrantTarget({ resource, keys }, "ws"));
      for (const keys of [undefined, [], "backfill", ["path:src/"], [ESCALATION_KEY], ["é".repeat(129)], Array.from({ length: 101 }, (_, i) => `k${i}`)]) expect(define(keys), JSON.stringify(keys)).toBe("keys");
      for (const resource of [null, "", "a b", ".x", "x".repeat(65)]) expect(define(["backfill"], resource), String(resource)).toBe("resource");
      for (let i = 1; i < GRANT_LIMITS.maxTargets; i++) expect(define(["backfill"], `more${i}`)).toBeUndefined();
      expect(define(["backfill"], "one-too-many")).toBe("resource");
      expect(define(["other"], "db1")).toBeUndefined(); // a change, not another one
    });

    it("writes one ledger row per decision, with the agent, the lease and the generation", () => {
      const from = ledger().length;
      const lease = claim(a);
      signed(a, lease.id);
      ask(b, lease.id);
      const row = { leaseId: lease.id };
      expect(ledger().slice(from + 1)).toEqual([
        expect.objectContaining({ event: "grant_issued", agentId: a, key: "backfill", fencingToken: lease.fencingToken, ...row }),
        expect.objectContaining({ event: "grant_denied", agentId: b, detail: "not_owner: resource=db1", ...row }),
      ]);
    });

    it("rolls back with its transaction", () => {
      expect(() => store.transaction(() => { engine.removeGrantTarget("db1"); throw new Error("boom"); })).toThrow("boom");
      expect(engine.listGrantTargets()).toHaveLength(1);
    });
  });
}
