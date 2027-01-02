import { describe, expect, it } from "vitest";
import { DEFAULT_RETENTION, RETENTION_BOUNDS, applyRetention, readRetention } from "../src/core/retention";
import { InputError } from "../src/core/limits";
import { MemoryStore } from "../src/core/store";
import { retentionSuite } from "./retention.suite";

describe("retention over MemoryStore", () => retentionSuite(() => new MemoryStore()));

describe("retention policy", () => {
  it("has defaults inside its own bounds", () => {
    for (const k of ["ledgerMaxAgeMs", "ledgerMaxRows", "nonceWindowMs", "approvalMaxAgeMs", "approvalMaxRows"] as const) {
      expect(DEFAULT_RETENTION[k]).toBeGreaterThanOrEqual(RETENTION_BOUNDS[k].min);
      expect(DEFAULT_RETENTION[k]).toBeLessThanOrEqual(RETENTION_BOUNDS[k].max);
    }
  });

  it("applies a partial update without touching the input or the other fields", () => {
    const next = applyRetention(DEFAULT_RETENTION, { ledgerMaxRows: 5000 });
    expect(next).toEqual({ ...DEFAULT_RETENTION, ledgerMaxRows: 5000 });
    expect(DEFAULT_RETENTION.ledgerMaxRows).toBe(100_000);
  });

  it("accepts null to remove an age or row limit, but not the nonce window", () => {
    expect(applyRetention(DEFAULT_RETENTION, { ledgerMaxAgeMs: null, ledgerMaxRows: null })).toMatchObject({ ledgerMaxAgeMs: null, ledgerMaxRows: null });
    expect(() => applyRetention(DEFAULT_RETENTION, { nonceWindowMs: null })).toThrow(InputError);
  });

  it("refuses unknown fields, non-integers and values outside the bounds, naming the field", () => {
    const field = (input: unknown) => { try { applyRetention(DEFAULT_RETENTION, input); } catch (e) { return (e as InputError).field; } };
    expect(field({ ledgerMaxAgeMs: RETENTION_BOUNDS.ledgerMaxAgeMs.min - 1 })).toBe("ledgerMaxAgeMs");
    expect(field({ ledgerMaxRows: RETENTION_BOUNDS.ledgerMaxRows.max + 1 })).toBe("ledgerMaxRows");
    expect(field({ nonceWindowMs: "1h" })).toBe("nonceWindowMs");
    expect(field({ nonceWindowMs: 1.5 * 60_000 + 0.5 })).toBe("nonceWindowMs");
    expect(field({ retain: 1 })).toBe("retain");
    expect(field({})).toBe("body");
    expect(field(null)).toBe("body");
  });

  it("reads a stored policy over the defaults, field by field, ignoring bad stored values", () => {
    expect(readRetention(undefined)).toEqual(DEFAULT_RETENTION);
    expect(readRetention("not json")).toEqual(DEFAULT_RETENTION);
    expect(readRetention(JSON.stringify({ ledgerMaxRows: 2000, nonceWindowMs: 5 }))).toEqual({ ...DEFAULT_RETENTION, ledgerMaxRows: 2000 });
    expect(readRetention(JSON.stringify({ ledgerMaxAgeMs: null }))).toEqual({ ...DEFAULT_RETENTION, ledgerMaxAgeMs: null });
    // The limits of approval rows are stored apart, and read only from there.
    expect(readRetention(JSON.stringify({ approvalMaxRows: 2000 }), JSON.stringify({ approvalMaxAgeMs: null, approvalMaxRows: 5, ledgerMaxRows: 2000 }))).toEqual({ ...DEFAULT_RETENTION, approvalMaxAgeMs: null });
  });
});
