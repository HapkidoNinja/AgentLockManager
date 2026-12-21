import { describe, expect, it } from "vitest";
import { CoordinationEngine } from "../src/core/engine";
import { verifyInvariants, verifyStore } from "../src/core/invariants";
import { MemoryStore } from "../src/core/store";
import type { Lease, LedgerEvent } from "../src/core/types";

// verify (docs/issues/075): a read-only second opinion on the engine's rules, tested on a real engine's state
// and on states seeded to break each rule.

const NOW = 1_000_000;
const lease = (over: Partial<Lease>): Lease => ({
  id: "l1",
  key: "db:schema",
  agentId: "a",
  mode: "exclusive",
  rank: 1,
  fencingToken: 1,
  grantedAt: NOW - 10,
  heartbeatAt: NOW - 10,
  ttlMs: 60_000,
  ...over,
});
const row = (seq: number, event: LedgerEvent["event"], extra: Partial<LedgerEvent> = {}): LedgerEvent => ({ seq, ts: NOW - 100 + seq, event, ...extra });
const names = (r: ReturnType<typeof verifyInvariants>) => r.violations.map((v) => v.invariant);

describe("a real workspace", () => {
  it("verifies clean after claims, an upgrade, a release and a takeover-free run", () => {
    let t = 1_000;
    const store = new MemoryStore();
    const engine = new CoordinationEngine(store, () => t);
    engine.defineResource({ key: "db:schema", rank: 1 } as any);
    const a = engine.registerAgent("a");
    const b = engine.registerAgent("b");
    const c = engine.registerAgent("c");
    const first = engine.claim({ agentId: a.id, key: "db:schema", mode: "shared", nonce: "n1" } as any);
    expect(first.status).toBe("granted");
    expect(engine.claim({ agentId: a.id, key: "db:schema", mode: "exclusive", nonce: "n2" } as any).status).toBe("granted"); // upgrade repeats the token
    expect(engine.claim({ agentId: b.id, key: "path:src/", nonce: "n3" } as any).status).toBe("granted");
    expect(engine.claim({ agentId: c.id, key: "path:src/x.ts", nonce: "n4" } as any).status).toBe("conflict");
    t += 5_000;
    const report = verifyStore(store, t);
    expect(report).toMatchObject({ ok: true, violationCount: 0, violations: [] });
    expect(report.liveLeases).toBe(2);
  });

  it("does not write: the ledger and the leases are the same after a verify", () => {
    const store = new MemoryStore();
    const engine = new CoordinationEngine(store, () => 1_000);
    engine.defineResource({ key: "k", rank: 1 } as any);
    const a = engine.registerAgent("a");
    engine.claim({ agentId: a.id, key: "k", nonce: "n" } as any);
    const before = JSON.stringify([store.readLedger(0), store.allLeases()]);
    verifyStore(store, 2_000);
    expect(JSON.stringify([store.readLedger(0), store.allLeases()])).toBe(before);
  });
});

describe("a seeded corrupt state", () => {
  it("fails on two agents holding the same key exclusively", () => {
    const r = verifyInvariants({ now: NOW, ledger: [], leases: [lease({ id: "l1", fencingToken: 1 }), lease({ id: "l2", agentId: "b", fencingToken: 2 })] });
    expect(r.ok).toBe(false);
    expect(names(r)).toEqual(["exclusive_overlap"]);
  });

  it("fails on overlapping path leases of different agents, but not shared pairs, one agent's own, or a lapsed one", () => {
    const p = (id: string, key: string, agentId: string, mode: Lease["mode"], fencingToken: number, extra: Partial<Lease> = {}) => lease({ id, key, agentId, mode, fencingToken, ...extra });
    expect(names(verifyInvariants({ now: NOW, ledger: [], leases: [p("1", "path:src/", "a", "exclusive", 1), p("2", "path:src/x.ts", "b", "shared", 2)] }))).toEqual(["exclusive_overlap"]);
    expect(verifyInvariants({ now: NOW, ledger: [], leases: [p("1", "path:src/", "a", "shared", 1), p("2", "path:src/x.ts", "b", "shared", 2)] }).ok).toBe(true);
    expect(verifyInvariants({ now: NOW, ledger: [], leases: [p("1", "path:src/", "a", "exclusive", 1), p("2", "path:src/x.ts", "a", "exclusive", 2)] }).ok).toBe(true);
    expect(verifyInvariants({ now: NOW, ledger: [], leases: [p("1", "path:src/", "a", "exclusive", 1), p("2", "path:src/x.ts", "b", "exclusive", 2, { heartbeatAt: NOW - 120_000 })] }).ok).toBe(true);
  });

  it("fails on a fencing token that does not rise, and on two live leases sharing one", () => {
    const ledger = [row(1, "claim_granted", { fencingToken: 5 }), row(2, "claim_granted", { fencingToken: 5 }), row(3, "takeover", { fencingToken: 4 })];
    expect(names(verifyInvariants({ now: NOW, ledger, leases: [] }))).toEqual(["fencing_rising", "fencing_rising"]);
    const shared = verifyInvariants({ now: NOW, ledger: [], leases: [lease({ id: "l1", key: "a:1", fencingToken: 7 }), lease({ id: "l2", key: "a:2", agentId: "b", fencingToken: 7 })] });
    expect(names(shared)).toEqual(["fencing_unique"]);
  });

  it("does not count an upgrade row, which repeats its grant's token, nor a pending escalation's token 0", () => {
    const ledger = [row(1, "claim_granted", { fencingToken: 3 }), row(2, "upgrade", { fencingToken: 3 }), row(3, "escalation_requested", { fencingToken: 0 })];
    expect(verifyInvariants({ now: NOW, ledger, leases: [lease({ key: "alm:escalation", fencingToken: 0 }), lease({ id: "l2", key: "alm:escalation", fencingToken: 0 })] }).ok).toBe(true);
  });

  it("fails on a ledger gap that no ledger_pruned row explains, and accepts one that does", () => {
    const gap = [row(1, "claim_granted", { fencingToken: 1 }), row(5, "release")];
    const r = verifyInvariants({ now: NOW, ledger: gap, leases: [] });
    expect(names(r)).toEqual(["ledger_gap"]);
    expect(r.violations[0].message).toContain("2 to 4");
    const explained = [row(1, "claim_granted", { fencingToken: 1 }), row(5, "release"), row(6, "ledger_pruned", { detail: "deleted 3 ledger row(s), seq 2 to 4; 0 nonce result(s)" })];
    expect(verifyInvariants({ now: NOW, ledger: explained, leases: [] }).ok).toBe(true);
    // A partly explained gap reports only what is left.
    const partial = [row(1, "release"), row(6, "release"), row(7, "ledger_pruned", { detail: "deleted 2 ledger row(s), seq 2 to 3; 0 nonce result(s)" })];
    expect(verifyInvariants({ now: NOW, ledger: partial, leases: [] }).violations[0].message).toContain("4 to 5");
  });

  it("accepts rows retention removed from the start, and caps the list of violations but not the count", () => {
    expect(verifyInvariants({ now: NOW, ledger: [row(40, "release"), row(41, "release")], leases: [] }).ok).toBe(true);
    const leases = Array.from({ length: 12 }, (_, i) => lease({ id: `l${i}`, agentId: `a${i}`, fencingToken: i + 1 }));
    const r = verifyInvariants({ now: NOW, ledger: [], leases });
    expect(r.violationCount).toBe(66);
    expect(r.violations).toHaveLength(50);
  });

  it("verifyStore finds a corrupt store: a lease row added behind the engine's back", () => {
    const store = new MemoryStore();
    store.putLease(lease({ id: "l1", agentId: "a", fencingToken: 1, heartbeatAt: NOW, ttlMs: 60_000 }));
    store.putLease(lease({ id: "l2", agentId: "b", fencingToken: 2, heartbeatAt: NOW, ttlMs: 60_000 }));
    const r = verifyStore(store, NOW + 1);
    expect(r.ok).toBe(false);
    expect(names(r)).toEqual(["exclusive_overlap"]);
  });
});
