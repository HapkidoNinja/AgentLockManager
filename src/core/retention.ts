import { InputError } from "./limits";
import type { RetentionPolicy } from "./types";

export type { RetentionPolicy };

// Retention (docs/issues/020): bounded growth for the ledger and the nonce table.
//
// The policy and its validation live here, with the constants the engine's prune uses.
// The Durable Object only stores the policy and schedules the work.

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

export const DEFAULT_RETENTION: RetentionPolicy = {
  ledgerMaxAgeMs: 30 * DAY,
  ledgerMaxRows: 100_000,
  nonceWindowMs: DAY,
};

/** Bounds a setting may take. A limit can also be switched off with null (the nonce window cannot). */
export const RETENTION_BOUNDS = {
  ledgerMaxAgeMs: { min: HOUR, max: 3650 * DAY },
  ledgerMaxRows: { min: 1_000, max: 100_000_000 },
  nonceWindowMs: { min: MINUTE, max: 30 * DAY },
} as const;

/** Most rows one prune run deletes. A bigger backlog continues in the next run, so no run holds the object for long. */
export const PRUNE_BATCH = 500;
/** Wake again this soon after a run that left eligible rows behind. */
export const PRUNE_CONTINUE_MS = 1_000;
/**
 * Least time between prune runs. It coalesces the summary rows (one `ledger_pruned` per run),
 * and bounds how often a workspace at its row cap, or one holding only protected rows, wakes.
 */
export const PRUNE_INTERVAL_MS = 10 * MINUTE;

const FIELDS = Object.keys(DEFAULT_RETENTION) as (keyof RetentionPolicy)[];

/**
 * Applies a partial update to a policy. Unknown fields, non-integers and values out of
 * bounds are refused with InputError. `null` removes an age or row limit.
 */
export function applyRetention(current: RetentionPolicy, input: unknown): RetentionPolicy {
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    throw new InputError("body", "Send a JSON object with ledgerMaxAgeMs, ledgerMaxRows and/or nonceWindowMs.");
  }
  const next: RetentionPolicy = { ...current };
  const given = Object.entries(input as Record<string, unknown>);
  if (given.length === 0) throw new InputError("body", "Give at least one of ledgerMaxAgeMs, ledgerMaxRows, nonceWindowMs.");
  for (const [field, value] of given) {
    if (!(FIELDS as string[]).includes(field)) throw new InputError(field, `Unknown retention setting '${field}'.`);
    const name = field as keyof RetentionPolicy;
    if (value === null) {
      if (name === "nonceWindowMs") throw new InputError(field, "nonceWindowMs cannot be switched off.");
      next[name] = null as never;
      continue;
    }
    const { min, max } = RETENTION_BOUNDS[name];
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
      throw new InputError(field, `${field} must be an integer from ${min} to ${max}${name === "nonceWindowMs" ? "" : ", or null for no limit"}.`);
    }
    next[name] = value as never;
  }
  return next;
}

/** Which fields differ, as `name old -> new` (a removed limit shows as `none`). For the ledger row of a change. */
export function retentionChanges(before: RetentionPolicy, after: RetentionPolicy): string[] {
  const show = (v: number | null) => (v === null ? "none" : String(v));
  return FIELDS.filter((f) => before[f] !== after[f]).map((f) => `${f} ${show(before[f])} -> ${show(after[f])}`);
}

/** A stored policy over the defaults. A stored value that is no longer valid falls back to the default. */
export function readRetention(stored: string | undefined): RetentionPolicy {
  if (!stored) return { ...DEFAULT_RETENTION };
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(stored) as Record<string, unknown>;
  } catch {
    return { ...DEFAULT_RETENTION };
  }
  let policy = { ...DEFAULT_RETENTION };
  for (const f of FIELDS) {
    if (!(f in parsed)) continue;
    try {
      policy = applyRetention(policy, { [f]: parsed[f] });
    } catch {
      // Keep the default for this field.
    }
  }
  return policy;
}

/** What a prune run did, for the adapter. */
export interface PruneResult {
  /** Ledger rows deleted. */
  ledgerRows: number;
  /** Nonce results deleted. */
  nonces: number;
  /** True if eligible rows remain, so the next run should follow at once. */
  more: boolean;
  /** Set when open pull requests lost token history to its fixed limit (docs/issues/129): their checks must run again. */
  historyDropped?: true;
}
