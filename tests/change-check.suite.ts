import { describe, expect, it as vitestIt } from "vitest";
import { AccessError, CoordinationEngine, MAX_CHANGE_PATHS, MAX_GATES } from "../src/core/engine";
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
      const own = claim(a, "path:src/");
      const r = engine.checkChange({ agentId: a, paths: ["src/a.ts", "src/b/c.ts", "lib/x.ts"], fences: [{ key: own.key, fencingToken: own.fencingToken }] });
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

    describe("requireGithubBinding (docs/issues/077)", () => {
      const github = (login: string) => ({ provider: "github", login });

      it("is off by default and changes only as asked, with a settings_changed row", () => {
        expect(engine.settings().requireGithubBinding).toBe(false);
        expect(engine.updateSettings({ requireGithubBinding: false })).toEqual({ status: "unchanged", requireGithubBinding: false });
        expect(engine.updateSettings({ requireGithubBinding: true })).toEqual({ status: "updated", requireGithubBinding: true });
        expect(engine.settings().requireGithubBinding).toBe(true);
        expect(engine.updateSettings({ requireGithubBinding: true }).status).toBe("unchanged");
        expect(engine.updateSettings({ requireGithubBinding: false }).status).toBe("updated");
        const rows = engine.ledger().filter((e) => e.event === "settings_changed").map((e) => e.detail);
        expect(rows).toEqual(["requireGithubBinding: false -> true", "requireGithubBinding: true -> false"]);
      });

      it("refuses a value that is not a boolean, and changes nothing else in that request", () => {
        for (const bad of ["true", 1, null, "on"]) {
          expect(() => engine.updateSettings({ requireGithubBinding: bad, mergeGate: "required" })).toThrow(InputError);
        }
        expect(engine.settings()).toMatchObject({ requireGithubBinding: false, mergeGate: "off" });
        expect(engine.ledger().some((e) => e.event === "settings_changed")).toBe(false);
      });

      it("with the setting on, a change naming an unbound agent is blocked by that agent's own leases", () => {
        const plain = agent("plain");
        const own = claim(plain, "path:src/");
        const check = () => engine.checkChange({ agentId: plain, identity: github("anyone"), paths: ["src/a.ts"], fences: [{ key: own.key, fencingToken: own.fencingToken }] });
        expect(check()).toMatchObject({ ok: true, actor: { status: "recognised" }, ownPaths: 1 });

        engine.updateSettings({ requireGithubBinding: true });
        const r = check();
        expect(r.ok).toBe(false);
        expect(r.actor).toEqual({ status: "unbound", agentId: plain, agentName: "plain" });
        expect(r.blocking.map((h) => [h.lease.agentId, h.paths])).toEqual([[plain, ["src/a.ts"]]]);
        expect(r.ownPaths).toBe(0);
        // A binding for another provider is not a GitHub binding.
        const other = agent("other", { gitlab: "anyone" });
        claim(other, "path:lib/");
        expect(engine.checkChange({ agentId: other, identity: github("anyone"), paths: ["lib/x.ts"] }).actor.status).toBe("unbound");
      });

      it("with the setting on, recognises a bound agent only when the author matches its meta.github", () => {
        const a = agent("a", { github: "Agent-Bot[bot]" });
        const own = claim(a, "path:src/");
        const fences = [{ key: own.key, fencingToken: own.fencingToken }];
        engine.updateSettings({ requireGithubBinding: true });
        expect(engine.checkChange({ agentId: a, identity: github("agent-bot[bot]"), paths: ["src/a.ts"], fences })).toMatchObject({ ok: true, actor: { status: "recognised" } });
        expect(engine.checkChange({ agentId: a, identity: github("someone-else"), paths: ["src/a.ts"] })).toMatchObject({ ok: false, actor: { status: "identity_mismatch" } });
        // No author to check, or an author from another provider: not proven.
        expect(engine.checkChange({ agentId: a, paths: ["src/a.ts"] })).toMatchObject({ ok: false, actor: { status: "identity_mismatch" } });
        expect(engine.checkChange({ agentId: a, identity: { provider: "gitlab", login: "Agent-Bot[bot]" }, paths: ["src/a.ts"] }).actor.status).toBe("identity_mismatch");
      });

      it("does not count an unbound agent's own gate result, and still names no agent for unknown ids", () => {
        const plain = agent("plain");
        const HEAD = "a".repeat(40);
        engine.setMergeGate("required");
        engine.recordGate(plain, { sha: HEAD, status: "passed" });
        expect(engine.checkChange({ agentId: plain, identity: github("x"), paths: ["x"], headSha: HEAD }).ok).toBe(true);
        engine.updateSettings({ requireGithubBinding: true });
        expect(engine.checkChange({ agentId: plain, identity: github("x"), paths: ["x"], headSha: HEAD })).toMatchObject({ ok: false, gate: { status: "missing" } });
        expect(engine.checkChange({ agentId: "nobody", paths: ["x"] }).actor.status).toBe("unknown_agent");
        expect(engine.checkChange({ paths: ["x"] }).actor.status).toBe("none");
      });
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

      it("accepts a token whose lease its agent released, and rejects one that expired (docs/issues/129)", () => {
        const a = agent("a");
        const lease = claim(a, "path:src/", { ttlMs: MIN });
        engine.release(a, lease.id);
        const fence = { key: "path:src/", fencingToken: lease.fencingToken };
        expect(engine.checkChange({ agentId: a, paths: [], fences: [fence] }).fences[0]).toEqual({ ...fence, valid: true, released: true });
        const again = claim(a, "path:lib/", { ttlMs: MIN });
        clock += MIN;
        expect(engine.checkChange({ agentId: a, paths: [], fences: [{ key: "path:lib/", fencingToken: again.fencingToken }] }).fences[0].problem).toBe("expired");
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

  describe("green gate for the exact head SHA (docs/issues/018)", () => {
    const HEAD = "a".repeat(40);
    const OLD = "b".repeat(40);
    const check = (agentId: string | undefined, headSha: string | undefined = HEAD) => engine.checkChange({ agentId, paths: ["src/a.ts"], headSha });
    const require = () => expect(engine.setMergeGate("required")).toEqual({ status: "updated", mergeGate: "required" });

    it("records a result per commit and agent, as the service saw it, with one ledger row", () => {
      const a = agent("a");
      clock += 5;
      const g = engine.recordGate(a, { sha: HEAD.toUpperCase(), status: "pending", detail: "ci run 12" });
      expect(g).toEqual({ sha: HEAD, agentId: a, status: "pending", recordedAt: clock, detail: "ci run 12" });
      clock += 5;
      engine.recordGate(a, { sha: HEAD, status: "passed" }); // replaces the pending one
      const rows = engine.ledger().filter((e) => e.event === "gate_result");
      expect(rows.map((e) => [e.agentId, e.detail])).toEqual([
        [a, `${HEAD} pending ci run 12`],
        [a, `${HEAD} passed`],
      ]);
      require();
      expect(check(a).gate).toEqual({ sha: HEAD, required: true, status: "passed", results: [{ agentId: a, agentName: "a", status: "passed", recordedAt: clock, ci: false }] });
    });

    it("refuses malformed results, and results from unknown or revoked agents, writing nothing", () => {
      const a = agent("a");
      const before = engine.ledger().length;
      expect(() => engine.recordGate(a, { sha: "abc123", status: "passed" })).toThrow(InputError); // a short SHA is ambiguous
      expect(() => engine.recordGate(a, { sha: "g".repeat(40), status: "passed" })).toThrow(InputError);
      expect(() => engine.recordGate(a, { sha: HEAD, status: "green" })).toThrow(InputError);
      expect(() => engine.recordGate(a, { sha: HEAD })).toThrow(InputError);
      expect(() => engine.recordGate(a, { sha: HEAD, status: "passed", detail: "two\nlines" })).toThrow(InputError);
      expect(() => engine.recordGate("nobody", { sha: HEAD, status: "passed" })).toThrow(/Unknown or revoked/);
      engine.revokeAgent(a);
      const afterRevoke = engine.ledger().length;
      expect(() => engine.recordGate(a, { sha: HEAD, status: "passed" })).toThrow(/Unknown or revoked/);
      expect(engine.ledger()).toHaveLength(afterRevoke);
      expect(engine.ledger().slice(before).some((e) => e.event === "gate_result")).toBe(false);
      // A 64-digit SHA (SHA-256 repositories) is a full SHA too.
      expect(engine.recordGate(agent("b"), { sha: "c".repeat(64), status: "failed" }).sha).toBe("c".repeat(64));
    });

    it("is an agent operation: admins and the operator cannot record one", () => {
      expect(() => engine.authorize({ role: "admin", tokenId: "t" }, "record_gate")).toThrow(AccessError);
      expect(() => engine.authorize({ role: "operator" }, "record_gate")).toThrow(AccessError);
      expect(engine.authorize({ role: "agent", tokenId: "t", agentId: "a1" }, "record_gate")).toEqual({ agentId: "a1" });
      expect(() => engine.authorize({ role: "agent", tokenId: "t", agentId: "a1" }, "record_gate", "a2")).toThrow(AccessError);
    });

    it("is off by default: the gate is reported but does not decide", () => {
      const a = agent("a");
      expect(engine.settings().mergeGate).toBe("off");
      const r = check(a);
      expect(r.ok).toBe(true);
      expect(r.gate).toEqual({ sha: HEAD, required: false, status: "missing", results: [] });
      engine.recordGate(a, { sha: HEAD, status: "failed" });
      expect(check(a)).toMatchObject({ ok: true, gate: { status: "failed", required: false } });
      // No head SHA, no gate.
      expect(engine.checkChange({ agentId: a, paths: ["src/a.ts"] }).gate).toBeUndefined();
    });

    it("when required, passes only on a passed result for the exact head SHA", () => {
      const a = agent("a");
      require();
      expect(check(a)).toMatchObject({ ok: false, gate: { status: "missing", required: true } });
      engine.recordGate(a, { sha: HEAD, status: "pending" });
      expect(check(a)).toMatchObject({ ok: false, gate: { status: "pending" } });
      engine.recordGate(a, { sha: HEAD, status: "failed" });
      expect(check(a)).toMatchObject({ ok: false, gate: { status: "failed" } });
      engine.recordGate(a, { sha: HEAD, status: "passed" });
      expect(check(a)).toMatchObject({ ok: true, gate: { status: "passed" } });
      // Without a head SHA a required gate cannot pass.
      expect(engine.checkChange({ agentId: a, paths: ["src/a.ts"] }).ok).toBe(false);
      // Leases still decide too.
      claim(agent("b"), "path:src/");
      expect(check(a).ok).toBe(false);
    });

    it("fails a result for an older commit as stale", () => {
      const a = agent("a");
      require();
      engine.recordGate(a, { sha: OLD, status: "passed" });
      expect(check(a)).toMatchObject({ ok: false, gate: { status: "stale", latestSha: OLD, results: [] } });
      // The old commit itself would still pass: the result is tied to its SHA, not to the pull request.
      expect(check(a, OLD)).toMatchObject({ ok: true, gate: { status: "passed" } });
      // A pass for the head after a newer push does not count for the commit before it, and the other way round.
      engine.recordGate(a, { sha: HEAD, status: "passed" });
      expect(check(a).ok).toBe(true);
    });

    it("counts only the change's own agent and agents registered as CI", () => {
      const [a, other] = [agent("a"), agent("other")];
      const ci = agent("ci", { gate: "ci" });
      require();
      engine.recordGate(other, { sha: HEAD, status: "passed" });
      expect(check(a)).toMatchObject({ ok: false, gate: { status: "missing", results: [] } }); // another agent cannot vouch for a's change
      expect(check(undefined)).toMatchObject({ ok: false, gate: { status: "missing" } });

      engine.recordGate(ci, { sha: HEAD, status: "passed", detail: "build 7" });
      expect(check(undefined)).toMatchObject({ ok: true, gate: { status: "passed", results: [{ agentId: ci, ci: true, detail: "build 7" }] } });
      expect(check(a).ok).toBe(true);

      // Every counted result must pass: the agent's own failure fails it, whatever CI said.
      engine.recordGate(a, { sha: HEAD, status: "failed" });
      expect(check(a)).toMatchObject({ ok: false, gate: { status: "failed" } });
      expect(check(a).gate!.results.map((r) => [r.agentId, r.status])).toEqual([[ci, "passed"], [a, "failed"]]);
      engine.recordGate(a, { sha: HEAD, status: "pending" });
      expect(check(a).gate!.status).toBe("pending");

      // A revoked recorder's results stop counting.
      engine.recordGate(a, { sha: HEAD, status: "passed" });
      engine.revokeAgent(ci);
      expect(check(undefined).gate!.status).toBe("missing");
      expect(check(a).gate!.results.map((r) => r.agentId)).toEqual([a]);
    });

    it("does not count a result from an agent the change names but does not prove (identity mismatch)", () => {
      const a = agent("a", { github: "agent-a-bot" });
      require();
      engine.recordGate(a, { sha: HEAD, status: "passed" });
      const as = (login: string) => engine.checkChange({ agentId: a, identity: { provider: "github", login }, paths: ["x"], headSha: HEAD });
      expect(as("agent-a-bot").ok).toBe(true);
      expect(as("someone-else")).toMatchObject({ ok: false, gate: { status: "missing" } });
    });

    it("keeps at most MAX_GATES results, dropping the oldest", () => {
      const a = agent("a");
      require();
      const sha = (i: number) => i.toString(16).padStart(40, "0");
      for (let i = 0; i <= MAX_GATES; i++) engine.recordGate(a, { sha: sha(i), status: "passed" });
      expect(check(a, sha(0)).gate!.status).toBe("stale"); // the first one is gone
      expect(check(a, sha(1)).gate!.status).toBe("passed");
      expect(check(a, sha(MAX_GATES)).gate!.status).toBe("passed");
    });

    it("refuses a malformed head SHA from the pull request", () => {
      expect(() => engine.checkChange({ paths: [], headSha: "nope" })).toThrow(InputError);
    });

    it("changes the setting only as asked, with a ledger row", () => {
      expect(() => engine.setMergeGate("on")).toThrow(InputError);
      expect(engine.setMergeGate("off")).toEqual({ status: "unchanged", mergeGate: "off" });
      require();
      expect(engine.settings()).toMatchObject({ pathCase: "sensitive", mergeGate: "required" });
      expect(engine.setMergeGate("off")).toEqual({ status: "updated", mergeGate: "off" });
      expect(engine.ledger().filter((e) => e.event === "settings_changed").map((e) => e.detail)).toEqual(["mergeGate: off -> required", "mergeGate: required -> off"]);
    });
  });
}
