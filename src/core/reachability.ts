import { InputError } from "./limits";
import type { AgentContact, ReachabilityPolicy, ReachabilityState } from "./types";

export type { AgentContact, ReachabilityPolicy, ReachabilityState };

// Reachability (docs/issues/019): telling "the agent is slow" from "the agent cannot reach us".
//
// The policy, its validation and the state rule live here. The engine records contact and the
// transitions; the Durable Object only schedules the alarm that records agents going dark.
// Reachability is information only: no state here releases, expires or transfers a lease.

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const DAY = 24 * 60 * MINUTE;

/**
 * Defaults, for the default 60-second heartbeat interval: quiet once a heartbeat is overdue by
 * half an interval (90 s), dark after three intervals (180 s), the same silence after which a
 * lease's heartbeat counts as stale for takeover (staleFactor x heartbeatIntervalMs).
 */
export const DEFAULT_REACHABILITY: ReachabilityPolicy = {
  quietAfterMs: 90 * SECOND,
  darkAfterMs: 180 * SECOND,
};

/** Bounds a threshold may take. darkAfterMs must also be greater than quietAfterMs. */
export const REACHABILITY_BOUNDS = {
  quietAfterMs: { min: 10 * SECOND, max: 7 * DAY },
  darkAfterMs: { min: 20 * SECOND, max: 30 * DAY },
} as const;

/**
 * Contact is recorded at most this often per agent. A busier agent's further requests within it
 * write nothing, so reads stay reads. It is small next to the least quiet threshold.
 */
export const CONTACT_RESOLUTION_MS = 5 * SECOND;

const FIELDS = Object.keys(DEFAULT_REACHABILITY) as (keyof ReachabilityPolicy)[];

/**
 * Applies a partial update to a policy. Unknown fields, non-integers, values out of bounds and a
 * dark threshold that is not after the quiet one are refused with InputError, naming the field.
 */
export function applyReachability(current: ReachabilityPolicy, input: unknown): ReachabilityPolicy {
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    throw new InputError("reachability", "Send a JSON object with quietAfterMs and/or darkAfterMs.");
  }
  const given = Object.entries(input as Record<string, unknown>);
  if (given.length === 0) throw new InputError("reachability", "Give at least one of quietAfterMs, darkAfterMs.");
  const next: ReachabilityPolicy = { ...current };
  for (const [field, value] of given) {
    if (!(FIELDS as string[]).includes(field)) throw new InputError(field, `Unknown reachability setting '${field}'.`);
    const name = field as keyof ReachabilityPolicy;
    const { min, max } = REACHABILITY_BOUNDS[name];
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
      throw new InputError(field, `${field} must be an integer from ${min} to ${max}.`);
    }
    next[name] = value;
  }
  if (next.darkAfterMs <= next.quietAfterMs) {
    const field = "darkAfterMs" in (input as object) ? "darkAfterMs" : "quietAfterMs";
    throw new InputError(field, `darkAfterMs (${next.darkAfterMs}) must be greater than quietAfterMs (${next.quietAfterMs}).`);
  }
  return next;
}

/** Which fields differ, as `name old -> new`. For the ledger row of a change. */
export function reachabilityChanges(before: ReachabilityPolicy, after: ReachabilityPolicy): string[] {
  return FIELDS.filter((f) => before[f] !== after[f]).map((f) => `${f} ${before[f]} -> ${after[f]}`);
}

/** A stored policy over the defaults. A stored policy that is no longer valid falls back to the defaults. */
export function readReachability(stored: string | undefined): ReachabilityPolicy {
  if (!stored) return { ...DEFAULT_REACHABILITY };
  try {
    const parsed = JSON.parse(stored) as Record<string, unknown>;
    const known = Object.fromEntries(FIELDS.filter((f) => f in parsed).map((f) => [f, parsed[f]]));
    return Object.keys(known).length ? applyReachability(DEFAULT_REACHABILITY, known) : { ...DEFAULT_REACHABILITY };
  } catch {
    return { ...DEFAULT_REACHABILITY };
  }
}

/**
 * An agent's state at service time `t`. Dark is sticky: once the alarm has recorded an agent as
 * dark (`darkSince`), it stays dark until its next contact, even if the thresholds are raised.
 * Before the alarm records it, an agent past darkAfterMs already reads as dark, as a lapsed lease
 * already blocks nobody before the sweep. An agent that signed off (docs/issues/148) stays signed off
 * until its next contact, however long that takes.
 */
export function reachabilityState(contact: AgentContact | undefined, policy: ReachabilityPolicy, t: number): ReachabilityState {
  if (!contact) return "unseen";
  if (contact.signedOffAt !== undefined) return "signed_off";
  if (contact.darkSince !== undefined) return "dark";
  const silent = t - contact.lastContactAt;
  if (silent >= policy.darkAfterMs) return "dark";
  if (silent >= policy.quietAfterMs) return "quiet";
  return "active";
}
