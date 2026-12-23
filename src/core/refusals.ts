import { checkId, checkKey, InputError } from "./limits";
import { REFUSAL_REASONS, type RefusalReason, type RefusedWrite, type RefusedWriteInput, type TokenFinding } from "./types";

// Refused writes (docs/issues/130, docs/design.md "Refused writes"): what a resource reports when it refuses a write.
//
// Reports are evidence, never state. They have a table of their own with its own limits, and nothing that decides a
// claim, a fence, a merge check or a metric reads it. The engine decides what a report says (reportRefusedWrite); this
// file has what it accepts, how long it is kept, and where.

/** An agent whose `meta.resource` is this was registered by an admin as a resource whose reports are trusted. */
export const TRUSTED_RESOURCE_META = "trusted";

const DAY_MS = 24 * 60 * 60_000;
export const REFUSAL_LIMITS = {
  /** A report is kept this long, and not shown for longer, even if it is deleted later. */
  maxAgeMs: 30 * DAY_MS,
  /** The newest reports of trusted resources, and of all other agents, that a workspace keeps. Two limits, so that neither pushes out the other. */
  keepTrusted: 1_000,
  keepOthers: 1_000,
  /** Reports in one page. */
  page: 100,
  maxPage: 500,
  /** Of a report's nonce. */
  nonce: 64,
} as const;

/** The findings that show, from ALM's own record of the token, that it was not valid for the key. */
export const NOT_VALID: ReadonlySet<TokenFinding> = new Set(["superseded", "expired", "released", "revoked", "restored", "unrecorded", "not_covering", "other_key"]);

const FIELDS: ReadonlySet<string> = new Set(["agentId", "key", "fencingToken", "reason", "attemptedBy", "nonce"]);
/** Reasons that say something about the token that was presented, so there must have been one. */
const NEEDS_TOKEN: ReadonlySet<RefusalReason> = new Set(["expired_lease", "stale_token"]);
/** Stricter than other nonces: a report has no field that could carry text. */
const NONCE = new RegExp(`^[A-Za-z0-9._:-]{1,${REFUSAL_LIMITS.nonce}}$`);

/**
 * A report as sent, checked. Unknown fields are refused, not dropped, so a resource learns that content is never
 * accepted, and none of what was sent is repeated in the message. Whether the key and the named agent exist is for the engine.
 */
export function checkRefusal(input: Record<string, unknown>): RefusedWriteInput & { nonce: string } {
  if (Object.keys(input).some((f) => !FIELDS.has(f))) {
    throw new InputError("body", "The report has a field that is not accepted. A report may hold only key, fencingToken, reason, attemptedBy and nonce.");
  }
  const key = checkKey(input.key);
  const { fencingToken, nonce } = input;
  if (fencingToken !== null && (typeof fencingToken !== "number" || !Number.isSafeInteger(fencingToken) || fencingToken < 0)) {
    throw new InputError("fencingToken", "fencingToken must be the whole number that was presented, or null when none was.");
  }
  const reason = input.reason as RefusalReason;
  if (!REFUSAL_REASONS.includes(reason)) throw new InputError("reason", `reason must be one of: ${REFUSAL_REASONS.join(", ")}.`);
  if (reason === "missing_token" && fencingToken !== null) throw new InputError("reason", "missing_token is for a write without a token, but fencingToken was given.");
  if (NEEDS_TOKEN.has(reason) && fencingToken === null) throw new InputError("reason", `${reason} is about a token, but fencingToken is null.`);
  if (typeof nonce !== "string" || !NONCE.test(nonce)) {
    throw new InputError("nonce", `nonce is required: 1 to ${REFUSAL_LIMITS.nonce} characters of A-Z a-z 0-9 . _ : -`);
  }
  const attemptedBy = input.attemptedBy === undefined || input.attemptedBy === null ? undefined : checkId("attemptedBy", input.attemptedBy);
  return { key, fencingToken, reason, nonce, ...(attemptedBy !== undefined ? { attemptedBy } : {}) };
}

/** A whole number from a query string, from 1 to `max`. Undefined when not given. */
export function checkPageNumber(field: string, value: unknown, max: number): number | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 1 || n > max) throw new InputError(field, `${field} must be a whole number from 1 to ${max}.`);
  return n;
}

/** Reports stamped at or before this are too old. */
export const refusalAgeLine = (now: number): number => now - REFUSAL_LIMITS.maxAgeMs;

/**
 * When the oldest report is to be deleted: at the end of the UTC day in which it gets too old. So reports that arrive
 * all the time wake an idle workspace at most once a day, and with none left it is not woken at all.
 */
export function refusalPruneAt(oldest: number | undefined): number | undefined {
  return oldest === undefined ? undefined : Math.ceil((oldest + REFUSAL_LIMITS.maxAgeMs) / DAY_MS) * DAY_MS;
}

/** The part of a Store that holds the reports. Whether one came from a trusted resource follows from its confidence. */
export interface RefusalStore {
  /** The report an agent sent under this nonce, while it is kept. */
  refusalByNonce(reporter: string, nonce: string): RefusedWrite | undefined;
  /** Stores a report under the next `seq`, and returns it with that. */
  addRefusal(report: Omit<RefusedWrite, "seq">, nonce: string): RefusedWrite;
  /** Up to `limit` reports stamped after `since`, newest first, from before `before` if it is given. */
  listRefusals(since: number, limit: number, before?: number): RefusedWrite[];
  /** Deletes all but the newest `keep` reports from trusted resources, or from other agents. */
  capRefusals(trusted: boolean, keep: number): void;
  /** Deletes the reports stamped at or before `line`. Returns how many. */
  deleteRefusalsUpTo(line: number): number;
  /** The stamp of the oldest report, if there are any. */
  oldestRefusalAt(): number | undefined;
}

export const isTrustedReport = (r: Pick<RefusedWrite, "confidence">): boolean => r.confidence !== "unverified";

/** In memory, for MemoryStore. Rows are never changed in place. */
export class MemoryRefusals implements RefusalStore {
  private rows: { nonce: string; report: RefusedWrite }[] = [];
  private lastSeq = 0;

  clone(): MemoryRefusals {
    const copy = new MemoryRefusals();
    copy.rows = [...this.rows];
    copy.lastSeq = this.lastSeq;
    return copy;
  }
  refusalByNonce(reporter: string, nonce: string) {
    return this.rows.find((r) => r.nonce === nonce && r.report.enforcementPoint === reporter)?.report;
  }
  addRefusal(report: Omit<RefusedWrite, "seq">, nonce: string): RefusedWrite {
    const stored = { seq: ++this.lastSeq, ...report };
    this.rows.push({ nonce, report: stored });
    return stored;
  }
  listRefusals(since: number, limit: number, before = Infinity) {
    return this.rows.map((r) => r.report).filter((r) => r.seq < before && r.reportedAt > since).reverse().slice(0, limit);
  }
  capRefusals(trusted: boolean, keep: number) {
    const kept = new Set(this.rows.filter((r) => isTrustedReport(r.report) === trusted).slice(-keep));
    this.rows = this.rows.filter((r) => isTrustedReport(r.report) !== trusted || kept.has(r));
  }
  deleteRefusalsUpTo(line: number) {
    const was = this.rows.length;
    this.rows = this.rows.filter((r) => r.report.reportedAt > line);
    return was - this.rows.length;
  }
  oldestRefusalAt() {
    return this.rows.reduce<number | undefined>((min, r) => (min === undefined || r.report.reportedAt < min ? r.report.reportedAt : min), undefined);
  }
}
