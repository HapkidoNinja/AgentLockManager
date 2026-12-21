import { expect, it as vitestIt } from "vitest";
import { compareOrder, CoordinationEngine, MAX_BATCH_KEYS } from "../src/core/engine";
import { InputError } from "../src/core/limits";
import type { Store } from "../src/core/store";
import type { BatchClaimResult, ClaimResult, Lease } from "../src/core/types";

/**
 * Batch claims and the key order (docs/issues/096), shared by every Store implementation:
 * tests/engine.test.ts runs it over MemoryStore, tests/runtime/sql-store.test.ts over SqlStore
 * in the Workers runtime.
 */
export function batchClaimSuite(
  makeStore: () => Store | Promise<Store>,
  run: (fn: () => Promise<void>) => Promise<void> = (fn) => fn(),
): void {
  const MIN = 60_000;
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
    engine.defineResource({ key: "migrations", rank: 10 });
    engine.defineResource({ key: "db:schema", rank: 20 });
    engine.defineResource({ key: "deploy:prod", rank: 30, modes: ["exclusive"] });
  };
  const it = (name: string, fn: () => void | Promise<void>) => vitestIt(name, () => run(async () => { await setup(); await fn(); }));

  const agent = (name: string) => engine.registerAgent(name).id;
  const insensitive = () => expect(engine.updateSettings({ pathCase: "insensitive" }).status).toBe("updated");
  const batch = (agentId: string, keys: string[], extra: Partial<{ mode: "exclusive" | "shared"; ttlMs: number; purpose: string; nonce: string }> = {}) =>
    engine.claimBatch({ agentId, keys, nonce: nonce(), ...extra });
  const claim = (agentId: string, key: string, extra: Partial<{ mode: "exclusive" | "shared" }> = {}) => engine.claim({ agentId, key, nonce: nonce(), ...extra });
  const leases = (r: BatchClaimResult): Lease[] => {
    expect(r.status).toBe("granted");
    return (r as Extract<BatchClaimResult, { status: "granted" }>).leases;
  };
  const lease = (r: ClaimResult): Lease => {
    expect(r.status).toBe("granted");
    return (r as Extract<ClaimResult, { status: "granted" }>).lease;
  };
  const held = (agentId: string) => engine.state().leases.filter((l) => l.agentId === agentId);
  const events = () => engine.ledger(0, 10_000);
  const releaseAll = (agentId: string) => held(agentId).forEach((l) => engine.release(agentId, l.id));

  // The dogfood set from issue 096, and its acquisition order in each path case.
  const DOGFOOD = ["path:README.md", "path:docs/design.md", "path:tests/runtime/x", "path:tests/runtime-operator/y", "path:src/index.ts"];
  const INSENSITIVE_ORDER = ["path:docs/design.md", "path:README.md", "path:src/index.ts", "path:tests/runtime/x", "path:tests/runtime-operator/y"];
  const SENSITIVE_ORDER = ["path:README.md", "path:docs/design.md", "path:src/index.ts", "path:tests/runtime/x", "path:tests/runtime-operator/y"];

  function permutations<T>(xs: T[]): T[][] {
    if (xs.length <= 1) return [xs];
    return xs.flatMap((x, i) => permutations([...xs.slice(0, i), ...xs.slice(i + 1)]).map((rest) => [x, ...rest]));
  }

  it("grants the dogfood set in every one of its 120 orders, without rank_violation (insensitive workspace)", () => {
    insensitive();
    const a = agent("east");
    const orders = permutations(DOGFOOD);
    expect(orders).toHaveLength(120);
    for (const keys of orders) {
      const granted = leases(batch(a, keys));
      expect(granted.map((l) => l.key)).toEqual(INSENSITIVE_ORDER);
      releaseAll(a);
    }
    expect(events().filter((e) => e.event === "claim_denied")).toEqual([]);
    expect(events().filter((e) => e.event === "claim_granted")).toHaveLength(120 * 5);
  });

  it("orders by the workspace's path case: case-sensitive puts README.md first", () => {
    const a = agent("east");
    expect(leases(batch(a, [...DOGFOOD].reverse())).map((l) => l.key)).toEqual(SENSITIVE_ORDER);
  });

  it("each key gets its own lease, fencing token and claim_granted row, in acquisition order", () => {
    insensitive();
    const a = agent("east");
    const before = events().length;
    const granted = leases(batch(a, DOGFOOD, { purpose: "east #96 batch claim", ttlMs: 2 * MIN }));
    const tokens = granted.map((l) => l.fencingToken);
    expect(tokens).toEqual([...tokens].sort((x, y) => x - y));
    expect(new Set(tokens).size).toBe(5);
    expect(new Set(granted.map((l) => l.id)).size).toBe(5);
    for (const l of granted) expect(l).toMatchObject({ agentId: a, mode: "exclusive", rank: 0, ttlMs: 2 * MIN, purpose: "east #96 batch claim", grantedAt: clock });
    const rows = events().slice(before);
    expect(rows.map((e) => [e.event, e.key, e.fencingToken])).toEqual(granted.map((l) => ["claim_granted", l.key, l.fencingToken]));
    expect(held(a).map((l) => l.key).sort()).toEqual([...DOGFOOD].sort());
  });

  it("the plain string sort of the dogfood set fails one key at a time, naming the key that should have come first", () => {
    insensitive();
    const a = agent("east");
    const plain = [...DOGFOOD].sort(); // README.md first, tests/runtime-operator/ before tests/runtime/
    expect(plain).toEqual(["path:README.md", "path:docs/design.md", "path:src/index.ts", "path:tests/runtime-operator/y", "path:tests/runtime/x"]);
    lease(claim(a, plain[0]));
    const r = claim(a, plain[1]);
    expect(r).toMatchObject({ status: "rank_violation", requested: { key: "path:docs/design.md" }, highestHeld: { key: "path:README.md" } });
    expect((r as { message: string }).message).toMatch(/^path:docs\/design\.md should have come first: it sorts before path:README\.md, which you hold\./);
    expect((r as { message: string }).message).toMatch(/batch claim/);
    releaseAll(a);
    // The other trap: tests/runtime-operator/ sorts after tests/runtime/, segment by segment.
    lease(claim(a, "path:tests/runtime-operator/y"));
    expect((claim(a, "path:tests/runtime/x") as { message: string }).message).toMatch(/^path:tests\/runtime\/x should have come first: it sorts before path:tests\/runtime-operator\/y/);
  });

  it("a rank_violation on overlapping keys says they overlap, not that one should come first", () => {
    const a = agent("east");
    lease(claim(a, "path:src/"));
    const r = claim(a, "path:src/a.ts");
    expect(r).toMatchObject({ status: "rank_violation", highestHeld: { key: "path:src/" } });
    expect((r as { message: string }).message).toMatch(/^path:src\/a\.ts overlaps path:src\/, which you hold/);
    // The ledger row keeps its form, which the dashboard and the demo read.
    expect(events().at(-1)).toMatchObject({ event: "claim_denied", key: "path:src/a.ts", detail: "rank_violation: holds path:src/@0" });
  });

  it("one conflicting key means nothing is held, and the reply names the holder", () => {
    insensitive();
    const west = agent("west");
    const east = agent("east");
    const blocker = lease(claim(west, "path:tests/runtime-operator/y")); // last in the order: every other key was granted first, then rolled back
    const before = events().length;
    const r = batch(east, DOGFOOD);
    expect(r).toMatchObject({
      status: "conflict",
      failedKey: "path:tests/runtime-operator/y",
      order: INSENSITIVE_ORDER,
      holders: [{ agentId: west, key: "path:tests/runtime-operator/y", mode: "exclusive" }],
    });
    expect(held(east)).toEqual([]);
    const rows = events().slice(before);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ event: "claim_denied", agentId: east, key: "path:tests/runtime-operator/y" });
    expect(rows[0].detail).toBe("conflict; batch of 5: nothing granted");
    // The rolled-back grants used no fencing tokens: the next grant follows the blocker's.
    expect(lease(claim(east, "path:docs/design.md")).fencingToken).toBe(blocker.fencingToken + 1);
  });

  it("a conflict on the first key, or on a key overlapping a directory lease, is refused the same way", () => {
    const west = agent("west");
    const east = agent("east");
    lease(claim(west, "path:docs/"));
    const r = batch(east, ["path:src/index.ts", "path:docs/design.md"]);
    expect(r).toMatchObject({ status: "conflict", failedKey: "path:docs/design.md", holders: [{ agentId: west, key: "path:docs/" }] });
    expect(held(east)).toEqual([]);
  });

  it("keys already held are refreshed, as a single claim would, and stay the same lease", () => {
    insensitive();
    const a = agent("east");
    const first = lease(claim(a, "path:docs/design.md", { mode: "shared" }));
    clock += MIN;
    const granted = leases(batch(a, DOGFOOD));
    const again = granted.find((l) => l.key === "path:docs/design.md")!;
    expect(again.id).toBe(first.id);
    expect(again.mode).toBe("exclusive");
    expect(again.fencingToken).toBeGreaterThan(first.fencingToken);
    expect(held(a)).toHaveLength(5);
    expect(events().filter((e) => e.event === "upgrade")).toHaveLength(1);
  });

  it("a refused batch leaves leases the agent already held exactly as they were", () => {
    insensitive();
    const west = agent("west");
    const east = agent("east");
    const mine = lease(claim(east, "path:docs/design.md"));
    lease(claim(west, "path:src/index.ts"));
    clock += MIN;
    const r = batch(east, ["path:src/index.ts", "path:docs/design.md", "path:README.md"]);
    expect(r).toMatchObject({ status: "conflict", failedKey: "path:src/index.ts", holders: [{ agentId: west }] });
    expect(held(east)).toEqual([mine]); // not refreshed: same token, same heartbeat
  });

  it("everything already held must sort before the batch: otherwise rank_violation, nothing granted", () => {
    insensitive();
    const a = agent("east");
    const mine = lease(claim(a, "path:src/index.ts"));
    const r = batch(a, ["path:src/index.ts", "path:README.md", "path:tests/runtime/x"]);
    expect(r).toMatchObject({ status: "rank_violation", failedKey: "path:README.md", requested: { key: "path:README.md" }, highestHeld: { key: "path:src/index.ts" } });
    expect((r as { message: string }).message).toMatch(/^path:README\.md should have come first/);
    expect(held(a)).toEqual([mine]);
    expect(events().at(-1)!.detail).toBe("rank_violation: holds path:src/index.ts@0; batch of 3: nothing granted");
    // Holding only keys that sort before the batch is fine.
    expect(leases(batch(a, ["path:tests/runtime/x", "path:tests/runtime-operator/y"])).map((l) => l.key)).toEqual(["path:tests/runtime/x", "path:tests/runtime-operator/y"]);
  });

  it("overlapping keys in one batch are refused with rank_violation, nothing held", () => {
    const a = agent("east");
    const r = batch(a, ["path:src/a.ts", "path:src/"]);
    expect(r).toMatchObject({ status: "rank_violation", failedKey: "path:src/a.ts", highestHeld: { key: "path:src/" } });
    expect(held(a)).toEqual([]);
  });

  it("orders named resources by rank, before or after the path block", () => {
    const a = agent("east");
    const granted = leases(batch(a, ["deploy:prod", "path:x", "db:schema", "migrations"]));
    expect(granted.map((l) => l.key)).toEqual(["path:x", "migrations", "db:schema", "deploy:prod"]);
  });

  it("unknown and invalid keys are refused before anything is granted", () => {
    const a = agent("east");
    expect(batch(a, ["migrations", "nope"])).toMatchObject({ status: "unknown_resource", key: "nope", failedKey: "nope", order: ["migrations"] });
    expect(batch(a, ["migrations", "alm:escalation"])).toMatchObject({ status: "invalid_key", failedKey: "alm:escalation" });
    expect(batch(a, ["migrations", "path:../x"])).toMatchObject({ status: "invalid_key", failedKey: "path:../x" });
    expect(batch(a, ["migrations", "deploy:prod"], { mode: "shared" })).toMatchObject({ status: "mode_not_allowed", failedKey: "deploy:prod" });
    expect(held(a)).toEqual([]);
    expect(events().filter((e) => e.event === "claim_granted")).toEqual([]);
  });

  it("a key given twice, or in another spelling, is claimed once", () => {
    insensitive();
    const a = agent("east");
    const granted = leases(batch(a, ["path:README.md", "path:readme.md", "path:README.md", "migrations"]));
    expect(granted.map((l) => l.key)).toEqual(["path:README.md", "migrations"]);
  });

  it("is idempotent by nonce, granted or refused", () => {
    const west = agent("west");
    const east = agent("east");
    const ok = batch(east, ["migrations", "db:schema"], { nonce: "same" });
    const rows = events().length;
    expect(engine.claimBatch({ agentId: east, keys: ["migrations", "db:schema"], nonce: "same" })).toEqual(ok);
    expect(events().length).toBe(rows);
    releaseAll(east);
    lease(claim(west, "db:schema"));
    const refused = batch(east, ["migrations", "db:schema"], { nonce: "other" });
    expect(refused.status).toBe("conflict");
    const after = events().length;
    expect(engine.claimBatch({ agentId: east, keys: ["migrations", "db:schema"], nonce: "other" })).toEqual(refused);
    expect(events().length).toBe(after);
  });

  it("shared batches coexist; an exclusive one waits for them", () => {
    const a = agent("a");
    const b = agent("b");
    leases(batch(a, ["path:docs/", "migrations"], { mode: "shared" }));
    leases(batch(b, ["migrations", "path:docs/a.md"], { mode: "shared" }));
    expect(batch(agent("c"), ["migrations"])).toMatchObject({ status: "conflict", holders: [{ agentId: a }, { agentId: b }] });
  });

  it("a pending escalation stops a batch from an agent holding nothing", () => {
    const e = agent("escalator");
    const a = agent("a");
    const b = agent("b");
    lease(claim(b, "deploy:prod"));
    expect(engine.escalate({ agentId: e, reason: "drop legacy tables", nonce: nonce() }).status).toBe("pending");
    expect(batch(a, ["migrations", "db:schema"])).toMatchObject({ status: "escalated", failedKey: "migrations" });
    expect(held(a)).toEqual([]);
  });

  it("refuses a malformed batch before the transaction: nothing reaches the ledger", () => {
    const a = agent("east");
    const rows = events().length;
    for (const keys of [[], "migrations", [1], ["ok", "bad\nkey"], Array.from({ length: MAX_BATCH_KEYS + 1 }, (_, i) => `k${i}`)]) {
      expect(() => engine.claimBatch({ agentId: a, keys: keys as string[], nonce: nonce() })).toThrow(InputError);
    }
    expect(events().length).toBe(rows);
    expect(engine.claimBatch({ agentId: "ghost", keys: ["migrations"], nonce: nonce() })).toEqual({ status: "unknown_agent", agentId: "ghost" });
  });

  it("sortKeys returns the order the ranked check uses, without claiming", () => {
    insensitive();
    const r = engine.sortKeys([...DOGFOOD, "db:schema", "nope", "path:readme.md", "migrations"]);
    expect(r.order).toEqual([...INSENSITIVE_ORDER.map((key) => ({ key, rank: 0 })), { key: "migrations", rank: 10 }, { key: "db:schema", rank: 20 }]);
    expect(r.invalid).toEqual([{ key: "nope", status: "unknown_resource" }]);
    // The same comparator: sorting with compareOrder under the workspace's path options agrees.
    const bySort = [...r.order].sort((x, y) => compareOrder(x, y, engine.pathOptions()));
    expect(bySort).toEqual(r.order);
    expect(engine.state().leases).toEqual([]);
    expect(() => engine.sortKeys([])).toThrow(InputError);
  });
}
