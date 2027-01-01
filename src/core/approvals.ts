import { checkTargetKeys } from "./grants";
import { checkConditionText, checkNonce, checkPersonReason, cutText, InputError } from "./limits";
import type { Actor, Condition } from "./types";

// Approvals (issue 173, docs/design.md "Approvals"): whether a person allowed the work under a key, for which release, and on
// what conditions.
//
// NOT IN EFFECT YET. No route makes an approval, and no grant is checked against one, so a freeze stops nothing so far.
//
// The rules are in the engine. This file has what a request may contain, what is stored, what people are shown, and how the
// records of two moments are put together after a restore.
//
// A version is the sequence number of the change's own ledger row. So it rises in the whole workspace, and never repeats.

export const APPROVAL_LIMITS = {
  /** Marked keys in a workspace. A freeze marks a key also above it. */
  keys: 100,
  /** Open freezes of a key that an approval has to name one by one. Later ones join the last entry. A restore may leave more. */
  entries: 20,
  conditions: 10,
  /** Reasons of one entry in an answer, and in a page of the rest. */
  shown: 50,
  page: 100,
  /** What a restore takes along of the reasons: characters of each, and bytes of all together. */
  carriedNote: 100,
  carriedBytes: 1_000_000,
} as const;

/** Repeats are looked up under this name. It is no agent's id: those do not start with a space (checkId). */
export const APPROVAL_NONCES = " approvals";

/** When a person decided something, why, and with which credential. */
interface Decision {
  at: number;
  /** The reason, as the person wrote it. Data, like all text. */
  note: string;
  /** Absent only if the engine was used without a credential, as in tests. */
  actor?: Actor;
}

export interface Approval extends Decision {
  version: number;
  release: string;
  conditions: Condition[];
}

/** One or more open freezes that an approval names with one number. */
export interface FreezeEntry {
  /** The version of its first freeze. It never changes, so the freezes that are in it refer to this one. */
  first: number;
  /** The version of its newest freeze. This is the number that people see and name. */
  version: number;
  count: number;
  /** Of those, how many have no row any more: a restore could not take all reasons along. */
  lost?: number;
}

/** What ended the last approval. */
export interface ApprovalEnd extends Decision {
  how: "frozen" | "cancelled" | "restored";
  /** Of the change that ended it. */
  version: number;
  /** The approval's own. */
  approval: number;
  release: string;
}

/** One for each marked key. A key without one needs no approval. */
export interface ApprovalRecord {
  key: string;
  /** Of the latest change. */
  version: number;
  requiredSince: number;
  /** In force, as long as no freeze is open. */
  open?: Approval;
  /** Oldest first. */
  freezes: FreezeEntry[];
  /** Since the last approval. */
  ended?: ApprovalEnd;
}

/** One for each open freeze. Lifting deletes it: then the ledger has it. */
export interface Freeze extends Decision {
  key: string;
  version: number;
  /** `first` of its entry. */
  entry: number;
  /** Ids of the conditions that the person says are no longer true. */
  conditions?: string[];
}

export type ApprovalStatus = "not_required" | "none" | "approved" | "frozen" | "cancelled";

/** Worked out, never stored. */
export function approvalStatus(r: ApprovalRecord | undefined): ApprovalStatus {
  if (!r) return "not_required";
  if (r.freezes.length > 0) return "frozen";
  if (r.open) return "approved";
  return r.ended ? "cancelled" : "none";
}

// ----- What people are shown -----

export type FreezeReason = Omit<Freeze, "key" | "entry">;

export interface FreezeEntryView {
  version: number;
  count: number;
  /** Newest first. */
  reasons: FreezeReason[];
  /** How many more there are. `GET` them with the entry's version. */
  more?: number;
  /** How many cannot be shown any more, because of a restore. */
  lost?: number;
}

/** All there is to know about a key before it is opened. Every answer to a change has it (rule R5). */
export interface ApprovalState {
  key: string;
  state: ApprovalStatus;
  /** Absent if the key needs no approval. */
  version?: number;
  requiredSince?: number;
  /** In force. */
  approval?: Approval;
  freezes: FreezeEntryView[];
  ended?: ApprovalEnd;
  /** The grant targets that cover the key. Without one the service signs no grant for it, so an approval has no effect on it. */
  targets: string[];
}

interface Answer {
  key: string;
  /** Of the change. */
  version: number;
  /** The same request was accepted before. This is the answer it got, and nothing was changed. Only `current` is new. */
  repeated?: true;
  current: ApprovalState;
}
interface Closing extends Answer {
  /** By when every grant signed so far has expired. It says nothing until grants are checked against approvals. */
  oldGrantsEndBy: number;
}
export interface RequireAnswer extends Closing { status: "required" | "unchanged"; targets: string[] }
export interface FreezeAnswer extends Closing {
  status: "frozen";
  targets: string[];
  /** The key was not marked before. */
  marked?: true;
  /** It joined an entry, which now has this many freezes. */
  joined?: number;
  ended?: { version: number; release: string };
  /** Conditions named in the request that the approval does not have. The key is frozen all the same. */
  unknownConditions?: string[];
}
export interface CancelAnswer extends Closing { status: "cancelled"; ended: { version: number; release: string } }
export interface ApproveAnswer extends Answer { status: "approved"; replaced?: number; lifted: number[] }
export interface WaiveAnswer extends Answer { status: "not_required"; lifted: number[] }
export type ApprovalAnswer = RequireAnswer | FreezeAnswer | CancelAnswer | ApproveAnswer | WaiveAnswer;

// ----- Refusals -----

export type ApprovalRefusal =
  | "unknown_resource"
  | "approval_not_required"
  | "approval_changed"
  | "freezes_not_named"
  | "nothing_approved"
  | "nonce_reused"
  | "limit_reached";

/** A change that the rules refuse. Nothing was changed. It holds versions and no person's text, so it is not a full state. */
export class ApprovalRefusedError extends Error {
  readonly state: ApprovalStatus;
  readonly version?: number;
  /** The versions of the open entries. */
  readonly entries: number[];
  constructor(
    readonly code: ApprovalRefusal,
    readonly key: string,
    record: ApprovalRecord | undefined,
    message: string,
    /** On `freezes_not_named`. */
    readonly lifts?: { missing: number[]; extra: number[] },
  ) {
    super(message);
    this.name = "ApprovalRefusedError";
    this.state = approvalStatus(record);
    if (record) this.version = record.version;
    this.entries = record?.freezes.map((e) => e.version) ?? [];
  }
}

/** Rules R5 and R6: whoever opens a key names its latest version and exactly the open freezes. */
export function checkSight(record: ApprovalRecord, seen: number, lifts: number[]): void {
  const { key, version } = record;
  if (seen !== version) {
    throw new ApprovalRefusedError("approval_changed", key, record, `${key} is ${approvalStatus(record)} at version ${version}, and the request was made for version ${seen}. Nothing was changed. Look at it again before you decide.`);
  }
  const open = record.freezes.map((e) => e.version);
  const missing = open.filter((v) => !lifts.includes(v));
  const extra = lifts.filter((v) => !open.includes(v));
  if (missing.length > 0 || extra.length > 0) {
    const say = [missing.length > 0 ? `not named: ${missing.join(", ")}` : "", extra.length > 0 ? `not open: ${extra.join(", ")}` : ""].filter(Boolean).join("; ");
    throw new ApprovalRefusedError("freezes_not_named", key, record, `The request has to name exactly the open freezes of ${key} (${say}). Nothing was changed.`, { missing, extra });
  }
}

// ----- What a request may contain -----

export type ApprovalInput = Record<string, unknown>;

/** A field that is not known is refused, so that a misspelt one is noticed. */
function checkFields(input: ApprovalInput, known: string[], where = ""): void {
  const extra = Object.keys(input).find((f) => !known.includes(f));
  if (extra !== undefined) throw new InputError(where || "body", `${where ? `${where} has` : "The request has"} a field that is not known. Known are: ${known.join(", ")}.`);
}

/** The same keys as for a grant target. */
export function checkApprovalKey(v: unknown): string {
  try {
    return checkTargetKeys([v])[0];
  } catch (err) {
    throw err instanceof InputError ? new InputError("key", err.message) : err;
  }
}

/** No need to escape it, and nothing hidden in it: it goes into grants. */
function checkRelease(v: unknown): string {
  if (typeof v !== "string" || !/^[A-Za-z0-9._:/@+-]{1,200}$/.test(v)) {
    throw new InputError("release", "release must be 1 to 200 characters of A-Z a-z 0-9 . _ : / @ + -");
  }
  return v;
}

function checkConditionId(v: unknown): string {
  if (typeof v !== "string" || !/^[a-z0-9-]{1,32}$/.test(v)) throw new InputError("conditions", "The id of a condition must be 1 to 32 characters of a-z 0-9 -");
  return v;
}

function checkList(field: string, v: unknown, max = Infinity): unknown[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v) || v.length > max) throw new InputError(field, `${field} must be a list${max === Infinity ? "" : ` of at most ${max}`}.`);
  return v;
}

function checkConditions(v: unknown): Condition[] {
  const conditions = checkList("conditions", v, APPROVAL_LIMITS.conditions).map((c): Condition => {
    if (c === null || typeof c !== "object" || Array.isArray(c)) throw new InputError("conditions", "A condition is an object with id and description.");
    checkFields(c as ApprovalInput, ["id", "description"], "conditions");
    const { id, description } = c as ApprovalInput;
    return { id: checkConditionId(id), description: checkConditionText(description) };
  });
  if (new Set(conditions.map((c) => c.id)).size < conditions.length) throw new InputError("conditions", "Two conditions have the same id.");
  return conditions;
}

function checkVersion(field: string, v: unknown): number {
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 1) throw new InputError(field, `${field} must be the number of a version, as the state shows it.`);
  return v;
}

/** In order and each once, so that a repeat in another order is the same request. There is no limit (rule R6). */
const checkLifts = (v: unknown): number[] => [...new Set(checkList("lifts", v).map((n) => checkVersion("lifts", n)))].sort((a, b) => a - b);

export function checkClosing(input: ApprovalInput) {
  checkFields(input, ["key", "reason", "nonce"]);
  return { key: checkApprovalKey(input.key), reason: checkPersonReason(input.reason), nonce: checkNonce(input.nonce) };
}

export function checkFreeze({ conditions, ...rest }: ApprovalInput) {
  return { ...checkClosing(rest), conditions: [...new Set(checkList("conditions", conditions, APPROVAL_LIMITS.conditions).map(checkConditionId))] };
}

export function checkWaive({ seen, lifts, ...rest }: ApprovalInput) {
  return { ...checkClosing(rest), seen: checkVersion("seen", seen), lifts: checkLifts(lifts) };
}

export function checkApprove({ release, conditions, ...rest }: ApprovalInput) {
  return { ...checkWaive(rest), release: checkRelease(release), conditions: checkConditions(conditions) };
}

// ----- Storage -----

/** The part of a Store that holds the records and the open freezes. */
export interface ApprovalStore {
  getApproval(key: string): ApprovalRecord | undefined;
  /** In the order of their keys. */
  listApprovals(): ApprovalRecord[];
  putApproval(record: ApprovalRecord): void;
  deleteApproval(key: string): void;
  addFreeze(freeze: Freeze): void;
  /** Up to `limit` freezes of one entry with a version below `before`, newest first. */
  listFreezes(key: string, entry: number, before: number, limit: number): Freeze[];
  countFreezes(key: string, entry: number, before: number): number;
  /** All open freezes of a key, oldest first. */
  freezesOf(key: string): Freeze[];
  deleteFreezes(key: string): void;
}

/** In memory, for MemoryStore. */
export class MemoryApprovals implements ApprovalStore {
  private records = new Map<string, ApprovalRecord>();
  private freezes: Freeze[] = [];

  clone(): MemoryApprovals {
    const copy = new MemoryApprovals();
    copy.records = new Map(this.records); // rows are replaced, never changed in place
    copy.freezes = [...this.freezes];
    return copy;
  }
  getApproval(key: string) { const r = this.records.get(key); return r && structuredClone(r); }
  listApprovals() { return [...this.records.values()].sort((a, b) => (a.key < b.key ? -1 : 1)).map((r) => structuredClone(r)); }
  putApproval(record: ApprovalRecord) { this.records.set(record.key, structuredClone(record)); }
  deleteApproval(key: string) { this.records.delete(key); }
  addFreeze(freeze: Freeze) { this.freezes.push(structuredClone(freeze)); this.freezes.sort((a, b) => a.version - b.version); }
  listFreezes(key: string, entry: number, before: number, limit: number) {
    return this.freezes.filter((f) => f.key === key && f.entry === entry && f.version < before).reverse().slice(0, limit);
  }
  countFreezes(key: string, entry: number, before: number) { return this.listFreezes(key, entry, before, Infinity).length; }
  freezesOf(key: string) { return this.freezes.filter((f) => f.key === key); }
  deleteFreezes(key: string) { this.freezes = this.freezes.filter((f) => f.key !== key); }
}

/**
 * A stored record. One that is too damaged to read counts as closed: nothing is approved, and its freezes are those that have
 * a row. So damage never opens a key.
 */
export function readApproval(key: string, version: number, stored: string, entries: () => FreezeEntry[]): ApprovalRecord {
  try {
    const r = JSON.parse(stored) as ApprovalRecord;
    if (r.key === key && r.version === version && Array.isArray(r.freezes)) return r;
  } catch {
    // Below.
  }
  return { key, version, requiredSince: 0, freezes: entries() };
}

export function readFreeze(key: string, version: number, entry: number, stored: string): Freeze {
  try {
    const f = JSON.parse(stored) as Decision;
    if (typeof f.note === "string" && typeof f.at === "number") return { ...f, key, version, entry };
  } catch {
    // Below.
  }
  return { key, version, entry, at: 0, note: "The reason cannot be read any more." };
}

// ----- Restore (rule R14) -----

/** What a restore takes along of one marked key, as it was just before. */
export interface CarriedApproval {
  key: string;
  version: number;
  requiredSince: number;
  open?: { version: number; release: string };
  ended?: ApprovalEnd;
  freezes: { first: number; version: number; count: number; reasons: FreezeReason[] }[];
}

export const jsonBytes = (value: unknown): number => new TextEncoder().encode(JSON.stringify(value)).length;

/** Without the reasons of the freezes, which `carryReasons` adds as far as there is room. */
export function carryApproval({ key, version, requiredSince, open, ended, freezes }: ApprovalRecord): CarriedApproval {
  return {
    key, version, requiredSince,
    ...(open ? { open: { version: open.version, release: open.release } } : {}),
    ...(ended ? { ended: { ...ended, note: cutNote(ended.note) } } : {}),
    freezes: freezes.map(({ first, version, count }) => ({ first, version, count, reasons: [] })),
  };
}

/** Adds reasons to what is carried, the newest first, up to `room` bytes. `newest`: a page of all open freezes, with a version below `before`. */
export function carryReasons(carried: CarriedApproval[], newest: (before: number) => Freeze[], room: number): void {
  const entries = new Map(carried.flatMap((c) => c.freezes.map((e) => [`${e.first} ${c.key}`, e])));
  for (let before = Number.MAX_SAFE_INTEGER; ; ) {
    const page = newest(before);
    if (page.length === 0) return;
    for (const { key, entry, ...f } of page) {
      const reason: FreezeReason = { ...f, note: cutNote(f.note) };
      room -= jsonBytes(reason) + 1;
      if (room < 0) return;
      entries.get(`${entry} ${key}`)?.reasons.push(reason);
    }
    before = page[page.length - 1].version;
  }
}

const cutNote = (note: string): string => {
  const cut = cutText(note, APPROVAL_LIMITS.carriedNote);
  return cut === note ? note : `${cut}…`;
};

/**
 * A key that was marked in the restored state (`then`) or just before the restore (`before`), or in both. It ends up marked and
 * closed, with the open freezes of both and `by`, the restore's own. Nothing that was approved stays approved.
 *
 * A freeze that both know counts once. An approval lifts all freezes of a key together, so those of an entry are all freezes of
 * the key from its first to its last version. That tells which are in an entry also if their reasons were left behind.
 */
export function mergeApproval(key: string, then: { record: ApprovalRecord; freezes: Freeze[] } | undefined, before: CarriedApproval | undefined, by: Omit<Freeze, "key" | "entry">): { record: ApprovalRecord; freezes: Freeze[] } {
  const entries: FreezeEntry[] = [];
  const freezes: Freeze[] = [];
  const add = (first: number, version: number, count: number, found: Freeze[]) => {
    const lost = Math.max(0, count - found.length);
    entries.push({ first, version, count: Math.max(count, found.length), ...(lost > 0 ? { lost } : {}) });
    for (const f of found) freezes.push({ ...f, key, entry: first });
  };
  const within = (version: number) => (e: { first: number; version: number }) => version >= e.first && version <= e.version;
  const known = (version: number) => before !== undefined && before.freezes.some(within(version));

  for (const e of before?.freezes ?? []) {
    const found = new Map<number, Freeze>(e.reasons.map((f) => [f.version, { ...f, key, entry: e.first }]));
    for (const f of then?.freezes ?? []) if (within(f.version)(e)) found.set(f.version, f); // with its whole reason
    add(e.first, e.version, e.count, [...found.values()]);
  }
  for (const e of then?.record.freezes ?? []) {
    if (known(e.version)) continue;
    const mine = then!.freezes.filter((f) => f.entry === e.first);
    const found = mine.filter((f) => !known(f.version));
    const first = found.length === mine.length ? e.first : found.reduce((min, f) => Math.min(min, f.version), e.version);
    add(first, e.version, e.count - (mine.length - found.length), found);
  }
  add(by.version, by.version, 1, [{ ...by, key, entry: by.version }]);
  entries.sort((a, b) => a.version - b.version);

  const open = before?.open ?? (before?.ended ? undefined : then?.record.open);
  const ended = open
    ? { how: "restored" as const, version: by.version, approval: open.version, release: open.release, at: by.at, note: by.note, ...(by.actor ? { actor: by.actor } : {}) }
    : (before?.ended ?? then?.record.ended);
  return {
    record: { key, version: by.version, requiredSince: then?.record.requiredSince ?? before?.requiredSince ?? by.at, freezes: entries, ...(ended ? { ended } : {}) },
    freezes,
  };
}
