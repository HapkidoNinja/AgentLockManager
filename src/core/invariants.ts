import type { ApprovalRecord } from "./approvals";
import { ALL_PATHS, isPathKey, parsePathKey, pathsOverlap, type PathCase } from "./paths";
import type { Store } from "./store";
import { ESCALATION_KEY, type Lease, type LedgerEvent } from "./types";

/**
 * Correctness check of one workspace's stored state (docs/issues/075, docs/design.md "Verify").
 * It reads and never writes: it is the monitor's second opinion on the engine's own rules, so a bug
 * or a damaged store shows up as an alert instead of a surprise. The engine is not used; this file
 * only knows what the rules promise.
 *
 *  1. Fencing tokens rise strictly. Each grant, takeover and escalation grant in the ledger carries a token
 *     higher than every earlier one, and no two live leases share a token (design rule 5).
 *  2. No two agents hold overlapping live leases when either is exclusive (design rule 2 and the lock itself).
 *  3. Ledger sequence numbers have no unexplained gaps: a missing number must be covered by a `ledger_pruned` row
 *     (retention) or a `workspace_restored` row (docs/issues/078: the rows after the restored moment). An
 *     `approval_rows_pruned` row explains one too. Before the oldest row of the ledger's own table there are only
 *     approval rows, which are kept longer: between those, numbers are missing by design.
 *  4. Each key that needs an approval is in one state: not approved and frozen at once, its version is that of its latest
 *     change, and every open freeze has its row. The ledger rows that explain that state are never deleted.
 */

export type InvariantName = "fencing_rising" | "fencing_unique" | "exclusive_overlap" | "ledger_gap" | "approval_state";

export interface Violation {
  invariant: InvariantName;
  /** Plain text built from ids, keys and numbers the service wrote. Never agent-written text. */
  message: string;
}

export interface VerifyReport {
  ok: boolean;
  /** Service time of the check. */
  checkedAt: number;
  liveLeases: number;
  ledgerRows: number;
  /** At most MAX_VIOLATIONS are listed; `violationCount` is the true number. */
  violations: Violation[];
  violationCount: number;
}

export interface VerifyInput {
  now: number;
  leases: Lease[];
  /** The ledger, oldest first, as stored. */
  ledger: LedgerEvent[];
  /** The oldest number in the ledger's own table: gaps count from here on. Infinity if it is empty. Absent: all gaps count. */
  gapsFrom?: number;
  pathCase?: PathCase;
  /** Each with the number of rows of its open freezes, and with the ledger numbers that should have a row about the key and have none. */
  approvals?: { record: ApprovalRecord; freezes: number; missing?: number[] }[];
}

export const MAX_VIOLATIONS = 50;

/** Events whose `fencingToken` is a newly issued token. `upgrade` repeats its grant's token, so it is not one. */
const TOKEN_ISSUING = new Set(["claim_granted", "takeover", "escalation_granted"]);

/** Each is the latest change of its key until the next one. */
const APPROVAL_EVENTS = new Set(["approval_required", "approval_given", "approval_frozen", "approval_cancelled", "approval_not_required"]);

export function verifyInvariants(input: VerifyInput): VerifyReport {
  const violations: Violation[] = [];
  let count = 0;
  const add = (invariant: InvariantName, message: string) => {
    count++;
    if (violations.length < MAX_VIOLATIONS) violations.push({ invariant, message });
  };

  const live = input.leases.filter((l) => Number(l.heartbeatAt) + Number(l.ttlMs) > input.now);

  // 1. Fencing tokens.
  let highest = 0;
  let highestSeq: number | undefined;
  for (const e of input.ledger) {
    if (!TOKEN_ISSUING.has(e.event) || typeof e.fencingToken !== "number" || e.fencingToken <= 0) continue;
    if (e.fencingToken <= highest) add("fencing_rising", `ledger seq ${e.seq} (${e.event}) has fencing token ${e.fencingToken}, not above ${highest} from seq ${highestSeq}`);
    else {
      highest = e.fencingToken;
      highestSeq = e.seq;
    }
  }
  const byToken = new Map<number, Lease>();
  for (const l of live) {
    if (l.key === ESCALATION_KEY && l.fencingToken === 0) continue; // a pending escalation has no token yet
    const other = byToken.get(l.fencingToken);
    if (other) add("fencing_unique", `live leases ${other.id} and ${l.id} share fencing token ${l.fencingToken}`);
    else byToken.set(l.fencingToken, l);
  }

  // 2. No overlapping live exclusive leases held by different agents.
  const opts = { case: input.pathCase ?? "sensitive" };
  const pattern = (key: string) => {
    const p = parsePathKey(key, opts);
    return p.ok ? p.pattern : ALL_PATHS; // the engine treats a stored key that does not parse as covering every path
  };
  const held = live.filter((l) => l.key !== ESCALATION_KEY);
  const patterns = new Map(held.filter((l) => isPathKey(l.key)).map((l) => [l.id, pattern(l.key)]));
  for (let i = 0; i < held.length; i++) {
    for (let j = i + 1; j < held.length; j++) {
      const a = held[i];
      const b = held[j];
      if (a.agentId === b.agentId) continue; // an agent never blocks itself
      if (a.mode !== "exclusive" && b.mode !== "exclusive") continue;
      const overlap = isPathKey(a.key) && isPathKey(b.key) ? pathsOverlap(patterns.get(a.id)!, patterns.get(b.id)!) : a.key === b.key;
      if (overlap) add("exclusive_overlap", `live leases ${a.id} (${a.key}, ${a.mode}) and ${b.id} (${b.key}, ${b.mode}) overlap and are held by different agents`);
    }
  }

  // 3. Ledger gaps.
  const explains = new Set(["ledger_pruned", "approval_rows_pruned", "workspace_restored"]);
  const pruned = input.ledger.filter((e) => explains.has(e.event)).map((e) => prunedRange(e.detail)).filter((r): r is [number, number] => r !== undefined);
  const explained = (seq: number) => pruned.some(([from, to]) => seq >= from && seq <= to);
  const reportGap = (from: number, to: number) => {
    // Report a gap once, by its first unexplained number, and as a range.
    let start: number | undefined;
    for (let s = from; s <= to + 1; s++) {
      const bad = s <= to && !explained(s);
      if (bad && start === undefined) start = s;
      if (!bad && start !== undefined) {
        add("ledger_gap", `ledger seq ${start === s - 1 ? start : `${start} to ${s - 1}`} is missing and no row about retention or a restore explains it`);
        start = undefined;
      }
    }
  };
  // Rows before the first one still stored were removed oldest first by retention, whose summaries may be gone too: not a fault.
  let prev: number | undefined;
  for (const e of input.ledger) {
    const seq = e.seq ?? 0;
    if (prev !== undefined) {
      if (seq <= prev) add("ledger_gap", `ledger seq ${seq} does not rise after ${prev}`);
      else if (seq > prev + 1 && prev >= (input.gapsFrom ?? 0)) reportGap(prev + 1, seq - 1);
    }
    prev = seq;
  }

  // 4. Approvals. The newest row about a key tells what its record must say. It may be older than the rows that were read.
  const latest = new Map<string, LedgerEvent>();
  for (const e of input.ledger) if (e.key !== undefined && APPROVAL_EVENTS.has(e.event)) latest.set(e.key, e);
  for (const { record: r, freezes, missing } of input.approvals ?? []) {
    const wrong = (what: string) => add("approval_state", `the approval of ${r.key} (version ${r.version}) ${what}`);
    const row = latest.get(r.key);
    latest.delete(r.key);
    if (row && (row.seq! > r.version || row.event === "approval_not_required")) wrong(`does not match its latest ledger row, seq ${row.seq} (${row.event})`);
    if (r.damaged) wrong("is damaged. It counts as closed until somebody opens the key");
    if (r.freezes.some((e, i) => i > 0 && e.first <= r.freezes[i - 1].version)) wrong("has entries of freezes that overlap");
    if (r.open && r.freezes.length > 0) wrong("is both in force and frozen");
    if (r.open && r.open.version !== r.version) wrong(`is in force at version ${r.open.version}, which is not the latest change`);
    if (r.freezes.length > 0 && r.freezes[r.freezes.length - 1].version !== r.version) wrong("is frozen, and its latest change is not its latest freeze");
    const expected = r.freezes.reduce((n, e) => n + e.count - (e.lost ?? 0), 0);
    if (freezes !== expected) wrong(`has ${freezes} rows of open freezes instead of ${expected}`);
    if (missing?.length) wrong(`has lost ${missing.length} of the ledger rows that explain its state, first seq ${missing[0]}`);
  }
  for (const [key, row] of latest) {
    if (row.event !== "approval_not_required") add("approval_state", `ledger seq ${row.seq} (${row.event}) says that ${key} needs an approval, and it has no record`);
  }

  return { ok: count === 0, checkedAt: input.now, liveLeases: live.length, ledgerRows: input.ledger.length, violations, violationCount: count };
}

/** "deleted 3 ledger row(s), seq 4 to 9; ..." -> [4, 9]. The engine writes this text itself. A restore's reason, a person's text, comes after it and is not read. */
function prunedRange(detail: string | undefined): [number, number] | undefined {
  const m = /seq (\d+) to (\d+)/.exec((detail ?? "").split("; reason: ")[0]);
  return m ? [Number(m[1]), Number(m[2])] : undefined;
}

/** Most ledger rows one verify reads. Retention keeps the ledger bounded far below it; beyond it the newest rows are checked. */
export const VERIFY_LEDGER_LIMIT = 50_000;

/** Reads a store and verifies it. Read-only: a Store's reads never change it. */
export function verifyStore(store: Store, now: number): VerifyReport {
  const ledger: LedgerEvent[] = [];
  const bounds = store.ledgerBounds();
  let cursor = bounds ? Math.max(0, bounds.maxSeq - VERIFY_LEDGER_LIMIT) : 0;
  for (;;) {
    const page = store.readLedger(cursor, 500);
    if (page.length === 0) break;
    ledger.push(...page);
    cursor = page[page.length - 1].seq ?? cursor;
  }
  const pathCase = store.getSetting("pathCase") === "insensitive" ? "insensitive" : "sensitive";
  const read = new Map(ledger.map((e) => [e.seq!, e]));
  const approvals = store.listApprovals().map((record) => {
    const freezes = store.freezesOf(record.key);
    return { record, freezes: freezes.length, missing: missingRows(store, record, freezes.map((f) => f.version), read) };
  });
  return verifyInvariants({ now, leases: store.allLeases(), ledger, gapsFrom: bounds?.minSeq ?? Infinity, pathCase, approvals });
}

/**
 * The numbers of a key's latest change and of its open freezes that have no ledger row about the key. Each is looked up by its
 * number, because a quiet key's rows can be older than the newest ones that were read (`read`). Below the newest restore a row
 * may be missing: the restore lost it, and its own row says so.
 */
function missingRows(store: Store, { key, version, damaged }: ApprovalRecord, freezes: number[], read: ReadonlyMap<number, LedgerEvent>): number[] {
  const wanted = [...new Set([...freezes, ...(damaged ? [] : [version])])]; // the version of a damaged record is a guess
  const about = (e: LedgerEvent | undefined) => e !== undefined && e.key === key && APPROVAL_EVENTS.has(e.event);
  const unread = wanted.filter((seq) => !about(read.get(seq)));
  if (unread.length === 0) return [];
  const found = new Set(store.ledgerRowsAt(unread).filter(about).map((e) => e.seq!));
  const restored = store.newestRestoreSeq() ?? 0;
  return unread.filter((seq) => !found.has(seq) && seq > restored).sort((a, b) => a - b);
}
