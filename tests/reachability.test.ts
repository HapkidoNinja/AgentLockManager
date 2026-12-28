import { describe, expect, it } from "vitest";
import { InputError } from "../src/core/limits";
import {
  applyReachability,
  CONTACT_RESOLUTION_MS,
  DEFAULT_REACHABILITY,
  REACHABILITY_BOUNDS,
  reachabilityChanges,
  reachabilityState,
  readReachability,
} from "../src/core/reachability";
import { DEFAULT_CONFIG } from "../src/core/types";
import { MemoryStore } from "../src/core/store";
import { reachabilitySuite } from "./reachability.suite";

describe("reachability over MemoryStore", () => reachabilitySuite(() => new MemoryStore()));

describe("reachability policy (docs/issues/019)", () => {
  it("has defaults inside its own bounds: dark at the stale-heartbeat point, quiet before it", () => {
    for (const k of ["quietAfterMs", "darkAfterMs"] as const) {
      expect(DEFAULT_REACHABILITY[k]).toBeGreaterThanOrEqual(REACHABILITY_BOUNDS[k].min);
      expect(DEFAULT_REACHABILITY[k]).toBeLessThanOrEqual(REACHABILITY_BOUNDS[k].max);
    }
    expect(DEFAULT_REACHABILITY.darkAfterMs).toBe(DEFAULT_CONFIG.staleFactor * DEFAULT_CONFIG.heartbeatIntervalMs);
    expect(DEFAULT_REACHABILITY.quietAfterMs).toBeGreaterThan(DEFAULT_CONFIG.heartbeatIntervalMs);
    expect(DEFAULT_REACHABILITY.quietAfterMs).toBeLessThan(DEFAULT_REACHABILITY.darkAfterMs);
    expect(CONTACT_RESOLUTION_MS).toBeLessThan(REACHABILITY_BOUNDS.quietAfterMs.min);
  });

  it("applies a partial update without touching the input", () => {
    expect(applyReachability(DEFAULT_REACHABILITY, { darkAfterMs: 600_000 })).toEqual({ quietAfterMs: 90_000, darkAfterMs: 600_000 });
    expect(DEFAULT_REACHABILITY.darkAfterMs).toBe(180_000);
  });

  it("refuses unknown fields, non-integers, values out of bounds and dark not after quiet", () => {
    const field = (input: unknown) => { try { applyReachability(DEFAULT_REACHABILITY, input); } catch (e) { return (e as InputError).field; } };
    expect(field({ quietAfterMs: REACHABILITY_BOUNDS.quietAfterMs.min - 1 })).toBe("quietAfterMs");
    expect(field({ darkAfterMs: REACHABILITY_BOUNDS.darkAfterMs.max + 1 })).toBe("darkAfterMs");
    expect(field({ darkAfterMs: "3m" })).toBe("darkAfterMs");
    expect(field({ darkAfterMs: null })).toBe("darkAfterMs"); // dark detection cannot be switched off
    expect(field({ quietAfterMs: 200_000 })).toBe("quietAfterMs"); // past the default dark threshold
    expect(field({ quietAfterMs: 60_000, darkAfterMs: 60_000 })).toBe("darkAfterMs");
    expect(field({ silentAfterMs: 1 })).toBe("silentAfterMs");
    expect(field([])).toBe("reachability");
    expect(() => applyReachability(DEFAULT_REACHABILITY, {})).toThrow(InputError);
  });

  it("reads a stored policy over the defaults, falling back to them when it is not valid", () => {
    expect(readReachability(undefined)).toEqual(DEFAULT_REACHABILITY);
    expect(readReachability("{")).toEqual(DEFAULT_REACHABILITY);
    expect(readReachability(JSON.stringify({ darkAfterMs: 300_000 }))).toEqual({ quietAfterMs: 90_000, darkAfterMs: 300_000 });
    expect(readReachability(JSON.stringify({ quietAfterMs: 300_000, darkAfterMs: 200_000 }))).toEqual(DEFAULT_REACHABILITY);
    expect(readReachability(JSON.stringify({ other: 1 }))).toEqual(DEFAULT_REACHABILITY);
  });

  it("an agent that signed off stays so, whatever else its record says (docs/issues/148)", () => {
    const contact = { agentId: "a", lastContactAt: 0, via: "sign_off", signedOffAt: 0 };
    for (const t of [0, 1e12]) expect(reachabilityState(contact, DEFAULT_REACHABILITY, t)).toBe("signed_off");
    expect(reachabilityState({ ...contact, darkSince: 1 }, DEFAULT_REACHABILITY, 5)).toBe("signed_off");
  });

  it("names what changed, for the ledger", () => {
    expect(reachabilityChanges(DEFAULT_REACHABILITY, { quietAfterMs: 90_000, darkAfterMs: 300_000 })).toEqual(["darkAfterMs 180000 -> 300000"]);
    expect(reachabilityChanges(DEFAULT_REACHABILITY, DEFAULT_REACHABILITY)).toEqual([]);
  });

  it("derives the state at the threshold boundaries, and keeps a recorded dark agent dark", () => {
    const p = DEFAULT_REACHABILITY;
    const c = { agentId: "a", lastContactAt: 1_000, via: "heartbeat" };
    expect(reachabilityState(undefined, p, 5_000)).toBe("unseen");
    expect(reachabilityState(c, p, 1_000 + p.quietAfterMs - 1)).toBe("active");
    expect(reachabilityState(c, p, 1_000 + p.quietAfterMs)).toBe("quiet");
    expect(reachabilityState(c, p, 1_000 + p.darkAfterMs)).toBe("dark");
    expect(reachabilityState({ ...c, darkSince: 2_000 }, { quietAfterMs: 1e9, darkAfterMs: 2e9 }, 3_000)).toBe("dark");
    expect(reachabilityState({ ...c, lastContactAt: 9_000 }, p, 1_000)).toBe("active"); // a contact stamped ahead of the clock is not silence
  });
});
