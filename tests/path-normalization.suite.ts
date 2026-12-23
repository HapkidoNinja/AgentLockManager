import { expect, it as vitestIt } from "vitest";
import { CoordinationEngine } from "../src/core/engine";
import type { Store } from "../src/core/store";

/**
 * The engine side of path normalization (docs/issues/037): claims, re-claims, fences, holders,
 * definitions, the merge check and the per-workspace case setting. Shared by every Store:
 * tests/path-normalization.test.ts runs it over MemoryStore and tests/runtime/sql-store.test.ts
 * over SqlStore.
 */
export function pathNormalizationSuite(
  makeStore: () => Store | Promise<Store>,
  run: (fn: () => Promise<void>) => Promise<void> = (fn) => fn(),
): void {
  const MIN = 60_000;
  const NFC = "caf\u00e9";
  const NFD = "cafe\u0301";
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
  };
  const it = (name: string, fn: () => void | Promise<void>) => vitestIt(name, () => run(async () => { await setup(); await fn(); }));
  const agent = (name: string) => engine.registerAgent(name).id;
  const claim = (agentId: string, key: string, mode: "exclusive" | "shared" = "exclusive") => engine.claim({ agentId, key, mode, nonce: nonce() });
  const granted = (agentId: string, key: string, mode: "exclusive" | "shared" = "exclusive") => {
    const r = claim(agentId, key, mode);
    if (r.status !== "granted") throw new Error(`claim of ${key}: ${r.status}`);
    return r.lease;
  };

  it("defaults to case-sensitive", () => {
    expect(engine.settings()).toMatchObject({ pathCase: "sensitive", mergeGate: "off" });
    expect(engine.pathCase).toBe("sensitive");
  });

  it("NFC and NFD spellings of one file conflict, and the lease keeps its spelling", () => {
    const a = agent("a");
    const b = agent("b");
    const lease = granted(a, `path:docs/${NFD}.md`);
    expect(lease.key).toBe(`path:docs/${NFD}.md`);
    const r = claim(b, `path:docs/${NFC}.md`);
    expect(r.status).toBe("conflict");
    expect(claim(b, `path:docs/${NFC}/`).status).toBe("granted"); // a directory 'café', not the file 'café.md'
    expect(engine.holders(`path:docs/${NFC}.md`).map((l) => l.id)).toEqual([lease.id]);
    expect(engine.ledger().find((e) => e.event === "claim_granted")?.key).toBe(`path:docs/${NFD}.md`);
  });

  it("re-claiming under another spelling refreshes the same lease", () => {
    const a = agent("a");
    const first = granted(a, `path:${NFD}/`);
    clock += MIN;
    const again = granted(a, `path:${NFC}/`);
    expect(again.id).toBe(first.id);
    expect(again.key).toBe(`path:${NFD}/`);
    expect(again.fencingToken).toBeGreaterThan(first.fencingToken);
    expect(engine.state().leases).toHaveLength(1);
  });

  it("ranking compares the NFC form", () => {
    const a = agent("a");
    granted(a, "path:f/");
    // NFD 'e\u0301' would sort before 'f' byte for byte; in NFC 'é' (U+00E9) sorts after it.
    expect(claim(a, "path:e\u0301/").status).toBe("granted");
    const b = agent("b");
    granted(b, "path:e\u0301x/");
    expect(claim(b, "path:f2/").status).toBe("rank_violation");
  });

  it("fence accepts a token under any spelling of a covering key", () => {
    const a = agent("a");
    const lease = granted(a, `path:${NFD}/`);
    expect(engine.fence(`path:${NFC}/menu.md`, lease.fencingToken).valid).toBe(true);
    expect(engine.fence(`path:${NFC}/`, lease.fencingToken).valid).toBe(true);
  });

  it("case variants do not conflict in a case-sensitive workspace", () => {
    const a = agent("a");
    const b = agent("b");
    granted(a, "path:src/Api.ts");
    expect(claim(b, "path:src/api.ts").status).toBe("granted");
    expect(engine.checkChange({ agentId: b, paths: ["src/API.ts"] }).ok).toBe(true);
  });

  it("an insensitive workspace compares folded names everywhere", () => {
    expect(engine.setPathCase("insensitive")).toEqual({ status: "updated", pathCase: "insensitive" });
    const a = agent("a");
    const b = agent("b");
    const lease = granted(a, "path:src/Api.ts");
    expect(claim(b, "path:SRC/api.ts").status).toBe("conflict");
    expect(claim(b, "path:src/*.TS").status).toBe("conflict");
    expect(claim(b, "path:Src/").status).toBe("conflict");
    expect(engine.holders("path:src/API.TS").map((l) => l.id)).toEqual([lease.id]);
    expect(engine.fence("path:SRC/API.ts", lease.fencingToken).valid).toBe(true);
    // Re-claiming under a case variant refreshes the lease.
    expect(granted(a, "path:src/api.ts").id).toBe(lease.id);
    // The merge check reads file names the same way, and an exact ALM-Fence key too.
    const change = engine.checkChange({ agentId: b, paths: ["src/API.ts", "docs/x.md"], fences: [] });
    expect(change.ok).toBe(false);
    expect(change.blocking.map((h) => h.paths)).toEqual([["src/API.ts"]]);
    const own = engine.checkChange({ agentId: a, paths: ["SRC/api.ts"], fences: [{ key: "path:SRC/API.TS", fencingToken: engine.state().leases[0].fencingToken }] });
    expect(own.ok).toBe(true);
    expect(own.ownPaths).toBe(1);
    // So do the rules for a missing token and for later grants (docs/issues/129).
    expect(engine.checkChange({ agentId: a, paths: ["SRC/api.ts"] })).toMatchObject({ ok: false, needsToken: [{ path: "SRC/api.ts" }] });
    const released = granted(a, "path:src/Api.ts");
    engine.release(a, released.id);
    const after = () => engine.checkChange({ agentId: a, paths: ["src/API.ts"], fences: [{ key: "path:SRC/API.ts", fencingToken: released.fencingToken }] });
    expect(after().ok).toBe(true);
    engine.release(b, granted(b, "path:SRC/").id);
    expect(after()).toMatchObject({ ok: false, fences: [{ problem: "needs_revalidation" }] });
    // Ranking uses the folded order: 'a/' < 'B/' even though 'B' < 'a' as bytes.
    const c = agent("c");
    granted(c, "path:a/");
    expect(claim(c, "path:B/").status).toBe("granted");
    // And 'Q/' > 'p/', though 'Q' < 'p' as bytes, so this would pass in a sensitive workspace.
    const d = agent("d");
    granted(d, "path:Q/");
    expect(claim(d, "path:p/").status).toBe("rank_violation");
  });

  it("the setting persists in the store and is logged", async () => {
    engine.setPathCase("insensitive");
    const again = new CoordinationEngine(store, () => clock);
    expect(again.pathCase).toBe("insensitive");
    expect(engine.ledger().filter((e) => e.event === "settings_changed").map((e) => e.detail)).toEqual(["pathCase: sensitive -> insensitive"]);
    expect(engine.setPathCase("insensitive").status).toBe("unchanged");
    expect(engine.setPathCase("sensitive")).toEqual({ status: "updated", pathCase: "sensitive" });
  });

  it("refuses an unknown value", () => {
    expect(() => engine.setPathCase("upper")).toThrow(/pathCase/);
    expect(() => engine.setPathCase(undefined)).toThrow(/pathCase/);
    expect(engine.pathCase).toBe("sensitive");
  });

  it("refuses to go insensitive while it would merge other agents' conflicting leases", () => {
    const a = agent("a");
    const b = agent("b");
    granted(a, "path:docs/A.md", "shared");
    granted(b, "path:docs/a.md", "shared"); // shared with shared: no conflict either way
    const la = granted(a, "path:src/Api.ts");
    granted(b, "path:src/api.ts");
    expect(engine.setPathCase("insensitive")).toEqual({
      status: "refused",
      reason: "lease_conflict",
      pathCase: "sensitive",
      keys: ["path:src/Api.ts", "path:src/api.ts"],
    });
    expect(engine.pathCase).toBe("sensitive");
    expect(engine.ledger().some((e) => e.event === "settings_changed")).toBe(false);
    engine.release(a, la.id);
    expect(engine.setPathCase("insensitive").status).toBe("updated");
  });

  it("an expired lease does not hold up the change", () => {
    const a = agent("a");
    const b = agent("b");
    engine.claim({ agentId: a, key: "path:X.md", ttlMs: MIN, nonce: nonce() });
    granted(b, "path:x.md");
    clock += 2 * MIN;
    expect(engine.setPathCase("insensitive").status).toBe("updated");
  });

  it("refuses to go insensitive while two path definitions would become one", () => {
    engine.defineResource({ key: "path:Docs/", rank: 0, modes: ["shared"] });
    engine.defineResource({ key: "path:docs/", rank: 0 });
    expect(engine.setPathCase("insensitive")).toMatchObject({ status: "refused", reason: "definition_conflict", keys: ["path:Docs/", "path:docs/"] });
  });

  it("a definition applies under every spelling of its key", () => {
    engine.defineResource({ key: `path:${NFD}/`, rank: 0, modes: ["shared"] });
    const a = agent("a");
    expect(claim(a, `path:${NFC}/`, "exclusive").status).toBe("mode_not_allowed");
    // Defining it again under the other spelling updates the one definition.
    engine.defineResource({ key: `path:${NFC}/`, rank: 0, modes: ["exclusive"] });
    expect(engine.state().resources.map((r) => [r.key, r.modes])).toEqual([[`path:${NFD}/`, ["exclusive"]]]);
    expect(claim(a, `path:${NFC}/`, "exclusive").status).toBe("granted");
  });

  it("a lease stored before normalization still matches, releases and fences", () => {
    // A row written by an earlier version, straight into the store: an NFD key stored as given.
    const a = agent("a");
    const b = agent("b");
    const old = { id: "legacy", key: `path:docs/${NFD}/`, agentId: a, mode: "exclusive" as const, rank: 0, fencingToken: store.nextFencingToken(), grantedAt: clock, heartbeatAt: clock, ttlMs: 15 * MIN };
    store.transaction(() => store.putLease(old));
    expect(claim(b, `path:docs/${NFC}/menu.md`).status).toBe("conflict");
    expect(engine.validateFence(`path:docs/${NFC}/menu.md`, old.fencingToken)).toBe(true);
    expect(engine.release(a, old.id)).toBe(true);
    expect(claim(b, `path:docs/${NFC}/menu.md`).status).toBe("granted");
  });
}
