import { describe, expect, it as vitestIt } from "vitest";
import { CoordinationEngine } from "../src/core/engine";
import { verifyStore } from "../src/core/invariants";
import type { Store } from "../src/core/store";
import type { Lease, LeaseMode, LedgerEvent } from "../src/core/types";

/**
 * What a ledger row says about its lease: the access mode, and the lease a takeover ended
 * (docs/issues/128). Run over every Store implementation, like tests/engine.suite.ts.
 */
export function ledgerModeSuite(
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
  };

  const it = (name: string, fn: () => void | Promise<void>) =>
    vitestIt(name, () => run(async () => { await setup(); await fn(); }));

  const agent = (name: string) => engine.registerAgent(name).id;

  function claim(agentId: string, key: string, mode?: LeaseMode, ttlMs?: number): Lease {
    const r = engine.claim({ agentId, key, mode, ttlMs, nonce: nonce() });
    if (r.status !== "granted") throw new Error(`expected a grant, got ${JSON.stringify(r)}`);
    return r.lease;
  }

  const ledger = () => engine.ledger(0, 1000);
  const rows = (event: LedgerEvent["event"]) => ledger().filter((e) => e.event === event);
  const last = (event: LedgerEvent["event"]) => rows(event).at(-1);

  describe("grants", () => {
    it("records a shared grant, an exclusive grant, and exclusive when the request names no mode", () => {
      const a = agent("a");
      claim(a, "migrations", "shared");
      expect(last("claim_granted")).toMatchObject({ key: "migrations", mode: "shared" });
      claim(a, "db:schema", "exclusive");
      expect(last("claim_granted")).toMatchObject({ key: "db:schema", mode: "exclusive" });
      claim(agent("b"), "path:src/b.ts");
      expect(last("claim_granted")).toMatchObject({ key: "path:src/b.ts", mode: "exclusive" });
    });

    it("records the mode on every row of a batch claim", () => {
      const r = engine.claimBatch({ agentId: agent("a"), keys: ["db:schema", "migrations"], mode: "shared", nonce: nonce() });
      expect(r.status).toBe("granted");
      expect(rows("claim_granted").map((e) => [e.key, e.mode])).toEqual([["migrations", "shared"], ["db:schema", "shared"]]);
    });

    it("records the new mode of an upgrade, and of a downgrade by re-claim", () => {
      const a = agent("a");
      const shared = claim(a, "migrations", "shared");
      claim(a, "migrations", "exclusive");
      expect(last("claim_granted")).toMatchObject({ leaseId: shared.id, mode: "exclusive" });
      expect(last("upgrade")).toMatchObject({ leaseId: shared.id, mode: "exclusive", detail: "shared -> exclusive" });

      const lowered = claim(a, "migrations", "shared");
      expect(lowered.id).toBe(shared.id);
      expect(last("claim_granted")).toMatchObject({ leaseId: shared.id, fencingToken: lowered.fencingToken, mode: "shared" });
      expect(rows("claim_granted").map((e) => e.mode)).toEqual(["shared", "exclusive", "shared"]);
      expect(rows("upgrade")).toHaveLength(1);
    });
  });

  describe("how a lease ends", () => {
    it("records the lease's mode on a release and on an expiry", () => {
      const a = agent("a");
      const held = claim(a, "migrations", "shared");
      engine.release(a, held.id);
      expect(last("release")).toMatchObject({ leaseId: held.id, mode: "shared" });

      const lapsing = claim(a, "db:schema", "shared", MIN);
      clock += MIN;
      engine.expireStale();
      expect(last("expire")).toMatchObject({ leaseId: lapsing.id, mode: "shared" });
    });

    it("names both leases and their tokens on a takeover, with the mode taken over", () => {
      const [a, b] = [agent("a"), agent("b")];
      const old = claim(a, "migrations", "shared");
      clock += 4 * MIN;
      const r = engine.takeover({ agentId: b, leaseId: old.id, nonce: nonce(), probeConfirmedFree: true });
      if (r.status !== "granted") throw new Error(`expected a takeover, got ${JSON.stringify(r)}`);
      expect(r.lease.id).not.toBe(old.id);
      expect(last("takeover")).toMatchObject({
        agentId: b,
        leaseId: r.lease.id,
        fencingToken: r.lease.fencingToken,
        mode: "shared",
        previous: { leaseId: old.id, fencingToken: old.fencingToken },
      });
    });

    it("records the mode of each lease a revocation releases", () => {
      const a = agent("a");
      claim(a, "migrations", "shared");
      claim(a, "db:schema", "exclusive");
      engine.revokeAgent(a);
      expect(rows("release").map((e) => [e.key, e.mode, e.detail]).sort()).toEqual([
        ["db:schema", "exclusive", "revoked"],
        ["migrations", "shared", "revoked"],
      ]);
    });

    it("tells a release, a revocation, a restore, an expiry and a takeover apart from the ledger alone", () => {
      const [a, b, c] = [agent("a"), agent("b"), agent("c")];
      const released = claim(a, "path:released", "exclusive");
      engine.release(a, released.id);
      const revoked = claim(b, "path:revoked", "shared");
      engine.revokeAgent(b);
      const expired = claim(a, "path:expired", "shared", MIN);
      clock += MIN;
      engine.expireStale();
      const taken = claim(a, "path:taken", "exclusive");
      clock += 4 * MIN;
      engine.takeover({ agentId: c, leaseId: taken.id, nonce: nonce(), probeConfirmedFree: true });
      const restored = claim(a, "path:zz-restored", "shared");
      engine.applyRestore(
        { fence: 0, ledgerSeq: 0, revokedTokens: [], revokedAgents: [], unreadable: 0 },
        { id: "r1", target: { at: clock }, reason: "drill" },
        { role: "operator" },
      );

      /** Reads nothing but the rows. */
      const ending = (leaseId: string): string | undefined => {
        for (const e of ledger()) {
          if (e.event === "takeover" && e.previous?.leaseId === leaseId) return "taken over";
          if (e.leaseId !== leaseId) continue;
          if (e.event === "expire") return "expired";
          if (e.event === "release") return e.detail === undefined ? "released" : e.detail;
        }
        return undefined;
      };
      expect([released, revoked, expired, taken, restored].map((l) => ending(l.id))).toEqual([
        "released",
        "revoked",
        "expired",
        "taken over",
        "workspace restored",
      ]);
      expect(ledger().find((e) => e.event === "release" && e.leaseId === restored.id)).toMatchObject({ mode: "shared" });
    });

    it("keeps what earlier rows say when a resource's allowed modes change", () => {
      const a = agent("a");
      const held = claim(a, "migrations", "shared");
      engine.defineResource({ key: "migrations", rank: 10, modes: ["exclusive"] });
      expect(last("claim_granted")).toMatchObject({ mode: "shared" });
      engine.release(a, held.id);
      // The mode comes from the lease, which is still shared, not from what the resource allows now.
      expect(last("release")).toMatchObject({ mode: "shared" });
    });
  });

  describe("refused claims", () => {
    it("records the mode asked for, single and batch", () => {
      const [a, b] = [agent("a"), agent("b")];
      claim(a, "migrations", "exclusive");
      expect(engine.claim({ agentId: b, key: "migrations", mode: "shared", nonce: nonce() }).status).toBe("conflict");
      expect(last("claim_denied")).toMatchObject({ agentId: b, mode: "shared", detail: "conflict" });
      expect(engine.claim({ agentId: b, key: "migrations", nonce: nonce() }).status).toBe("conflict");
      expect(last("claim_denied")).toMatchObject({ mode: "exclusive" });

      const batch = engine.claimBatch({ agentId: b, keys: ["db:schema", "migrations"], mode: "shared", nonce: nonce() });
      expect(batch.status).toBe("conflict");
      expect(last("claim_denied")).toMatchObject({ key: "migrations", mode: "shared", detail: "conflict; batch of 2: nothing granted" });
    });

    it("records it for every reason a claim is refused", () => {
      const [a, b] = [agent("a"), agent("b")];
      engine.defineResource({ key: "deploy:prod", rank: 30, modes: ["exclusive"] });
      const refuse = (agentId: string, key: string, mode: LeaseMode) => {
        expect(engine.claim({ agentId, key, mode, nonce: nonce() }).status).not.toBe("granted");
        return last("claim_denied");
      };

      expect(refuse(a, "deploy:prod", "shared")).toMatchObject({ mode: "shared", detail: "mode_not_allowed:shared" });
      expect(refuse(a, "nothing", "shared")).toMatchObject({ mode: "shared", detail: "unknown_resource" });
      expect(refuse(a, "path:../x", "shared")).toMatchObject({ mode: "shared" });

      const mine = claim(a, "db:schema", "shared");
      claim(b, "db:schema", "shared");
      // The row names the shared lease that is kept; its mode is still the one asked for.
      expect(refuse(a, "db:schema", "exclusive")).toMatchObject({ leaseId: mine.id, mode: "exclusive", detail: "upgrade_conflict" });
      expect(refuse(a, "migrations", "shared")).toMatchObject({ mode: "shared", detail: "rank_violation: holds db:schema@20" });

      engine.escalate({ agentId: agent("c"), reason: "force push", nonce: nonce() });
      expect(refuse(agent("d"), "migrations", "shared")?.detail).toMatch(/^escalated: /);
      expect(last("claim_denied")).toMatchObject({ mode: "shared" });
    });
  });

  describe("rows written before the fields", () => {
    it("still read, without a mode, count in the metrics and pass verify", () => {
      const row = { agentId: "old-agent", key: "migrations", leaseId: "old-lease", fencingToken: store.nextFencingToken() };
      store.transaction(() => {
        store.appendLedger({ ...row, ts: clock, event: "claim_granted" });
        store.appendLedger({ ...row, ts: clock + 1000, event: "release" });
      });
      clock += 2000;

      const old = ledger().filter((e) => e.leaseId === "old-lease");
      expect(old.map((e) => e.event)).toEqual(["claim_granted", "release"]);
      for (const e of old) {
        expect(e.mode).toBeUndefined();
        expect(e.previous).toBeUndefined();
      }
      expect(engine.metrics(1).totals).toMatchObject({ claimsGranted: 1, holds: 1, medianHoldMs: 1000 });
      expect(verifyStore(store, clock)).toMatchObject({ ok: true, violations: [] });
    });
  });
}
