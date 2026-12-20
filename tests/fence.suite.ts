import { describe, expect, it as vitestIt } from "vitest";
import { CoordinationEngine } from "../src/core/engine";
import { InputError } from "../src/core/limits";
import type { Store } from "../src/core/store";

/**
 * Fence validation for writes (docs/issues/036): fence(key, token) and validateFence. A write
 * is fenced by any live lease that covers it, including a covering `path:` lease, by the same
 * overlap rules claims use. Shared by every Store, like engine.suite.ts: tests/engine.test.ts
 * runs it over MemoryStore and tests/runtime/sql-store.test.ts over SqlStore.
 */
export function fenceSuite(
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

  const agent = (name: string) => engine.registerAgent(name).id;
  function claim(agentId: string, key: string, extra: { mode?: "exclusive" | "shared"; ttlMs?: number } = {}) {
    const r = engine.claim({ agentId, key, nonce: nonce(), ...extra });
    if (r.status !== "granted") throw new Error(`claim of ${key} by ${agentId}: ${r.status}`);
    return r.lease;
  }
  const valid = (key: string, token: number) => engine.fence(key, token).valid;

  describe("fence", () => {
    it("exact key: accepts the holder's token and names its lease", () => {
      const a = agent("a");
      const lease = claim(a, "migrations");
      expect(engine.fence("migrations", lease.fencingToken)).toEqual({
        key: "migrations",
        fencingToken: lease.fencingToken,
        valid: true,
        lease: { id: lease.id, key: "migrations", agentId: a, mode: "exclusive", fencingToken: lease.fencingToken },
      });
      expect(engine.validateFence("migrations", lease.fencingToken)).toBe(true);
      expect(engine.fence("migrations", lease.fencingToken + 1)).toMatchObject({ valid: false, problem: "not_held", currentToken: lease.fencingToken });
      // Ordinary keys match exactly: no prefix, and no crossing into path keys.
      expect(engine.fence("migration", lease.fencingToken)).toEqual({ key: "migration", fencingToken: lease.fencingToken, valid: false, problem: "not_held" });
      expect(valid("path:migrations", lease.fencingToken)).toBe(false);
    });

    it("prefix: a directory lease fences every write beneath it, and only beneath it", () => {
      const a = agent("a");
      const { id, fencingToken: t } = claim(a, "path:src/api/");
      expect(engine.fence("path:src/api/user.ts", t)).toEqual({
        key: "path:src/api/user.ts",
        fencingToken: t,
        valid: true,
        lease: { id, key: "path:src/api/", agentId: a, mode: "exclusive", fencingToken: t },
      });
      expect(engine.validateFence("path:src/api/user.ts", t)).toBe(true);
      expect(valid("path:src/api/v2/deep/x.ts", t)).toBe(true);
      expect(valid("path:src/api", t)).toBe(true); // the directory entry itself
      expect(valid("path:src/api/v2/", t)).toBe(true); // a subdirectory, whole
      expect(valid("path:src/api/**/*.ts", t)).toBe(true); // a glob inside it
      expect(valid("path:src/api/", t)).toBe(true); // its own key
      // A write wider than the lease is not fenced by it.
      expect(engine.fence("path:src/", t)).toMatchObject({ valid: false, problem: "not_covering", lease: { key: "path:src/api/", agentId: a } });
      expect(engine.fence("path:src/**/*.ts", t)).toMatchObject({ valid: false, problem: "not_covering" });
      // Outside it: no lease overlaps, so the token is not held there. Look-alike siblings too.
      expect(engine.fence("path:src/apix/a.ts", t)).toEqual({ key: "path:src/apix/a.ts", fencingToken: t, valid: false, problem: "not_held" });
      expect(valid("path:lib/a.ts", t)).toBe(false);
    });

    it("a file lease does not cover its directory or its siblings", () => {
      const a = agent("a");
      const { fencingToken: t } = claim(a, "path:src/a.ts");
      expect(valid("path:src/a.ts", t)).toBe(true);
      expect(engine.fence("path:src/", t)).toMatchObject({ valid: false, problem: "not_covering", lease: { key: "path:src/a.ts" } });
      expect(engine.fence("path:src/*.ts", t)).toMatchObject({ valid: false, problem: "not_covering" });
      expect(engine.fence("path:src/b.ts", t)).toMatchObject({ valid: false, problem: "not_held" });
      expect(engine.fence("path:src/a.ts/x", t)).toMatchObject({ valid: false, problem: "not_held" }); // no trailing `/`: the entry only
    });

    it("glob: a glob lease fences the paths it matches", () => {
      const a = agent("a");
      const { fencingToken: t } = claim(a, "path:src/**/*.test.ts");
      expect(engine.fence("path:src/a/b.test.ts", t)).toMatchObject({ valid: true, lease: { key: "path:src/**/*.test.ts", agentId: a } });
      expect(valid("path:src/a.test.ts", t)).toBe(true); // `**` matches zero segments
      expect(valid("path:src/x/*.test.ts", t)).toBe(true); // a narrower glob, contained
      expect(valid("path:src/**/unit/*.test.ts", t)).toBe(true);
      expect(engine.fence("path:src/a.ts", t)).toMatchObject({ valid: false, problem: "not_held" });
      expect(engine.fence("path:src/**/*.ts", t)).toMatchObject({ valid: false, problem: "not_covering" });
      expect(engine.fence("path:src/x/", t)).toMatchObject({ valid: false, problem: "not_covering" });
      expect(engine.fence("path:lib/a.test.ts", t)).toMatchObject({ valid: false, problem: "not_held" });

      const b = agent("b");
      const { fencingToken: u } = claim(b, "path:docs/*.md");
      expect(valid("path:docs/a.md", u)).toBe(true);
      expect(valid("path:docs/sub/a.md", u)).toBe(false); // `*` stays within one segment
      expect(valid("path:docs/?.md", u)).toBe(true);
    });

    it("stale token: a takeover of a covering lease supersedes the old holder's token", () => {
      const [a, b] = [agent("a"), agent("b")];
      const old = claim(a, "path:src/");
      clock += 4 * MIN; // past staleFactor x interval, within the TTL
      const t = engine.takeover({ agentId: b, leaseId: old.id, nonce: nonce(), probeConfirmedFree: true });
      if (t.status !== "granted") throw new Error(t.status);
      expect(engine.fence("path:src/a.ts", old.fencingToken)).toEqual({
        key: "path:src/a.ts",
        fencingToken: old.fencingToken,
        valid: false,
        problem: "superseded",
        currentToken: t.lease.fencingToken,
      });
      expect(engine.validateFence("path:src/a.ts", old.fencingToken)).toBe(false);
      expect(engine.fence("path:src/a.ts", t.lease.fencingToken)).toMatchObject({ valid: true, lease: { key: "path:src/", agentId: b } });
    });

    it("stale token: a newer lease on any overlapping key supersedes it", () => {
      const [a, b] = [agent("a"), agent("b")];
      const old = claim(a, "path:src/");
      engine.release(a, old.id);
      const narrow = claim(b, "path:src/a.ts");
      expect(engine.fence("path:src/a.ts", old.fencingToken)).toMatchObject({ valid: false, problem: "superseded", currentToken: narrow.fencingToken });
      // A write the newer lease does not overlap has nothing live: the old token is just not held.
      expect(engine.fence("path:src/b.ts", old.fencingToken)).toEqual({ key: "path:src/b.ts", fencingToken: old.fencingToken, valid: false, problem: "not_held" });
      // Re-claiming issues a new token, so the agent's own earlier token goes stale too.
      const again = claim(b, "path:src/a.ts");
      expect(engine.fence("path:src/a.ts", narrow.fencingToken)).toMatchObject({ valid: false, problem: "superseded", currentToken: again.fencingToken });
    });

    it("expired lease: its token stops validating before any sweep", () => {
      const [a, b] = [agent("a"), agent("b")];
      const lease = claim(a, "path:src/", { ttlMs: MIN });
      expect(valid("path:src/a.ts", lease.fencingToken)).toBe(true);
      clock += MIN; // due now: not live
      expect(engine.fence("path:src/a.ts", lease.fencingToken)).toEqual({ key: "path:src/a.ts", fencingToken: lease.fencingToken, valid: false, problem: "not_held" });
      expect(engine.validateFence("path:src/a.ts", lease.fencingToken)).toBe(false);
      // Once someone claims an overlapping key, the lapsed token is superseded.
      const next = claim(b, "path:src/a.ts");
      expect(engine.fence("path:src/a.ts", lease.fencingToken)).toMatchObject({ valid: false, problem: "superseded", currentToken: next.fencingToken });
    });

    it("shared covering leases each fence their holder's writes and say whose they are", () => {
      const [a, b] = [agent("a"), agent("b")];
      const wide = claim(a, "path:src/", { mode: "shared" });
      const narrow = claim(b, "path:src/a.ts", { mode: "shared" });
      expect(engine.fence("path:src/a.ts", wide.fencingToken).lease?.agentId).toBe(a);
      expect(engine.fence("path:src/a.ts", narrow.fencingToken).lease).toMatchObject({ agentId: b, mode: "shared", key: "path:src/a.ts" });
      expect(engine.fence("path:src/b.ts", narrow.fencingToken)).toMatchObject({ valid: false, problem: "not_held", currentToken: wide.fencingToken });
    });

    it("refuses invalid keys and tokens, and writes nothing", () => {
      const a = agent("a");
      const { fencingToken: t } = claim(a, "path:src/");
      const before = engine.ledger().length;
      expect(() => engine.fence("path:src/../x", t)).toThrow(InputError);
      expect(() => engine.fence("path:src/[ab].ts", t)).toThrow(/Invalid path key/);
      expect(() => engine.fence("", t)).toThrow(InputError);
      expect(() => engine.fence("path:src/a.ts", 1.5)).toThrow(InputError);
      expect(() => engine.fence("path:src/a.ts", "1" as unknown as number)).toThrow(InputError);
      engine.fence("path:src/a.ts", t);
      expect(engine.ledger()).toHaveLength(before);
    });
  });
}
