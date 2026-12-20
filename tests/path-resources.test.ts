import { beforeEach, describe, expect, it } from "vitest";
import { CoordinationEngine, compareOrder } from "../src/core/engine";
import { MemoryStore } from "../src/core/store";
import type { ClaimResult, EngineConfig, LeaseMode } from "../src/core/types";

const MIN = 60_000;

let clock = 0;
let ids = 0;
let n = 0;
let engine: CoordinationEngine;
const nonce = () => `n${++n}`;

function makeEngine(config: Partial<EngineConfig> = {}) {
  clock = 1_000_000;
  ids = 0;
  engine = new CoordinationEngine(new MemoryStore(), () => clock, () => `id${++ids}`, {
    heartbeatIntervalMs: MIN,
    staleFactor: 3,
    defaultTtlMs: 15 * MIN,
    ...config,
  });
  engine.defineResource({ key: "migrations", rank: 10 });
  engine.defineResource({ key: "deploy:prod", rank: 30, modes: ["exclusive"] });
}

beforeEach(() => makeEngine());

const agent = (name: string) => engine.registerAgent(name).id;
const claim = (agentId: string, key: string, mode: LeaseMode = "exclusive", ttlMs?: number): ClaimResult =>
  engine.claim({ agentId, key, mode, ttlMs, nonce: nonce() });

describe("implicit path resources", () => {
  it("can be claimed without being defined, at config.pathRank", () => {
    const a = agent("a");
    const r = claim(a, "path:src/api/user.ts");
    expect(r.status).toBe("granted");
    if (r.status === "granted") expect(r.lease.rank).toBe(engine.config.pathRank);
    expect(engine.state().resources.map((s) => s.key)).not.toContain("path:src/api/user.ts");
  });

  it("refuses malformed path keys with a reason, without granting or throwing", () => {
    const a = agent("a");
    const r = claim(a, "path:src/../secrets/");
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
    expect(claim(agent("a"), "src/a.ts").status).toBe("unknown_resource");
  });
});

describe("prefix overlap", () => {
  it("a directory lease blocks claims beneath it", () => {
    const [a, b] = [agent("a"), agent("b")];
    expect(claim(a, "path:src/api/").status).toBe("granted");
    const r = claim(b, "path:src/api/user.ts");
    expect(r.status).toBe("conflict");
    if (r.status === "conflict") expect(r.holders).toEqual([expect.objectContaining({ agentId: a, key: "path:src/api/" })]);
    expect(claim(b, "path:src/api/v2/deep/x.ts").status).toBe("conflict");
  });

  it("a lease beneath a directory blocks claiming the directory", () => {
    const [a, b] = [agent("a"), agent("b")];
    expect(claim(a, "path:src/api/user.ts").status).toBe("granted");
    const r = claim(b, "path:src/api/");
    expect(r.status).toBe("conflict");
    if (r.status === "conflict") expect(r.holders[0].key).toBe("path:src/api/user.ts");
    expect(claim(b, "path:src/").status).toBe("conflict");
    expect(claim(b, "path:**").status).toBe("conflict");
  });

  it("siblings and look-alike names do not conflict", () => {
    const [a, b] = [agent("a"), agent("b")];
    expect(claim(a, "path:src/").status).toBe("granted");
    expect(claim(b, "path:src-old/x.ts").status).toBe("granted");
    expect(claim(b, "path:srcs/").status).toBe("granted");
    const [c, d] = [agent("c"), agent("d")];
    expect(claim(c, "path:lib/a.ts").status).toBe("granted");
    expect(claim(d, "path:lib/a.ts.bak").status).toBe("granted");
  });

  it("a key without a trailing slash is one path, not the directory's contents", () => {
    const [a, b, c] = [agent("a"), agent("b"), agent("c")];
    expect(claim(a, "path:src/api").status).toBe("granted");
    expect(claim(b, "path:src/api/user.ts").status).toBe("granted");
    // The directory key covers the entry itself, so it does meet the plain key.
    expect(claim(c, "path:src/api/").status).toBe("conflict");
  });

  it("a lapsed lease stops blocking overlapping claims", () => {
    const [a, b] = [agent("a"), agent("b")];
    claim(a, "path:src/", "exclusive", 5 * MIN);
    clock += 6 * MIN;
    expect(claim(b, "path:src/a.ts").status).toBe("granted");
  });

  it("releasing the directory frees what is beneath it", () => {
    const [a, b] = [agent("a"), agent("b")];
    const r = claim(a, "path:src/");
    if (r.status !== "granted") throw new Error("expected grant");
    expect(claim(b, "path:src/a.ts").status).toBe("conflict");
    engine.release(a, r.lease.id);
    expect(claim(b, "path:src/a.ts").status).toBe("granted");
  });
});

describe("shared and exclusive across overlapping paths", () => {
  const cases: [LeaseMode, LeaseMode, "granted" | "conflict"][] = [
    ["shared", "shared", "granted"],
    ["shared", "exclusive", "conflict"],
    ["exclusive", "shared", "conflict"],
    ["exclusive", "exclusive", "conflict"],
  ];

  it.each(cases)("held %s on the directory, then %s beneath it -> %s", (outer, inner, expected) => {
    const [a, b] = [agent("a"), agent("b")];
    expect(claim(a, "path:src/", outer).status).toBe("granted");
    expect(claim(b, "path:src/a.ts", inner).status).toBe(expected);
  });

  it.each(cases)("held %s beneath, then %s on the directory -> %s", (inner, outer, expected) => {
    const [a, b] = [agent("a"), agent("b")];
    expect(claim(a, "path:src/a.ts", inner).status).toBe("granted");
    expect(claim(b, "path:src/", outer).status).toBe(expected);
  });

  it("reports only the holders whose mode conflicts", () => {
    const [a, b, c] = [agent("a"), agent("b"), agent("c")];
    claim(a, "path:src/", "shared");
    claim(b, "path:src/a.ts", "shared");
    expect(claim(c, "path:src/a.ts", "shared").status).toBe("granted");
    const r = claim(agent("d"), "path:src/a.ts", "exclusive");
    expect(r.status).toBe("conflict");
    if (r.status === "conflict") expect(r.holders.map((h) => h.agentId).sort()).toEqual([a, b, c].sort());
  });
});

describe("glob overlap", () => {
  it("a glob blocks the files it matches and nothing else", () => {
    const [a, b] = [agent("a"), agent("b")];
    expect(claim(a, "path:src/**/*.test.ts").status).toBe("granted");
    expect(claim(b, "path:src/api/user.test.ts").status).toBe("conflict");
    expect(claim(b, "path:src/user.test.ts").status).toBe("conflict");
    expect(claim(b, "path:src/api/user.ts").status).toBe("granted");
  });

  it("a held file blocks a glob that matches it", () => {
    const [a, b] = [agent("a"), agent("b")];
    expect(claim(a, "path:src/api/user.test.ts").status).toBe("granted");
    expect(claim(b, "path:src/**/*.test.ts").status).toBe("conflict");
    expect(claim(b, "path:src/**/*.js").status).toBe("granted");
  });

  it("a glob and a directory that could share a file conflict", () => {
    const [a, b] = [agent("a"), agent("b")];
    expect(claim(a, "path:src/api/").status).toBe("granted");
    expect(claim(b, "path:src/**/*.test.ts").status).toBe("conflict");
    expect(claim(b, "path:lib/**/*.test.ts").status).toBe("granted");
  });

  it("shared globs coexist; exclusive meets shared as a conflict", () => {
    const [a, b, c] = [agent("a"), agent("b"), agent("c")];
    expect(claim(a, "path:**/*.md", "shared").status).toBe("granted");
    expect(claim(b, "path:docs/*.md", "shared").status).toBe("granted");
    expect(claim(c, "path:docs/intro.md", "exclusive").status).toBe("conflict");
  });
});

describe("ranking of path resources", () => {
  it("allows path claims in segment order and refuses going back", () => {
    const a = agent("a");
    expect(claim(a, "path:docs/a.md").status).toBe("granted");
    expect(claim(a, "path:src/a.ts").status).toBe("granted");
    expect(claim(a, "path:src/b.ts").status).toBe("granted");
    expect(claim(a, "path:src-old/").status).toBe("granted");
    const r = claim(a, "path:lib/x.ts");
    expect(r.status).toBe("rank_violation");
    if (r.status === "rank_violation") expect(r.highestHeld.key).toBe("path:src-old/");
  });

  it("a directory is followed by its sibling, not its contents", () => {
    // src/ spans all of src/, so src-old/ comes after it and src/a.ts cannot.
    const a = agent("a");
    expect(claim(a, "path:src/").status).toBe("granted");
    expect(claim(a, "path:src/a.ts").status).toBe("rank_violation");
    expect(claim(a, "path:src-old/").status).toBe("granted");
  });

  it("refuses claiming a directory over a file already held inside it", () => {
    const a = agent("a");
    expect(claim(a, "path:src/a.ts").status).toBe("granted");
    expect(claim(a, "path:src/").status).toBe("rank_violation");
  });

  it("gives a glob the span of its literal prefix", () => {
    const a = agent("a");
    expect(claim(a, "path:src/**/*.test.ts").status).toBe("granted");
    // Disjoint in fact, but inside the glob's span: another agent's src/ lease could
    // otherwise sit between the two and close a cycle.
    expect(claim(a, "path:src/zzz.ts").status).toBe("rank_violation");
    expect(claim(a, "path:test/").status).toBe("granted");
  });

  it("makes the nested two-agent deadlock impossible", () => {
    // Depth-then-key ranking would allow this cycle: a holds a/, b holds b/,
    // a waits for b/c (depth 2), b waits for a/x (depth 2).
    const [a, b] = [agent("a"), agent("b")];
    expect(claim(a, "path:a/").status).toBe("granted");
    expect(claim(b, "path:b/").status).toBe("granted");
    expect(claim(a, "path:b/c").status).toBe("conflict"); // a waits on b, legitimately
    expect(claim(b, "path:a/x").status).toBe("rank_violation"); // b may not wait on a
  });

  it("never lets two agents wait on each other over overlapping shared leases", () => {
    const [a, b] = [agent("a"), agent("b")];
    expect(claim(a, "path:src/", "shared").status).toBe("granted");
    expect(claim(b, "path:src/", "shared").status).toBe("granted");
    // Upgrading part of a shared directory would let each wait on the other's share.
    expect(claim(a, "path:src/a.ts", "exclusive").status).toBe("rank_violation");
    expect(claim(b, "path:src/b.ts", "exclusive").status).toBe("rank_violation");
  });

  it("claiming keys sorted by compareOrder always passes the ranking check", () => {
    const a = agent("a");
    const keys = ["path:src/b.ts", "deploy:prod", "path:docs/", "path:src-old/x", "migrations", "path:src/a/z.ts"];
    const rank = (key: string) => (key.startsWith("path:") ? engine.config.pathRank : key === "migrations" ? 10 : 30);
    const sorted = [...keys].sort((x, y) => compareOrder({ key: x, rank: rank(x) }, { key: y, rank: rank(y) }));
    for (const key of sorted) expect(claim(a, key).status, key).toBe("granted");
  });

  it("re-claiming a held path key refreshes it", () => {
    const a = agent("a");
    const first = claim(a, "path:src/");
    const again = claim(a, "path:src/");
    if (first.status !== "granted" || again.status !== "granted") throw new Error("expected grants");
    expect(again.lease.id).toBe(first.lease.id);
    expect(again.lease.fencingToken).toBeGreaterThan(first.lease.fencingToken);
  });
});

describe("path rank among other resources", () => {
  it("places every path resource at pathRank (default 0, before migrations)", () => {
    const a = agent("a");
    expect(claim(a, "migrations").status).toBe("granted");
    const r = claim(a, "path:src/a.ts");
    expect(r.status).toBe("rank_violation");
    if (r.status === "rank_violation") expect(r.requested.rank).toBe(0);
  });

  it("follows a configured pathRank", () => {
    makeEngine({ pathRank: 20 });
    const a = agent("a");
    expect(claim(a, "migrations").status).toBe("granted"); // 10
    expect(claim(a, "path:src/a.ts").status).toBe("granted"); // 20
    expect(claim(a, "deploy:prod").status).toBe("granted"); // 30
    expect(claim(a, "path:src/b.ts").status).toBe("rank_violation");
  });
});

describe("defining path resources", () => {
  it("lets a definition restrict modes, at pathRank", () => {
    const spec = engine.defineResource({ key: "path:infra/", rank: engine.config.pathRank, modes: ["exclusive"] });
    expect(spec.rank).toBe(engine.config.pathRank);
    const a = agent("a");
    expect(claim(a, "path:infra/", "shared").status).toBe("mode_not_allowed");
    expect(claim(a, "path:infra/", "exclusive").status).toBe("granted");
  });

  it("refuses a different rank or a malformed key", () => {
    expect(() => engine.defineResource({ key: "path:infra/", rank: 99 })).toThrow(/rank 0/);
    expect(() => engine.defineResource({ key: "path:../infra", rank: 0 })).toThrow(/Invalid path key/);
  });
});
