import { ALL_PATHS, isPathKey, parseFilePath, parsePathKey, type PathOptions } from "./paths";
import { PRUNE_BATCH } from "./retention";
import type { Store } from "./store";
import { ESCALATION_KEY, type Lease, type LeaseMode, type LedgerEvent } from "./types";

// Token history (docs/issues/129, docs/design.md "Token history"): what became of every fencing token.
//
// A lease's row is deleted when it ends, and the ledger is too long to scan for each question. So two small
// tables are kept from the ledger's own rows, in the same transaction as the row (design rule 7):
//
//  - FenceRecord, one per token: the key, agent and lease it was issued for, and how it ended.
//  - GrantSpan, one per path key and agent: the newest grant, and the newest one that could write.
//
// recordHistory is the one reading of a ledger row. It is called for each row the engine writes (recordRow), and for
// the rows an existing workspace already has (replayLedger). The merge check's rules are in the engine, not here.

/** How a token ended. `unrecorded`: it is over, and no row says how (a takeover written before issue 128). */
export type TokenEnd = "released" | "expired" | "revoked" | "restored" | "superseded" | "unrecorded";

export interface FenceRecord {
  token: number;
  key: string;
  agentId: string;
  leaseId: string;
  /** Absent: unknown (docs/issues/128). Never guessed. */
  mode?: LeaseMode;
  /** Absent when only the row that ended the lease was left. */
  grantedAt?: number;
  /** Absent while the token is its lease's current one. */
  ended?: TokenEnd;
  endedAt?: number;
  /** On `superseded`: the token that replaced it, by a re-claim or a takeover. */
  supersededBy?: number;
  /** The last ledger row about it, which is what its age is counted from. */
  seq: number;
  at: number;
}

export interface GrantSpan {
  /** The key's leading segments without a wildcard, case-folded (spanPrefix). Every file the key covers is under it. */
  prefix: string;
  key: string;
  agentId: string;
  /** The newest token issued to this agent for this key, in any mode. */
  lastToken: number;
  /** The newest of those that was exclusive, or whose mode is unknown. */
  lastExclusive?: number;
  /** As in FenceRecord. */
  seq: number;
  at: number;
}

/** The part of a Store that holds the history. Both lists are ordered by `seq`, oldest first. */
export interface HistoryStore {
  getFenceRecord(token: number): FenceRecord | undefined;
  putFenceRecord(record: FenceRecord): void;
  /** The record of a lease's current token: the one that has not ended. */
  openFenceRecord(leaseId: string): FenceRecord | undefined;
  deleteFenceRecords(tokens: number[]): void;
  /** Up to `limit` records after `after` in the order. */
  listFenceRecords(after: FenceRecord | undefined, limit: number): FenceRecord[];

  getGrantSpan(key: string, agentId: string): GrantSpan | undefined;
  putGrantSpan(span: GrantSpan): void;
  deleteGrantSpans(spans: GrantSpan[]): void;
  listGrantSpans(after: GrantSpan | undefined, limit: number): GrantSpan[];
  /** Every span whose prefix is one of these. */
  grantSpansAt(prefixes: string[]): GrantSpan[];
}

const spanId = (key: string, agentId: string) => `${agentId}\u0000${key}`;

/** In memory: MemoryStore's history, and the working copy of a replay. Rows are replaced, never changed in place. */
export class MemoryHistory implements HistoryStore {
  private records = new Map<number, FenceRecord>();
  private open = new Map<string, number>();
  private spans = new Map<string, GrantSpan>();

  clone(): MemoryHistory {
    const copy = new MemoryHistory();
    copy.records = new Map(this.records);
    copy.open = new Map(this.open);
    copy.spans = new Map(this.spans);
    return copy;
  }

  getFenceRecord(token: number) { return this.records.get(token); }
  putFenceRecord(r: FenceRecord) {
    this.records.set(r.token, { ...r });
    if (r.ended === undefined) this.open.set(r.leaseId, r.token);
    else if (this.open.get(r.leaseId) === r.token) this.open.delete(r.leaseId);
  }
  openFenceRecord(leaseId: string) {
    const token = this.open.get(leaseId);
    return token === undefined ? undefined : this.records.get(token);
  }
  openFenceRecords(): FenceRecord[] { return [...this.open.values()].map((t) => this.records.get(t)!); }
  deleteFenceRecords(tokens: number[]) {
    for (const t of tokens) {
      const r = this.records.get(t);
      if (r && this.open.get(r.leaseId) === t) this.open.delete(r.leaseId);
      this.records.delete(t);
    }
  }
  listFenceRecords(after: FenceRecord | undefined, limit: number) {
    const order = (a: FenceRecord, b: FenceRecord) => a.seq - b.seq || a.token - b.token;
    return [...this.records.values()].filter((r) => !after || order(r, after) > 0).sort(order).slice(0, limit);
  }

  getGrantSpan(key: string, agentId: string) { return this.spans.get(spanId(key, agentId)); }
  putGrantSpan(s: GrantSpan) { this.spans.set(spanId(s.key, s.agentId), { ...s }); }
  deleteGrantSpans(spans: GrantSpan[]) { for (const s of spans) this.spans.delete(spanId(s.key, s.agentId)); }
  listGrantSpans(after: GrantSpan | undefined, limit: number) {
    const text = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
    const order = (a: GrantSpan, b: GrantSpan) => a.seq - b.seq || text(a.key, b.key) || text(a.agentId, b.agentId);
    return [...this.spans.values()].filter((s) => !after || order(s, after) > 0).sort(order).slice(0, limit);
  }
  grantSpansAt(prefixes: string[]) {
    const wanted = new Set(prefixes);
    return [...this.spans.values()].filter((s) => wanted.has(s.prefix));
  }
}

/** A working copy over `base`: single reads fall through to it, and only what was written here is listed. */
class HistoryChanges extends MemoryHistory {
  constructor(private base: HistoryStore) { super(); }
  override getFenceRecord(token: number) { return super.getFenceRecord(token) ?? this.base.getFenceRecord(token); }
  override openFenceRecord(leaseId: string) {
    const here = super.openFenceRecord(leaseId);
    if (here) return here;
    const was = this.base.openFenceRecord(leaseId);
    return was && super.getFenceRecord(was.token) ? undefined : was; // ended here since
  }
  override getGrantSpan(key: string, agentId: string) { return super.getGrantSpan(key, agentId) ?? this.base.getGrantSpan(key, agentId); }
  save(): void {
    for (const r of this.listFenceRecords(undefined, Infinity)) this.base.putFenceRecord(r);
    for (const s of this.listGrantSpans(undefined, Infinity)) this.base.putGrantSpan(s);
  }
}

/** Case is always folded, so one index serves a workspace whatever its `pathCase` is, or becomes. It only narrows: coversPath decides. */
const FOLDED: PathOptions = { case: "insensitive" };

/** Where a key's span is filed. An escalation covers every file, and so does a stored key that no longer parses. */
export function spanPrefix(key: string): string {
  const parsed = parsePathKey(key, FOLDED);
  return parsed.ok ? parsed.pattern.literalPrefix.join("/") : "";
}

/** Total length of the prefixes one lookup may build. Far above any real change. */
const MAX_PREFIX_CHARS = 16_000_000;

/**
 * The files (by index) under each prefix a key covering them could be filed at: every ancestor, the file itself, and
 * "" for the root. Undefined for a made-up change so deep that it would build more than MAX_PREFIX_CHARS.
 */
export function filesByPrefix(paths: string[]): Map<string, number[]> | undefined {
  const out = new Map<string, number[]>([["", []]]);
  let budget = MAX_PREFIX_CHARS;
  for (const [i, path] of paths.entries()) {
    const parsed = parseFilePath(path, FOLDED);
    if (!parsed.ok) continue;
    out.get("")!.push(i);
    const full = parsed.segments.join("/");
    let end = -1;
    for (const segment of parsed.segments) {
      end += segment.length + 1;
      budget -= end;
      if (budget < 0) return undefined;
      const prefix = full.slice(0, end);
      const files = out.get(prefix);
      if (files) files.push(i);
      else out.set(prefix, [i]);
    }
  }
  return out;
}

const GRANT_EVENTS: ReadonlySet<string> = new Set(["claim_granted", "escalation_granted", "takeover"]);
const HISTORY_EVENTS: ReadonlySet<string> = new Set([...GRANT_EVENTS, "release", "expire"]);

/** `release` rows say why in their detail (docs/issues/128): none when the agent did it itself. */
function releaseEnd(detail: string | undefined): TokenEnd {
  if (detail === undefined) return "released";
  return detail === "revoked" ? "revoked" : detail === "workspace restored" ? "restored" : "unrecorded";
}

function touchSpan(store: HistoryStore, r: Pick<FenceRecord, "key" | "agentId" | "seq" | "at">, issued?: { token: number; mode?: LeaseMode }): void {
  if (!isPathKey(r.key) && r.key !== ESCALATION_KEY) return; // it can cover no file
  const was = store.getGrantSpan(r.key, r.agentId);
  if (!was && !issued) return;
  const newest = (a: number | undefined, b: number | undefined) => (a === undefined ? b : b === undefined ? a : Math.max(a, b));
  const lastExclusive = newest(was?.lastExclusive, issued && issued.mode !== "shared" ? issued.token : undefined);
  store.putGrantSpan({
    prefix: was?.prefix ?? spanPrefix(r.key),
    key: r.key,
    agentId: r.agentId,
    lastToken: newest(was?.lastToken, issued?.token)!,
    ...(lastExclusive !== undefined ? { lastExclusive } : {}),
    seq: r.seq,
    at: r.at,
  });
}

/** Applies one ledger row, which must have its `seq`. Rows about anything but a lease's grant or end change nothing. */
export function recordHistory(store: HistoryStore, e: LedgerEvent): void {
  if (!HISTORY_EVENTS.has(e.event)) return;
  const { key, agentId, leaseId, fencingToken: token } = e;
  if (key === undefined || agentId === undefined || leaseId === undefined || !token) return; // a pending escalation has token 0
  const row = { seq: e.seq ?? 0, at: e.ts };
  const end = (was: FenceRecord | undefined, ended: TokenEnd, more: Partial<FenceRecord> = {}) => {
    if (!was || was.ended !== undefined) return;
    store.putFenceRecord({ ...was, ...more, ended, endedAt: e.ts, ...row });
    touchSpan(store, { ...was, ...row });
  };

  if (e.event === "release" || e.event === "expire") {
    const ended = e.event === "expire" ? "expired" : releaseEnd(e.detail);
    let was = store.getFenceRecord(token);
    if (!was) {
      // Its grant is gone from the ledger, but this row names all the grant did, except when.
      was = { token, key, agentId, leaseId, ...(e.mode ? { mode: e.mode } : {}), ...row };
      touchSpan(store, was, { token, mode: e.mode });
    }
    end(was, ended, was.mode === undefined && e.mode ? { mode: e.mode } : {});
    return;
  }

  // A grant. An escalation's row has no mode, and it is always exclusive.
  const mode = e.event === "escalation_granted" ? "exclusive" : e.mode;
  if (e.event === "takeover") {
    if (e.previous) end(store.getFenceRecord(e.previous.fencingToken), "superseded", { supersededBy: token });
  } else {
    const current = store.openFenceRecord(leaseId); // a re-claim keeps the lease and replaces its token
    if (current?.token !== token) end(current, "superseded", { supersededBy: token });
  }
  store.putFenceRecord({ token, key, agentId, leaseId, ...(mode ? { mode } : {}), grantedAt: e.ts, ...row });
  touchSpan(store, { key, agentId, ...row }, { token, mode });
}

// ----- The floor, and existing workspaces -----

/**
 * Meta: grants up to this token may be missing from the spans, so a token below it cannot show that nobody was
 * granted its files since. Present once the workspace has a history.
 */
export const HISTORY_FLOOR = "history_floor";
/**
 * Meta: the newest token whose grant is recorded, and its ledger row. A version without a history, after a rollback,
 * issues tokens and leaves these behind, until replayLedger has caught up.
 */
export const HISTORY_TOKEN = "history_token";
export const HISTORY_SEQ = "history_seq";
/** Meta: when ended rows that an open pull request or a live lease keeps past the limits are looked at again. */
const HISTORY_NOT_BEFORE = "history_not_before";
const KEPT_RECHECK_MS = 24 * 60 * 60_000;

/** The newest ledger rows an upgrade reads. Tokens issued before them count as having no record. */
export const REPLAY_ROWS = 100_000;
const REPLAY_PAGE = 1_000;

/**
 * Whether the history says all it can. It does not from the first token on until it has been built (a workspace from
 * before issue 129), nor after a rollback until it has caught up. The merge check cannot use it then: an agent's own
 * leases may be missing from it as well as the later grants. A workspace that never issued a token is complete.
 */
export function historyComplete(store: Store): boolean {
  const last = store.lastFencingToken();
  return last === 0 || (store.getMeta(HISTORY_FLOOR) !== undefined && last <= knownToken(store));
}

export function historyFloor(store: Store): number {
  return store.getMeta(HISTORY_FLOOR) ?? 0;
}

function knownToken(store: Store): number {
  return store.getMeta(HISTORY_TOKEN) ?? 0;
}

function knownUpTo(store: Store, token: number, seq: number): void {
  store.putMeta(HISTORY_TOKEN, token);
  store.putMeta(HISTORY_SEQ, seq);
}

function raiseFloor(store: Store, token: number): void {
  if (token > historyFloor(store)) store.putMeta(HISTORY_FLOOR, token);
}

/** Records a row as it is written, unless earlier rows are still missing: replayLedger then reads this one with them. */
export function recordRow(store: Store, e: LedgerEvent & { seq: number }): void {
  if (store.getMeta(HISTORY_FLOOR) === undefined) {
    if (store.lastFencingToken() > 0) return;
    store.putMeta(HISTORY_FLOOR, 0); // before the first token there is no history to miss
  }
  if (!HISTORY_EVENTS.has(e.event)) return;
  const known = knownToken(store);
  const issued = GRANT_EVENTS.has(e.event) && e.fencingToken !== undefined && e.fencingToken > known;
  if (store.lastFencingToken() > (issued ? known + 1 : known)) return;
  recordHistory(store, e);
  if (issued) knownUpTo(store, e.fencingToken!, e.seq);
}

/**
 * Gives a workspace from before issue 129 its history, from the ledger rows it still has and its live leases. True if
 * it did. After a rollback to a version without one, it adds what that version left out. Call it when a workspace
 * opens, inside a transaction: it happens whole or not at all, so one that is interrupted simply runs again. An empty
 * workspace stays empty (docs/issues/071).
 */
export function replayLedger(store: Store): boolean {
  const last = store.lastFencingToken();
  if (store.getMeta(HISTORY_FLOOR) !== undefined) {
    const known = knownToken(store);
    if (last <= known) return false;
    const changes = new HistoryChanges(store);
    readRows(store, changes, store.getMeta(HISTORY_SEQ) ?? 0, known);
    changes.save();
    const gap = gapAbove(store, known, last);
    if (gap > known) raiseFloor(store, gap);
    return true;
  }
  if (last === 0) {
    // No token yet: recording starts with the first one.
    if (store.ledgerBounds() || store.listAgents().length > 0) store.putMeta(HISTORY_FLOOR, 0);
    return false;
  }
  const history = new HistoryChanges(store);
  readRows(store, history, 0, 0);
  const held = new Set(store.allLeases().map((l) => l.id));
  for (const r of history.openFenceRecords()) if (!held.has(r.leaseId)) history.putFenceRecord({ ...r, ended: "unrecorded" });
  history.save();
  store.putMeta(HISTORY_FLOOR, gapAbove(history, 0, last));
  return true;
}

/** The highest token above `known` that has no record, or `known` if they all have one. */
function gapAbove(history: HistoryStore, known: number, last: number): number {
  let token = last;
  while (token > known && history.getFenceRecord(token)) token--;
  return token;
}

/** Reads the ledger from after `since`, and the live leases whose tokens are above `known`, into `history`. */
function readRows(store: Store, history: HistoryStore, since: number, known: number): void {
  const leases = store.allLeases();
  // The lease itself says its mode, also where its grant row is from before issue 128.
  const modes = new Map(leases.map((l) => [l.fencingToken, l.mode]));
  const bounds = store.ledgerBounds();
  let cursor = Math.max(since, (bounds?.maxSeq ?? 0) - REPLAY_ROWS);
  for (;;) {
    const page = store.readLedger(cursor, REPLAY_PAGE);
    for (const e of page) recordHistory(history, e.mode === undefined && e.fencingToken !== undefined && modes.has(e.fencingToken) ? { ...e, mode: modes.get(e.fencingToken) } : e);
    if (page.length < REPLAY_PAGE) break;
    cursor = page[page.length - 1].seq!;
  }
  for (const l of leases) {
    if (l.fencingToken <= known || history.getFenceRecord(l.fencingToken)) continue;
    const row = { key: l.key, agentId: l.agentId, seq: bounds?.minSeq ?? 0, at: l.grantedAt };
    history.putFenceRecord({ token: l.fencingToken, leaseId: l.id, mode: l.mode, grantedAt: l.grantedAt, ...row });
    touchSpan(history, row, { token: l.fencingToken, mode: l.mode });
  }
  knownUpTo(store, store.lastFencingToken(), bounds?.maxSeq ?? 0);
}

/** After a restore (docs/issues/078): tokens up to `carried` were issued, and their rows are gone with the state that was replaced. */
export function noteRestored(store: Store, carried: number): void {
  // Without a complete history yet, the replay finds the same gap in the token numbers.
  if (!historyComplete(store) || carried <= store.lastFencingToken()) return;
  raiseFloor(store, carried);
  store.putMeta(HISTORY_TOKEN, carried);
}

// ----- Retention -----

/** What the watched pull requests declare and change. The merge check watcher supplies it (docs/issues/129). */
export interface WatchedChanges {
  /** Every declared token of a pull request that names an agent. */
  fences: { agentId: string; fencingToken: number }[];
  /** Whether a watched pull request that names this agent changes a file that this key covers. */
  covers(agentId: string, key: string): boolean;
}

/**
 * Most rows of each table that watched pull requests keep past the ledger's limits, in one workspace. Past it the
 * oldest go: tokens whose later grants are then unknown fail as `history_incomplete`.
 */
export const MAX_WATCHED_HISTORY = 10_000;
const SCAN_PAGE = 1_000;
const LOST_LEASES_KEY = ALL_PATHS.key;

export interface HistoryLimits {
  /** Rows up to this sequence number are over the ledger's row cap. */
  capLine: number;
  /** Rows stamped before this are over its age limit. */
  ageLine: number;
}

export interface HistoryPrune {
  deleted: number;
  more: boolean;
  /** Watched pull requests lost history to MAX_WATCHED_HISTORY, so their answers may change. */
  dropped: boolean;
}

/**
 * Deletes history past the ledger's limits, a batch at a time. Kept past them: what a live lease needs, and for
 * watched pull requests the declared tokens, their agent's own leases on the changed files, and the newest grant of
 * each key and agent since the oldest of those tokens that could still pass. Call it inside a transaction.
 */
export function pruneHistory(store: Store, now: number, limits: HistoryLimits, watched: WatchedChanges | undefined): HistoryPrune {
  const over = (r: { seq: number; at: number }) => r.seq <= limits.capLine || r.at < limits.ageLine;
  const leases = store.allLeases();
  const asked = new Map<string, boolean>();
  const covers = (agentId: string, key: string): boolean => {
    if (!watched || !isPathKey(key)) return false;
    const id = spanId(key, agentId);
    let known = asked.get(id);
    if (known === undefined) asked.set(id, (known = watched.covers(agentId, key)));
    return known;
  };
  const floor = historyFloor(store);
  let more = false;
  let deleted = 0;
  let waiting = 0;
  let dropped = false;

  // Later grants matter from the oldest token on that could still pass: one that is declared, or that the check can suggest.
  let since = Infinity;
  const mayPass = (token: number | undefined, agentId: string) => {
    if (token === undefined || token >= since || token < floor) return;
    const r = store.getFenceRecord(token);
    if (r?.agentId === agentId && (r.ended === undefined || r.ended === "released")) since = token;
  };
  const declared = new Set<number>();
  for (const f of watched?.fences ?? []) {
    declared.add(f.fencingToken);
    mayPass(f.fencingToken, f.agentId);
  }
  for (const l of leases) if (covers(l.agentId, l.key)) mayPass(l.fencingToken, l.agentId);
  if (watched) {
    scan(store.listGrantSpans.bind(store), over, (s) => {
      if (covers(s.agentId, s.key)) mayPass(s.lastExclusive, s.agentId);
      return true;
    });
  }

  const current = new Set(leases.map((l) => l.fencingToken));
  {
    const doomed: number[] = [];
    const own: number[] = [];
    const named: number[] = [];
    scan(store.listFenceRecords.bind(store), over, (r) => {
      if (current.has(r.token)) waiting++;
      else if (declared.has(r.token)) named.push(r.token);
      else if (covers(r.agentId, r.key)) own.push(r.token);
      else if (doomed.length < PRUNE_BATCH) doomed.push(r.token);
      else return (more = true), false;
      return true;
    });
    // The oldest first, and a declared token only once nothing else is left to drop.
    const excess = [...own, ...named].slice(0, Math.max(0, own.length + named.length - MAX_WATCHED_HISTORY));
    dropped ||= excess.length > 0;
    waiting += own.length + named.length - excess.length;
    deleted += doomed.length + excess.length;
    store.deleteFenceRecords([...doomed, ...excess]);
  }

  const holding = new Set(leases.map((l) => spanId(l.key, l.agentId)));
  {
    const doomed: GrantSpan[] = [];
    const own: GrantSpan[] = [];
    const later: GrantSpan[] = [];
    scan(store.listGrantSpans.bind(store), over, (s) => {
      // A span on every file may stand for dropped ones (below): there is one per agent, and it is not up for dropping.
      if (holding.has(spanId(s.key, s.agentId)) || (s.key === LOST_LEASES_KEY && covers(s.agentId, s.key))) waiting++;
      else if (covers(s.agentId, s.key)) own.push(s);
      else if (s.lastExclusive !== undefined && s.lastExclusive > since) later.push(s);
      else if (doomed.length < PRUNE_BATCH) doomed.push(s);
      else return (more = true), false;
      return true;
    });
    const excess = Math.max(0, later.length + own.length - MAX_WATCHED_HISTORY);
    const oldLater = later.slice(0, excess);
    const oldOwn = own.slice(0, excess - oldLater.length);
    dropped ||= excess > 0;
    waiting += later.length + own.length - oldLater.length - oldOwn.length;
    const gone = [...doomed, ...oldLater, ...oldOwn];
    deleted += gone.length;
    store.deleteGrantSpans(gone);
    raiseFloor(store, gone.reduce((max, s) => Math.max(max, s.lastExclusive ?? 0), 0));
    // Without a trace, "this agent leased that file" would turn into "it never did", and a failure into a pass.
    // So what is dropped here is remembered as one lease on every file, which asks for more tokens, never fewer.
    for (const s of oldOwn) touchSpan(store, { key: LOST_LEASES_KEY, agentId: s.agentId, seq: s.seq, at: s.at }, { token: s.lastToken, mode: "shared" });
  }

  store.putMeta(HISTORY_NOT_BEFORE, waiting > 0 && !more ? now + KEPT_RECHECK_MS : 0);
  return { deleted, more, dropped };
}

/** Walks the rows over the limits, oldest first, until `visit` says stop. */
function scan<T extends { seq: number; at: number }>(list: (after: T | undefined, limit: number) => T[], over: (row: T) => boolean, visit: (row: T) => boolean): void {
  for (let after: T | undefined; ; ) {
    const page = list(after, SCAN_PAGE);
    for (const row of page) if (!over(row) || !visit(row)) return;
    if (page.length < SCAN_PAGE) return;
    after = page[page.length - 1];
  }
}

/** When history next passes a limit, for the alarm. Two indexed reads. */
export function nextHistoryPrune(store: Store, now: number, maxAgeMs: number | null, capLine: number): number | undefined {
  let due: number | undefined;
  for (const oldest of [store.listFenceRecords(undefined, 1)[0], store.listGrantSpans(undefined, 1)[0]]) {
    if (!oldest) continue;
    const at = oldest.seq <= capLine ? now : maxAgeMs === null ? undefined : oldest.at + maxAgeMs + 1;
    if (at !== undefined && (due === undefined || at < due)) due = at;
  }
  return due === undefined ? undefined : Math.max(due, store.getMeta(HISTORY_NOT_BEFORE) ?? 0);
}

/** A changed policy takes effect at once. */
export function resetHistoryPause(store: Store): void {
  store.putMeta(HISTORY_NOT_BEFORE, 0);
}
