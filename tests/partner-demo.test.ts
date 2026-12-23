import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { auditRows, formatUsage, keyStats, parseDemoArgs, recovery, refusalCounts, resourceKey, STAGING_KEY, usage } from "../examples/partner-demo/lib";
import { removeFolder } from "../examples/partner-demo/local-service";
import { parseWrite, Staging } from "../examples/partner-demo/staging";
import type { LedgerEvent } from "../src/core/types";

// The partner demo's checks (docs/partner-demo.md). They must be able to fail: a demo that always says PASS proves nothing.

let seq = 0;
const row = (event: LedgerEvent["event"], agentId: string, leaseId?: string, fencingToken?: number, key = "db"): LedgerEvent => ({ seq: ++seq, ts: seq, event, agentId, key, leaseId, fencingToken });

describe("partner demo checks", () => {
  it("counts a clean run", () => {
    const events = [row("claim_granted", "a", "l1", 1), row("claim_denied", "b"), row("release", "a", "l1", 1), row("claim_granted", "b", "l2", 2), row("expire", "b", "l2", 2), row("claim_granted", "c", "l9", 1, "other")];
    expect(keyStats(events, "db")).toEqual({ granted: 2, refused: 1, released: 1, expired: 1, overlaps: 0, tokensRise: true });
  });

  it("notices two holders at once, and a token that does not rise", () => {
    expect(keyStats([row("claim_granted", "a", "l1", 1), row("claim_granted", "b", "l2", 2)], "db").overlaps).toBe(1);
    expect(keyStats([row("claim_granted", "a", "l1", 2), row("release", "a", "l1", 2), row("claim_granted", "b", "l2", 2)], "db").tokensRise).toBe(false);
  });

  it("finds a recovery only when the lease expired and the key was granted again", () => {
    const grant = row("claim_granted", "a", "l1", 1);
    const expire = row("expire", "a", "l1", 1);
    const regrant = row("claim_granted", "b", "l2", 2);
    expect(recovery([grant, expire, regrant], "l1")).toEqual({ expire, regrant });
    expect(recovery([grant, expire], "l1")).toBeUndefined();
    expect(recovery([grant, row("release", "a", "l1", 1), regrant], "l1")).toBeUndefined();
  });

  it("parses its options and refuses others", () => {
    expect(parseDemoArgs([])).toEqual({ present: false, live: false });
    expect(parseDemoArgs(["--present", "--port", "9000"])).toEqual({ present: true, live: false, port: 9000 });
    expect(() => parseDemoArgs(["--port", "x"])).toThrow("--port");
    expect(() => parseDemoArgs(["--live"])).toThrow("--present");
    expect(() => parseDemoArgs(["--url", "https://example.com"])).toThrow("Unknown option");
  });

  it("tells ownership and refused writes as one timeline, and a waiting agent once", () => {
    const names = { a: "Agent A", b: "Agent B" };
    const t0 = seq;
    const ledger = [
      row("claim_granted", "a", "l1", 41, STAGING_KEY),
      row("claim_denied", "b", undefined, undefined, STAGING_KEY),
      row("claim_denied", "b", undefined, undefined, STAGING_KEY),
      row("expire", "a", "l1", 41, STAGING_KEY),
      row("claim_granted", "b", "l2", 42, STAGING_KEY),
    ];
    const rows = auditRows(ledger, [{ ts: t0 + 9, agent: "Agent A", release: "r", component: "api", token: 41, accepted: false, newest: 42 }], names);
    expect(rows.map((r) => [r.agent, r.token, r.kind])).toEqual([["Agent A", 41, "owner"], ["Agent B", undefined, "info"], ["Agent A", 41, "owner"], ["Agent B", 42, "owner"], ["Agent A", 41, "refused"]]);
    expect(rows[4].text).toContain("Token 41 was superseded by 42");
  });

  it("makes a key from a partner's answer", () => {
    expect(resourceKey(" Our GPU cluster! ")).toBe("shared:our-gpu-cluster");
    expect(resourceKey("??")).toBeUndefined();
  });

  it("counts a ledger without naming anything in it", () => {
    const events = [row("claim_granted", "a", "l1", 1, "path:src/secret.ts"), row("claim_granted", "b", "l2", 2, "deploy:staging"), row("claim_denied", "a", undefined, undefined, "deploy:staging")];
    const u = usage(events);
    expect(u).toMatchObject({ agents: 2, paths: 1, named: { deploy: 1 }, counts: { claim_granted: 2, claim_denied: 1 }, pruned: false });
    expect(formatUsage(u).join("\n")).not.toContain("secret.ts");
    expect(refusalCounts([{ confidence: "verified" }, { confidence: "unverified" }])).toBe("2 (1 verified by ALM)");
    expect(refusalCounts([])).toBe("0");
    expect(formatUsage(usage([]))).toEqual(["The ledger is empty."]);
  });
});

describe("the demo's staging environment", () => {
  let staging: Staging;
  beforeEach(() => void (staging = new Staging(":memory:")));
  afterEach(() => staging.close());
  const write = (token: number | undefined, release: string, component: "database" | "api" | "web" = "api") => staging.apply({ agent: "x", release, component, token });

  it("lets the holder write several times, then refuses it once a newer token has written", () => {
    expect(write(41, "a", "database").accepted).toBe(true);
    expect(write(41, "a").accepted).toBe(true);
    expect(write(42, "b").accepted).toBe(true);
    expect(write(41, "a", "web")).toMatchObject({ accepted: false, token: 41, newest: 42 });
    expect(staging.components()).toEqual({ database: "a", api: "b", web: "none" });
    expect(staging.log().map((e) => e.accepted)).toEqual([true, true, true, false]);
  });

  it("refuses a write without a token, unless the demo switched enforcement off", () => {
    expect(write(undefined, "a").accepted).toBe(false);
    staging.reset(false);
    expect(write(undefined, "a").accepted).toBe(true);
  });

  it("accepts only well-formed writes", () => {
    const ok = { agent: "x", release: "r", component: "api", token: 3 };
    expect(parseWrite(ok)).toEqual(ok);
    for (const bad of [null, "x", { ...ok, component: "prod" }, { ...ok, token: "3" }, { ...ok, token: 0 }, { ...ok, agent: "" }]) expect(parseWrite(bad)).toBeUndefined();
  });
});

describe("the demo's cleanup", () => {
  const locked = () => Promise.reject(Object.assign(new Error("Permission denied"), { code: "EPERM" }));
  afterEach(() => vi.restoreAllMocks());

  it("tries again while Windows still holds the files", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const remove = vi.fn(() => Promise.resolve()).mockImplementationOnce(locked);
    await removeFolder("folder", remove);
    expect(remove).toHaveBeenCalledTimes(2);
    expect(error).not.toHaveBeenCalled();
  });

  it("names a folder it can't delete, and does not fail the run", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    await removeFolder("C:\\Temp\\demo", locked, 0);
    expect(error).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("(EPERM). You can delete it yourself: C:\\Temp\\demo"));
  });
});
