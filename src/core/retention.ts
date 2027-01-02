import type { ApprovalRecord } from "./approvals";
import { InputError } from "./limits";
import type { Store } from "./store";
import type { LedgerEvent, LedgerEventName, RetentionPolicy } from "./types";

export type { RetentionPolicy };

// Retention (docs/issues/020): bounded growth for the ledger and the nonce table, and a longer history for approvals (issue 173).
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
  approvalMaxAgeMs: 365 * DAY,
  approvalMaxRows: 20_000,
};

/** Bounds a setting may take. A limit can also be switched off with null (the nonce window cannot). */
export const RETENTION_BOUNDS = {
  ledgerMaxAgeMs: { min: HOUR, max: 3650 * DAY },
  ledgerMaxRows: { min: 1_000, max: 100_000_000 },
  nonceWindowMs: { min: MINUTE, max: 30 * DAY },
  approvalMaxAgeMs: { min: 30 * DAY, max: 3650 * DAY }, // not less, because a restore can go back 30 days
  approvalMaxRows: { min: 1_000, max: 1_000_000 },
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

type Field = keyof RetentionPolicy;
/**
 * The two kinds of limit are one setting to people, and are stored apart. A version of the service from before the second kind
 * writes the first as a whole, and would drop the second with it: then a change after a rollback would shorten the history.
 */
export const LEDGER_LIMITS: readonly Field[] = ["ledgerMaxAgeMs", "ledgerMaxRows", "nonceWindowMs"];
export const APPROVAL_ROW_LIMITS: readonly Field[] = ["approvalMaxAgeMs", "approvalMaxRows"];
const FIELDS = [...LEDGER_LIMITS, ...APPROVAL_ROW_LIMITS];

/**
 * Applies a partial update to a policy. Unknown fields, non-integers and values out of
 * bounds are refused with InputError. `null` removes an age or row limit.
 */
export function applyRetention(current: RetentionPolicy, input: unknown): RetentionPolicy {
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    throw new InputError("body", `Send a JSON object with one or more of ${FIELDS.join(", ")}.`);
  }
  const next: RetentionPolicy = { ...current };
  const given = Object.entries(input as Record<string, unknown>);
  if (given.length === 0) throw new InputError("body", `Give at least one of ${FIELDS.join(", ")}.`);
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

/** Which of `fields` differ, as `name old -> new` (a removed limit shows as `none`). For the ledger row of a change. */
export function retentionChanges(before: RetentionPolicy, after: RetentionPolicy, fields: readonly Field[]): string[] {
  const show = (v: number | null) => (v === null ? "none" : String(v));
  return fields.filter((f) => before[f] !== after[f]).map((f) => `${f} ${show(before[f])} -> ${show(after[f])}`);
}

/** What is stored for one kind of limit. */
export function storedLimits(policy: RetentionPolicy, fields: readonly Field[]): string {
  return JSON.stringify(Object.fromEntries(fields.map((f) => [f, policy[f]])));
}

/** The stored limits of both kinds over the defaults. A stored value that is no longer valid falls back to the default. */
export function readRetention(stored: string | undefined, storedApprovals?: string): RetentionPolicy {
  let policy = { ...DEFAULT_RETENTION };
  for (const [text, fields] of [[stored, LEDGER_LIMITS], [storedApprovals, APPROVAL_ROW_LIMITS]] as const) {
    if (!text) continue;
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(text) as Record<string, unknown>;
    } catch {
      continue;
    }
    for (const f of fields) {
      if (!(f in parsed)) continue;
      try {
        policy = applyRetention(policy, { [f]: parsed[f] });
      } catch {
        // Keep the default for this field.
      }
    }
  }
  return policy;
}

// ----- Approval rows (docs/design.md "Retention") -----
//
// When the ledger's limits reach an approval row, pruning moves it to a table of its own. Left in the ledger's table it would be
// in the way: the age limit looks at the oldest row, and the cap counts from the oldest number. Readers see one ledger.

/** Rows that say who allowed what, and how long that is kept. */
export const APPROVAL_ROW_EVENTS: ReadonlySet<LedgerEventName> = new Set<LedgerEventName>([
  "approval_required", "approval_given", "approval_frozen", "approval_cancelled", "approval_not_required",
  "approval_limits_changed", "approval_rows_pruned",
]);

/** The part of a Store that holds the approval rows that are past the ledger's own limits. */
export interface ApprovalRowStore {
  /** Moves these rows out of the ledger's own table. Call it inside a transaction. */
  moveToApprovalRows(seqs: number[]): void;
  readApprovalRows(sinceSeq: number, limit: number): LedgerEvent[];
  /** Cheap: it does not count them each time. */
  approvalRowCount(): number;
  deleteApprovalRows(seqs: number[]): void;
  /** The number of the newest `workspace_restored` row, in either table. */
  newestRestoreSeq(): number | undefined;
}

/** Meta: when approval rows that are past their limits, and still needed, are looked at again. */
const APPROVAL_ROWS_NOT_BEFORE = "approval_rows_not_before";

/** After a change of the limits: look at once. */
export function resetApprovalRowsPause(store: Store): void {
  store.putMeta(APPROVAL_ROWS_NOT_BEFORE, 0);
}

/** When approval rows next pass a limit of their own, or undefined. For a workspace that has none, one read of an empty table. */
export function nextApprovalRowsPrune(store: Store, now: number, policy: RetentionPolicy): number | undefined {
  const oldest = store.readApprovalRows(0, 1)[0];
  if (!oldest) return undefined;
  const { approvalMaxAgeMs: age, approvalMaxRows: rows } = policy;
  const due = Math.min(
    rows !== null && store.approvalRowCount() > rows ? now : Infinity,
    age !== null ? oldest.ts + age + 1 : Infinity,
  );
  return due === Infinity ? undefined : Math.max(due, store.getMeta(APPROVAL_ROWS_NOT_BEFORE) ?? 0);
}

/**
 * Deletes approval rows past their own limits, oldest first, a batch at a time. Never the rows that explain the present: each
 * marked key's latest change, each open freeze, and the newest restore, which stands for the rows that it lost. They stay above
 * the cap too, and while they are past a limit they are looked at once a day. Call it inside a transaction. Returns what the
 * ledger row about it says, if it needs one.
 */
export function pruneApprovalRows(store: Store, now: number, policy: RetentionPolicy): { summary?: string; more: boolean } {
  const due = nextApprovalRowsPrune(store, now, policy);
  if (due === undefined || due > now) return { more: false };
  const { approvalMaxAgeMs: age, approvalMaxRows: cap } = policy;
  const ageLine = age === null ? -Infinity : now - age;
  const count = store.approvalRowCount();
  // One place is kept for the row about this run, which comes here later. Otherwise each would push out another.
  const excess = cap === null || count <= cap ? 0 : count + 1 - cap;
  const newestRestore = store.newestRestoreSeq();
  const records = new Map<string, ApprovalRecord | undefined>();
  const needed = ({ event, key, seq }: LedgerEvent): boolean => {
    if (event === "workspace_restored") return seq === newestRestore;
    if (key === undefined) return false;
    if (!records.has(key)) records.set(key, store.getApproval(key));
    const record = records.get(key);
    // By the range of its entry: a restore can leave the reason of an open freeze behind, and then only this row still has it.
    const open = event === "approval_frozen" && record?.freezes.some((e) => e.first <= seq! && seq! <= e.version);
    return open || record?.version === seq;
  };
  const doomed: LedgerEvent[] = [];
  let kept = false;
  let more = false;
  scan: for (let cursor = 0; ; ) {
    const batch = store.readApprovalRows(cursor, PRUNE_BATCH);
    if (batch.length === 0) break;
    for (const e of batch) {
      if (e.ts >= ageLine && doomed.length >= excess) break scan; // oldest first: nothing later is over a limit
      if (needed(e)) {
        kept = true;
        continue;
      }
      if (doomed.length >= PRUNE_BATCH) {
        more = true;
        break scan;
      }
      doomed.push(e);
    }
    cursor = batch[batch.length - 1].seq!;
  }
  if (kept || store.getMeta(APPROVAL_ROWS_NOT_BEFORE)) store.putMeta(APPROVAL_ROWS_NOT_BEFORE, kept && !more ? now + DAY : 0);
  store.deleteApprovalRows(doomed.map((e) => e.seq!));
  if (doomed.every((e) => e.event === "approval_rows_pruned")) return { more }; // as for the ledger, so that it settles
  return { more, summary: `deleted ${doomed.length} approval row(s), seq ${doomed[0].seq} to ${doomed[doomed.length - 1].seq}` };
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
