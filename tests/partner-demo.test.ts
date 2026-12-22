import { describe, expect, it } from "vitest";
import { keyStats, parseDemoArgs, recovery } from "../examples/partner-demo/lib";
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
    expect(parseDemoArgs([])).toEqual({ present: false });
    expect(parseDemoArgs(["--present", "--port", "9000"])).toEqual({ present: true, port: 9000 });
    expect(() => parseDemoArgs(["--port", "x"])).toThrow("--port");
    expect(() => parseDemoArgs(["--url", "https://example.com"])).toThrow("Unknown option");
  });
});
