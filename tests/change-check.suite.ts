import { describe, expect, it as vitestIt } from "vitest";
import { CoordinationEngine, MAX_CHANGE_PATHS } from "../src/core/engine";
import { InputError, LIMITS } from "../src/core/limits";
import type { Store } from "../src/core/store";

/**
 * Engine queries over overlapping holders (docs/issues/007): holders(key), which backs the
 * MCP who_holds tool, and checkChange(), which backs the GitHub merge check. Shared by every
 * Store, like engine.suite.ts: tests/engine.test.ts runs it over MemoryStore and
 * tests/runtime/sql-store.test.ts over SqlStore.
 */
export function changeCheckSuite(
  makeStore: () => Store | Promise<Store>,
  run: (fn: () => Promise<void>) => Promise<void> = (fn) => fn(),
): void {
  const MIN = 60_000;
  let clock = 0;
  let ids = 0;
  let n = 0;
  let engine: CoordinationEngine;
  const nonce = () => `n${++n}`;

  const setup = async () => {
    clock = 1_000_000;
    ids = 0;
    engine = new CoordinationEngine(await makeStore(), () => clock, () => `id${++ids}`, {
      heartbeatIntervalMs: MIN,
      staleFactor: 3,
      defaultTtlMs: 15 * MIN,
    });
    engine.defineResource({ key: "migrations", rank: 10 });
  };
  const it = (name: string, fn: () => void | Promise<void>) => vitestIt(name, () => run(async () => { await setup(); await fn(); }));

  const agent = (name: string, meta?: Record<string, string>) => engine.registerAgent(name, meta).id;
  function claim(agentId: string, key: string, extra: { mode?: "exclusive" | "shared"; purpose?: string; etaAt?: number; ttlMs?: number } = {}) {
    const r = engine.claim({ agentId, key, nonce: nonce(), ...extra });
    if (r.status !== "granted") throw new Error(`claim of ${key} by ${agentId}: ${r.status}`);
    return r.lease;
  }

  describe("holders", () => {
    it("finds every live lease on an overlapping path key, in acquisition order", () => {
      const [a, b, c] = [agent("a"), agent("b"), agent("c")];
      claim(a, "path:src/api/user.ts", { mode: "shared" });
      claim(b, "path:src/", { mode: "shared" });
      claim(c, "path:docs/");
      const keys = (k: string) => engine.holders(k).map((l) => l.key);
      expect(keys("path:src/api/user.ts")).toEqual(["path:src/", "path:src/api/user.ts"]);
      expect(keys("path:src/api/")).toEqual(["path:src/", "path:src/api/user.ts"]);
      expect(keys("path:src/**/*.ts")).toEqual(["path:src/", "path:src/api/user.ts"]);
      expect(keys("path:docs/a.md")).toEqual(["path:docs/"]);
      expect(keys("path:other/")).toEqual([]);
    });

    it("matches ordinary keys exactly and ignores lapsed leases", () => {
      const [a, b] = [agent("a"), agent("b")];
      claim(a, "migrations", { ttlMs: MIN });
      claim(b, "path:src/", { ttlMs: 10 * MIN });
      expect(engine.holders("migrations").map((l) => l.agentId)).toEqual([a]);
      expect(engine.holders("migration")).toEqual([]);
      clock += 2 * MIN;
      expect(engine.holders("migrations")).toEqual([]);
      expect(engine.holders("path:src/a.ts").map((l) => l.agentId)).toEqual([b]);
    });

    it("refuses an invalid path key or no key", () => {
      expect(() => engine.holders("path:../x")).toThrow(/Invalid path key/);
      expect(() => engine.holders("")).toThrow();
    });

    it("holds keys to the same limits as a claim (docs/issues/011)", () => {
      expect(() => engine.holders("k".repeat(LIMITS.key + 1))).toThrow(InputError);
      expect(() => engine.holders("path:src/\u202Ea.ts")).toThrow(InputError);
      expect(() => engine.holders(" migrations")).toThrow(InputError);
      expect(() => engine.holders("path:../x")).toThrow(InputError);
    });

    it("uses the expiry rule: a lease is gone at exactly heartbeatAt + ttlMs (docs/issues/002)", () => {
      const [a, b] = [agent("a"), agent("b")];
      claim(a, "path:src/", { ttlMs: MIN });
      clock += MIN - 1;
      expect(engine.holders("path:src/a.ts")).toHaveLength(1);
      expect(engine.checkChange({ agentId: b, paths: ["src/a.ts"] }).ok).toBe(false);
      clock += 1; // due: not live, even before any sweep
      expect(engine.holders("path:src/a.ts")).toEqual([]);
      expect(engine.checkChange({ agentId: b, paths: ["src/a.ts"] }).ok).toBe(true);
    });
  });

  describe("checkChange", () => {
    it("passes a change no live lease covers", () => {
      const r = engine.checkChange({ paths: ["src/a.ts", "README.md"] });
      expect(r).toMatchObject({ ok: true, checkedAt: clock, actor: { status: "none" }, blocking: [], ownPaths: 0, unleasedPaths: 2, fences: [] });
    });

    it("blocks on another agent's lease and names the holder, purpose, ETA and covered files", () => {
      const [a, b] = [agent("a"), agent("builder-b")];
      const lease = claim(b, "path:src/api/", { purpose: "refactor auth", etaAt: clock + 30 * MIN });
      const r = engine.checkChange({ agentId: a, paths: ["src/api/user.ts", "src/web/x.ts", "src/api/v2/z.ts"] });
      expect(r.ok).toBe(false);
      expect(r.actor).toEqual({ status: "recognised", agentId: a, agentName: "a" });
      expect(r.blocking).toEqual([
        {
          lease: {
            id: lease.id, key: "path:src/api/", agentId: b, mode: "exclusive", fencingToken: lease.fencingToken,
            grantedAt: clock, heartbeatAt: clock, etaAt: clock + 30 * MIN, purpose: "refactor auth",
          },
          agentName: "builder-b",
          paths: ["src/api/user.ts", "src/api/v2/z.ts"],
        },
      ]);
      expect(r.unleasedPaths).toBe(1);
    });

    it("treats applying a change as a write: shared leases block too", () => {
      const [a, b] = [agent("a"), agent("b")];
      claim(b, "path:src/", { mode: "shared" });
      expect(engine.checkChange({ agentId: a, paths: ["src/a.ts"] }).blocking.map((h) => h.lease.mode)).toEqual(["shared"]);
    });

    it("never blocks a recognised agent on its own leases", () => {
      const a = agent("a");
      claim(a, "path:src/");
      const r = engine.checkChange({ agentId: a, paths: ["src/a.ts", "src/b/c.ts", "lib/x.ts"] });
      expect(r).toMatchObject({ ok: true, blocking: [], ownPaths: 2, unleasedPaths: 1 });
    });

    it("lists every blocking lease in acquisition order, own leases excluded", () => {
      const [a, b, c] = [agent("a"), agent("b"), agent("c")];
      claim(c, "path:src/z.ts");
      claim(b, "path:src/a.ts");
      claim(a, "path:src/m.ts");
      const r = engine.checkChange({ agentId: a, paths: ["src/z.ts", "src/m.ts", "src/a.ts"] });
      expect(r.blocking.map((h) => h.lease.key)).toEqual(["path:src/a.ts", "path:src/z.ts"]);
      expect(r.ownPaths).toBe(1);
    });

    it("does not exempt an unknown or revoked agent", () => {
      const [a, b] = [agent("a"), agent("b")];
      claim(a, "path:src/");
      expect(engine.checkChange({ agentId: "nobody", paths: ["src/a.ts"] })).toMatchObject({
        ok: false,
        actor: { status: "unknown_agent", agentId: "nobody" },
      });
      engine.revokeAgent(b);
      expect(engine.checkChange({ agentId: b, paths: ["x"] }).actor.status).toBe("unknown_agent");
    });

    it("binds an agent to an outside login through its meta, case-insensitively", () => {
      const a = agent("a", { github: "Agent-Bot[bot]" });
      const plain = agent("plain");
      claim(a, "path:src/");
      claim(plain, "path:lib/");
      const as = (agentId: string, login: string) => engine.checkChange({ agentId, identity: { provider: "github", login }, paths: ["src/a.ts", "lib/b.ts"] });
      expect(as(a, "agent-bot[bot]").actor.status).toBe("recognised");
      const wrong = as(a, "someone-else");
      expect(wrong.actor).toEqual({ status: "identity_mismatch", agentId: a, agentName: "a" });
      expect(wrong.blocking.map((h) => h.lease.agentId)).toEqual([plain, a]);
      // An agent with no binding for the provider is recognised whoever authored the change.
      expect(as(plain, "anyone").actor.status).toBe("recognised");
    });

    it("ignores lapsed leases and non-path resources", () => {
      const [a, b] = [agent("a"), agent("b")];
      claim(b, "path:src/", { ttlMs: MIN });
      claim(b, "migrations");
      clock += MIN;
      expect(engine.checkChange({ agentId: a, paths: ["src/a.ts", "migrations"] }).ok).toBe(true);
    });

    it("matches glob leases and reads glob characters in file names literally", () => {
      const [a, b] = [agent("a"), agent("b")];
      claim(b, "path:app/*/page.tsx");
      claim(b, "path:src/**/*.test.ts");
      const r = engine.checkChange({ agentId: a, paths: ["src/x/a.test.ts", "src/x/a.ts", "app/[slug]/page.tsx", "app/[slug]/layout.tsx"] });
      expect(r.blocking.map((h) => [h.lease.key, h.paths])).toEqual([
        ["path:app/*/page.tsx", ["app/[slug]/page.tsx"]],
        ["path:src/**/*.test.ts", ["src/x/a.test.ts"]],
      ]);
      expect(r.unleasedPaths).toBe(2);
    });

    it("counts each path once", () => {
      expect(engine.checkChange({ paths: ["a", "a", "b"] }).unleasedPaths).toBe(2);
    });

    it("is read-only: no ledger entry, no fencing token", () => {
      const b = agent("b");
      claim(b, "path:src/");
      const before = engine.ledger().length;
      engine.checkChange({ paths: ["src/a.ts"], fences: [{ key: "path:src/", fencingToken: 1 }] });
      expect(engine.ledger()).toHaveLength(before);
      expect(claim(agent("c"), "path:lib/").fencingToken).toBe(2);
    });

    it("refuses malformed input", () => {
      expect(() => engine.checkChange({ paths: "src/a.ts" as any })).toThrow();
      expect(() => engine.checkChange({ paths: ["/abs"] })).toThrow(/relative/);
      expect(() => engine.checkChange({ paths: ["a/../b"] })).toThrow();
      expect(() => engine.checkChange({ paths: [42 as any] })).toThrow();
      expect(() => engine.checkChange({ paths: ["x".repeat(5000)] })).toThrow();
      expect(() => engine.checkChange({ paths: Array.from({ length: MAX_CHANGE_PATHS + 1 }, (_, i) => `f${i}`) })).toThrow();
      expect(() => engine.checkChange({ paths: [], fences: [{ key: "k", fencingToken: 1.5 }] })).toThrow();
      expect(() => engine.checkChange({ paths: [], fences: [{ key: "", fencingToken: 1 }] })).toThrow();
    });

    it("holds pull request text to the limits of agent text (docs/issues/011)", () => {
      const a = agent("a");
      // Agent ids and fence keys come from the pull request description.
      expect(() => engine.checkChange({ agentId: `${a}\u200B`, paths: [] })).toThrow(InputError);
      expect(() => engine.checkChange({ agentId: "x".repeat(LIMITS.id + 1), paths: [] })).toThrow(InputError);
      expect(() => engine.checkChange({ paths: [], fences: [{ key: "path:src/\u202Ea.ts", fencingToken: 1 }] })).toThrow(InputError);
      expect(() => engine.checkChange({ paths: [], fences: [{ key: "k".repeat(LIMITS.key + 1), fencingToken: 1 }] })).toThrow(InputError);
      expect(() => engine.checkChange({ agentId: a, identity: { provider: "github", login: "bad\nlogin" }, paths: [] })).toThrow(InputError);
      // File names are the repository's, not agent text: git allows any character but / and NUL in them.
      const b = agent("b");
      claim(b, "path:src/");
      const r = engine.checkChange({ agentId: a, paths: ["src/odd\u0001name.ts"] });
      expect(r.blocking.map((h) => h.paths)).toEqual([["src/odd\u0001name.ts"]]);
    });

    describe("fences", () => {
      it("accepts a live token on the agent's own lease", () => {
        const a = agent("a");
        const lease = claim(a, "path:src/");
        const r = engine.checkChange({ agentId: a, paths: ["src/a.ts"], fences: [{ key: "path:src/", fencingToken: lease.fencingToken }] });
        expect(r.ok).toBe(true);
        expect(r.fences).toEqual([{ key: "path:src/", fencingToken: lease.fencingToken, valid: true }]);
      });

      it("rejects a token superseded by a takeover, and reports the takeover as blocking", () => {
        const [a, b] = [agent("a"), agent("b")];
        const old = claim(a, "path:src/");
        clock += 4 * MIN;
        const t = engine.takeover({ agentId: b, leaseId: old.id, nonce: nonce(), probeConfirmedFree: true });
        if (t.status !== "granted") throw new Error(t.status);
        const r = engine.checkChange({ agentId: a, paths: ["src/a.ts"], fences: [{ key: "path:src/", fencingToken: old.fencingToken }] });
        expect(r.ok).toBe(false);
        expect(r.fences).toEqual([{ key: "path:src/", fencingToken: old.fencingToken, valid: false, problem: "superseded", currentToken: t.lease.fencingToken }]);
        expect(r.blocking.map((h) => h.lease.agentId)).toEqual([b]);
      });

      it("rejects a token the same agent's re-claim superseded", () => {
        const a = agent("a");
        const first = claim(a, "path:src/");
        const second = claim(a, "path:src/");
        const r = engine.checkChange({ agentId: a, paths: ["src/a.ts"], fences: [{ key: "path:src/", fencingToken: first.fencingToken }] });
        expect(r.fences[0]).toMatchObject({ valid: false, problem: "superseded", currentToken: second.fencingToken });
        expect(r.blocking).toEqual([]);
      });

      it("rejects a token whose lease was released or expired", () => {
        const a = agent("a");
        const lease = claim(a, "path:src/", { ttlMs: MIN });
        engine.release(a, lease.id);
        const fence = { key: "path:src/", fencingToken: lease.fencingToken };
        expect(engine.checkChange({ agentId: a, paths: [], fences: [fence] }).fences[0]).toEqual({ ...fence, valid: false, problem: "not_held" });
        const again = claim(a, "path:lib/", { ttlMs: MIN });
        clock += MIN;
        expect(engine.checkChange({ agentId: a, paths: [], fences: [{ key: "path:lib/", fencingToken: again.fencingToken }] }).fences[0].problem).toBe("not_held");
      });

      it("rejects another agent's token, and any token without a recognised agent", () => {
        const [a, b] = [agent("a"), agent("b")];
        const theirs = claim(b, "path:src/");
        const fence = { key: "path:src/", fencingToken: theirs.fencingToken };
        expect(engine.checkChange({ agentId: a, paths: [], fences: [fence] }).fences[0]).toEqual({ ...fence, valid: false, problem: "not_yours" });
        expect(engine.checkChange({ paths: [], fences: [fence] }).fences[0]).toEqual({ ...fence, valid: false, problem: "no_agent" });
      });
    });
  });
}
