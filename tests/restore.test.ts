import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { CoordinationEngine } from "../src/core/engine";
import { verifyStore } from "../src/core/invariants";
import { describeTarget, parseRestoreRequest, RESTORE_WINDOW_MS } from "../src/core/restore";
import { MemoryStore } from "../src/core/store";

// The rules of a point-in-time restore (docs/issues/078) without a runtime. End to end: tests/runtime-operator/restore.test.ts.

const NOW = Date.parse("2026-03-01T12:00:00Z");

describe("restore request", () => {
  it("counts minutesAgo back from the service clock, and takes a moment as milliseconds or ISO with a zone", () => {
    expect(parseRestoreRequest({ minutesAgo: 10, reason: "r" }, NOW)).toEqual({ target: { at: NOW - 600_000 }, reason: "r" });
    expect(parseRestoreRequest({ at: NOW - 90_000, reason: "r" }, NOW)).toEqual({ target: { at: NOW - 90_000 }, reason: "r" });
    expect(parseRestoreRequest({ at: "2026-03-01T12:00:00+02:00", reason: "r" }, NOW)).toEqual({ target: { at: NOW - 7_200_000 }, reason: "r" });
    expect(parseRestoreRequest({ undo: true, reason: "r" }, NOW)).toEqual({ target: { undo: true }, reason: "r" });
    expect(parseRestoreRequest({ resume: true }, NOW)).toEqual({ resume: true });
  });

  it.each([
    [{ at: "2026-03-01T10:00:00", reason: "no zone" }],
    [{ at: NOW, reason: "now" }],
    [{ at: NOW + 1, reason: "future" }],
    [{ at: NOW - RESTORE_WINDOW_MS - 1, reason: "too old" }],
    [{ minutesAgo: "10", reason: "text" }],
    [{ minutesAgo: 10, reason: "two\nlines" }],
    [{ undo: false, reason: "r" }],
    [{}],
  ])("refuses %j", (body) => {
    expect(() => parseRestoreRequest(body, NOW)).toThrow();
  });

  it("names the moment in UTC", () => {
    expect(describeTarget({ at: NOW })).toBe("restored to 2026-03-01T12:00:00.000Z");
  });
});

describe("applyRestore", () => {
  function setup() {
    let t = NOW;
    const store = new MemoryStore();
    const engine = new CoordinationEngine(store, () => t++);
    engine.defineResource({ key: "db", rank: 1 });
    const agent = engine.registerAgent("a");
    return { store, engine, agent };
  }
  const info = { id: "r1", target: { at: NOW }, reason: "says seq 1 to 999" };
  const carry = { fence: 40, ledgerSeq: 90, revokedTokens: [], revokedAgents: [], unreadable: 0 };

  it("continues tokens and sequence numbers above the floors, ends leases, and leaves a ledger the verifier accepts", () => {
    const { store, engine, agent } = setup();
    engine.claim({ agentId: agent.id, key: "db", nonce: "n" });
    expect(engine.applyRestore(carry, info, { role: "operator" })).toEqual({ leasesEnded: 1, fence: 40 });
    expect(store.allLeases()).toEqual([]);
    const next = engine.claim({ agentId: agent.id, key: "db", nonce: "n" });
    expect(next).toMatchObject({ status: "granted", lease: { fencingToken: 41 } });
    expect(store.readLedger().find((e) => e.event === "workspace_restored")!.seq).toBe(91);
    expect(verifyStore(store, NOW + 1000)).toMatchObject({ ok: true });
  });

  it("never lowers a counter that is already higher", () => {
    const { store, engine, agent } = setup();
    for (let i = 0; i < 50; i++) store.nextFencingToken();
    engine.applyRestore(carry, info, { role: "operator" });
    expect(engine.claim({ agentId: agent.id, key: "db", nonce: "n" })).toMatchObject({ lease: { fencingToken: 51 } });
  });

  it("a reason cannot explain a ledger gap away", () => {
    const { store, engine } = setup();
    engine.applyRestore({ ...carry, ledgerSeq: 0 }, info, { role: "operator" });
    store.raiseLedgerFloor(200);
    engine.registerAgent("b");
    expect(verifyStore(store, NOW + 1000).violations.some((v) => v.invariant === "ledger_gap")).toBe(true);
  });
});

describe("runbooks", () => {
  const dir = "docs/runbooks";
  const text = (f: string) => readFileSync(`${dir}/${f}`, "utf8");

  it("exist for restore, secret rotation, suspension, agent revocation and deploying", () => {
    expect(readdirSync(dir).sort()).toEqual(["README.md", "agent-revocation.md", "deploy.md", "restore.md", "secret-rotation.md", "tenant-suspension.md"]);
  });

  it("deploy production only with the flags that keep its environment and dashboard variables", () => {
    for (const f of readdirSync(dir)) {
      for (const line of text(f).split("\n").filter((l) => /wrangler deploy\b/.test(l) && !/--dry-run|--env staging/.test(l))) {
        expect(line, f).toContain('npx wrangler deploy --env="" --keep-vars');
      }
    }
  });
});
