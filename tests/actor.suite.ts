import { describe, expect, it as vitestIt } from "vitest";
import { CoordinationEngine, type Principal } from "../src/core/engine";
import type { Store } from "../src/core/store";
import type { Actor, LedgerEvent } from "../src/core/types";

/**
 * Ledger actor cases (docs/issues/056), shared by every Store implementation. tests/actor.test.ts
 * runs them over MemoryStore; tests/runtime/sql-store.test.ts runs them over SqlStore in the
 * Workers runtime. See engineSuite for makeStore and run.
 */
export function actorSuite(
  makeStore: () => Store | Promise<Store>,
  run: (fn: () => Promise<void>) => Promise<void> = (fn) => fn(),
): void {
  const HOUR = 3_600_000;
  const DAY = 24 * HOUR;
  const hex = (c: string) => c.repeat(64);
  const SECRET = "alm_secret-value-that-must-never-be-recorded";
  const PROBE_URL = "https://probe.example.com/free";

  let clock = 0;
  let ids = 0;
  let engine: CoordinationEngine;
  const OPERATOR: Principal = { role: "operator" };

  const setup = async () => {
    clock = 100 * DAY;
    ids = 0;
    engine = new CoordinationEngine(await makeStore(), () => clock, () => `id${++ids}`);
    engine.defineResource({ key: "migrations", rank: 10 });
  };
  const it = (name: string, fn: () => void | Promise<void>) =>
    vitestIt(name, () => run(async () => { await setup(); await fn(); }));

  const all = (): LedgerEvent[] => engine.ledger(0, 100_000);
  const events = (name: string) => all().filter((e) => e.event === name);
  const last = (name: string) => events(name).at(-1)!;

  /** Issues an admin token as the operator and authenticates it, as a request would. */
  const adminToken = (hash: string, label?: string) => {
    const info = engine.issueToken({ role: "admin", tokenHash: hash, label }, OPERATOR);
    return { info, principal: engine.authenticate({ kind: "token", hash }) as Extract<Principal, { role: "admin" }> };
  };

  /** Every administrative action, run as `by`. Returns the ledger rows each one wrote, by name. */
  function everyAdminAction(by: Principal) {
    engine.defineResource({ key: "db:schema", rank: 20 }, by);
    const { agent, token } = engine.enrollAgent("worker", undefined, hex("1"), "worker-token", by);
    engine.registerAgent("second", undefined, by);
    const extra = engine.issueToken({ role: "agent", tokenHash: hex("2"), agentId: agent.id }, by);
    engine.revokeToken(extra.id, by);
    engine.updateSettings({ pathCase: "insensitive", mergeGate: "required", retention: { ledgerMaxRows: 5000 } }, by);
    engine.defineProbe({ prefix: "db:", url: PROBE_URL }, by);
    engine.rotateProbeSecret(by);
    engine.removeProbe("db:", by);
    engine.revokeAgent(agent.id, by);
    return { agent, token, extra };
  }

  const ADMIN_ROWS = [
    "resource_defined", "agent_registered", "token_issued", "token_revoked", "agent_revoked",
    "settings_changed", "probe_defined", "probe_secret_issued", "probe_removed",
  ] as const;

  describe("who acted", () => {
    it("names the operator on every administrative action", () => {
      const before = all().length;
      everyAdminAction(OPERATOR);
      const rows = all().slice(before);
      expect(new Set(rows.map((r) => r.event))).toEqual(new Set([...ADMIN_ROWS, "release"].filter((e) => rows.some((r) => r.event === e))));
      for (const name of ADMIN_ROWS) expect(events(name).slice(name === "resource_defined" ? 1 : 0).every((r) => r.actor?.role === "operator"), name).toBe(true);
      expect(last("token_issued").actor).toEqual({ role: "operator" });
    });

    it("names the admin token, with its id and label, on every administrative action", () => {
      const { info, principal } = adminToken(hex("a"), "ci-bot");
      const mine: Actor = { role: "admin", tokenId: info.id, label: "ci-bot" };
      const before = all().length;
      everyAdminAction(principal);
      const rows = all().slice(before);
      expect(rows.length).toBeGreaterThan(ADMIN_ROWS.length);
      for (const r of rows) expect(r.actor, `${r.event} ${r.detail}`).toEqual(mine);
      for (const name of ADMIN_ROWS) expect(rows.some((r) => r.event === name), name).toBe(true);
    });

    it("leaves a token's label out of the actor when it has none", () => {
      const { info, principal } = adminToken(hex("b"));
      engine.defineResource({ key: "db:schema", rank: 20 }, principal);
      expect(last("resource_defined").actor).toEqual({ role: "admin", tokenId: info.id });
      expect("label" in last("resource_defined").actor!).toBe(false);
    });

    it("names the operator as the issuer of an admin token, and the admin as the issuer of agent tokens", () => {
      const { info, principal } = adminToken(hex("c"), "first");
      expect(last("token_issued").actor).toEqual({ role: "operator" });
      const { token } = engine.enrollAgent("w", undefined, hex("d"), undefined, principal);
      const issued = events("token_issued").at(-1)!;
      expect(issued.actor).toEqual({ role: "admin", tokenId: info.id, label: "first" });
      expect(issued.detail).toContain(token.id);
      expect(events("agent_registered").at(-1)!.actor).toEqual(issued.actor);
    });

    it("records the agent token on a gate result, which only an agent records", () => {
      const { agent, token } = engine.enrollAgent("w", undefined, hex("e"), "runner", OPERATOR);
      const principal = engine.authenticate({ kind: "token", hash: hex("e") });
      engine.recordGate(agent.id, { sha: "c".repeat(40), status: "passed" }, principal);
      expect(last("gate_result").actor).toEqual({ role: "agent", tokenId: token.id, agentId: agent.id, label: "runner" });
      expect(last("gate_result").agentId).toBe(agent.id);
    });

    it("says open for open mode, and nothing when the engine is used without a principal", () => {
      engine.defineResource({ key: "db:a", rank: 30 }, { role: "open" });
      expect(last("resource_defined").actor).toEqual({ role: "open" });
      engine.defineResource({ key: "db:b", rank: 31 });
      expect("actor" in last("resource_defined")).toBe(false);
    });

    it("puts the actor on the releases that a revocation causes", () => {
      const { principal } = adminToken(hex("f"));
      const { agent } = engine.enrollAgent("w", undefined, hex("1"), undefined, principal);
      const claim = engine.claim({ agentId: agent.id, key: "migrations", nonce: "n1" });
      expect(claim.status).toBe("granted");
      engine.revokeAgent(agent.id, OPERATOR);
      expect(last("release")).toMatchObject({ detail: "revoked", actor: { role: "operator" } });
      expect(last("agent_revoked").actor).toEqual({ role: "operator" });
    });

    it("writes nothing, and so no actor, for a request that changes nothing or fails", () => {
      const { principal } = adminToken(hex("2"));
      const before = all().length;
      engine.updateSettings({ mergeGate: "off" }, principal); // already off
      expect(engine.revokeToken("no-such-token", principal)).toBeUndefined();
      expect(() => engine.issueToken({ role: "agent", tokenHash: hex("3"), agentId: "ghost" }, principal)).toThrow();
      expect(all()).toHaveLength(before);
    });

    it("does not take the actor from agent-written text in the request", () => {
      const { info, principal } = adminToken(hex("4"));
      const forged = { role: "operator", tokenId: "forged" };
      engine.defineResource({ key: "db:x", rank: 40, description: JSON.stringify({ actor: forged }), actor: forged } as never, principal);
      expect(last("resource_defined").actor).toEqual({ role: "admin", tokenId: info.id });
      engine.enrollAgent("n", { actor: "operator" }, hex("5"), "actor", principal);
      expect(events("agent_registered").at(-1)!.actor).toEqual({ role: "admin", tokenId: info.id });
    });
  });

  describe("what the actor never holds", () => {
    it("has no secret, hash or probe URL anywhere in the ledger", () => {
      const hashes = [hex("a"), hex("1"), hex("2")];
      const { principal } = adminToken(hashes[0], "ci-bot");
      everyAdminAction(principal);
      const json = JSON.stringify(all());
      for (const h of hashes) expect(json).not.toContain(h);
      expect(json).not.toContain(SECRET);
      expect(json).not.toContain(PROBE_URL);
      expect(json).not.toContain("almprobe_");
      for (const r of all()) if (r.actor) expect(Object.keys(r.actor).every((k) => ["role", "tokenId", "agentId", "label"].includes(k))).toBe(true);
    });
  });

  describe("after a token is revoked", () => {
    it("keeps naming it, with the label it had, on rows written earlier and by its last requests", () => {
      const { info, principal } = adminToken(hex("a"), "ci-bot");
      engine.defineResource({ key: "db:schema", rank: 20 }, principal);
      const rowSeq = last("resource_defined").seq!;
      engine.revokeToken(info.id, OPERATOR);
      expect(() => engine.authenticate({ kind: "token", hash: hex("a") })).toThrow();
      const row = all().find((r) => r.seq === rowSeq)!;
      expect(row.actor).toEqual({ role: "admin", tokenId: info.id, label: "ci-bot" });
      // The revoking row names whoever revoked it, and the token it revoked is in the detail.
      expect(last("token_revoked")).toMatchObject({ actor: { role: "operator" }, detail: `${info.id} role=admin` });
    });

    it("lets an admin revoke itself, and names itself on that row", () => {
      const { info, principal } = adminToken(hex("a"), "ci-bot");
      engine.revokeToken(info.id, principal);
      expect(last("token_revoked").actor).toEqual({ role: "admin", tokenId: info.id, label: "ci-bot" });
    });
  });

  describe("with retention", () => {
    it("keeps the actor on the rows it keeps, and prunes rows that have one like any other", () => {
      const { info, principal } = adminToken(hex("a"), "ci-bot");
      engine.updateSettings({ retention: { ledgerMaxRows: 1000 } }, principal);
      for (let i = 0; i < 1100; i++) engine.registerAgent(`w${i}`, undefined, principal);
      let deleted = 0;
      for (let run = { more: true }; run.more; clock += 10 * 60_000) {
        run = engine.pruneRetention();
        deleted += (run as { ledgerRows?: number }).ledgerRows ?? 0;
      }
      expect(deleted).toBeGreaterThan(0);
      const rows = all();
      expect(rows.length).toBeLessThanOrEqual(1000);
      const kept = rows.filter((r) => r.event === "agent_registered");
      expect(kept.length).toBeGreaterThan(0);
      for (const r of kept) expect(r.actor).toEqual({ role: "admin", tokenId: info.id, label: "ci-bot" });
      // The summary row is the service's own: no credential caused it.
      const summary = last("ledger_pruned");
      expect(summary.detail).toBeTruthy();
      expect("actor" in summary).toBe(false);
    });

    it("attributes a retention change to whoever made it", () => {
      const { info, principal } = adminToken(hex("a"));
      engine.updateSettings({ retention: { nonceWindowMs: 2 * HOUR } }, principal);
      expect(last("settings_changed").actor).toEqual({ role: "admin", tokenId: info.id });
      engine.updateSettings({ retention: { nonceWindowMs: 3 * HOUR } }, OPERATOR);
      expect(last("settings_changed").actor).toEqual({ role: "operator" });
    });
  });
}
