import { InputError } from "./limits";
import type { Store } from "./store";
import type { ChangeCheckResult, LedgerEvent, MetricCounts, MetricsReport } from "./types";

export type { MetricCounts, MetricsReport };

// Pilot success metrics (docs/issues/087, docs/pilot/metrics.md, docs/design.md "Pilot metrics").
//
// Everything here is derived from the ledger, so it asks nothing new of any client. A report holds
// times and counts only: no resource keys, names, purposes, details or file paths.
//
// Retention prunes the ledger sooner (30 days by default) than a report looks back (90), so the
// counts are kept in one small bucket per UTC day, rolled forward before any row is deleted
// (rollUpMetrics, called by the engine's prune). A report adds the rows not rolled forward yet.
//
// A day's bucket holds the ids of the agents active that day, so it has an age limit of its own
// (docs/issues/112): the same prune run deletes it once no report can reach back to it (expireMetrics).

const DAY = 86_400_000;

export const DEFAULT_METRICS_DAYS = 7;
export const MAX_METRICS_DAYS = 90;
/** Day buckets are a ring of this many settings, so storage stays bounded. More than MAX_METRICS_DAYS. */
const SLOTS = 100;
/**
 * Age limit of a day bucket, in UTC days, today included: the longest window a report may ask for
 * (docs/pilot/metrics.md reads the whole pilot with `--days 90`). An older one can never be read again.
 */
export const METRICS_KEEP_DAYS = MAX_METRICS_DAYS;
/** Most lease hold times kept for one day. The median uses these; `holds` still counts every one. */
export const MAX_HOLD_SAMPLES_PER_DAY = 2000;
/** Most ledger rows one roll-forward reads, so a prune run stays short. The rest wait for the next. */
export const ROLLUP_BATCH = 5000;

const READ_BATCH = 500;
const CURSOR = "metrics_cursor";
const SINCE = "metrics_since";
const OPEN = "metrics_open";
/** When the oldest day bucket passes the age limit; NONE_STORED when there is none. Absent on data from before issue 112. */
const EXPIRES = "metrics_expires";
const NONE_STORED = 0;
const slotName = (day: number) => `metrics_day_${day % SLOTS}`;
/** The first moment at which no report includes `day` any more. */
const expiryOf = (day: number) => (day + METRICS_KEEP_DAYS) * DAY;

/** What one merge check verdict was, as its `merge_check` ledger row records it. */
export type MergeVerdict = "passed" | "blocked" | "failed";

/**
 * `blocked` means leases blocked the change: another agent's live lease or escalation covers it,
 * a fencing token it declares does not pass, or a file it changes needs one. Any other refusal (the
 * gate, an input the engine refused, a token history not built yet) is `failed`. No result at all means the check could not be run.
 */
export function mergeVerdict(result: ChangeCheckResult | undefined): MergeVerdict {
  if (!result) return "failed";
  if (result.ok) return "passed";
  return result.blocking.length > 0 || result.escalation?.blocks || result.fences.some((f) => !f.valid) || result.needsToken ? "blocked" : "failed";
}

interface DayBucket {
  day: number;
  claimsGranted: number;
  conflictsRefused: number;
  upgradeConflicts: number;
  rankViolations: number;
  takeoversServer: number;
  takeoversClient: number;
  escalationsRequested: number;
  escalationsGranted: number;
  mergePassed: number;
  mergeBlocked: number;
  mergeFailed: number;
  gatePassed: number;
  gateFailed: number;
  gatePending: number;
  agents: string[];
  holds: number;
  holdMs: number[];
}

/** Leases granted and not yet ended, by lease id: when it started, who holds it, on what. */
type OpenLeases = Record<string, [start: number, agentId: string, key: string]>;

function emptyBucket(day: number): DayBucket {
  return {
    day, claimsGranted: 0, conflictsRefused: 0, upgradeConflicts: 0, rankViolations: 0, takeoversServer: 0, takeoversClient: 0,
    escalationsRequested: 0, escalationsGranted: 0, mergePassed: 0, mergeBlocked: 0, mergeFailed: 0, gatePassed: 0, gateFailed: 0,
    gatePending: 0, agents: [], holds: 0, holdMs: [],
  };
}

/** Rows an agent's own request causes. Admin and service rows about an agent are not activity. */
const AGENT_ACTIVITY: ReadonlySet<string> = new Set([
  "claim_granted", "claim_denied", "upgrade", "heartbeat", "release", "takeover", "takeover_denied", "gate_result",
  "escalation_requested", "escalation_granted", "escalation_denied", "agent_back", "agent_signed_off",
]);

/** `alm doctor` claims and releases a key under this to check a setup (issue 082). Not agent work: its rows are not counted. */
const DIAGNOSTIC_KEYS = "path:~alm-doctor/";

function readJson<T>(text: string | undefined): T | undefined {
  if (!text) return undefined;
  try {
    return JSON.parse(text) as T;
  } catch {
    return undefined;
  }
}

/** Day buckets and open leases, loaded from the store as rows need them. Nothing is written until save(). */
class Tally {
  private readonly days = new Map<number, DayBucket>();
  private readonly changed = new Set<number>();
  private open?: OpenLeases;

  constructor(private readonly store: Store) {}

  bucket(day: number): DayBucket {
    let b = this.days.get(day);
    if (!b) {
      const stored = readJson<DayBucket>(this.store.getSetting(slotName(day)));
      b = stored?.day === day ? stored : emptyBucket(day);
      this.days.set(day, b);
    }
    return b;
  }

  add(e: LedgerEvent): void {
    if (e.key?.startsWith(DIAGNOSTIC_KEYS)) return;
    const day = Math.floor(e.ts / DAY);
    const b = this.bucket(day);
    this.changed.add(day);
    const detail = e.detail ?? "";
    if (e.agentId && AGENT_ACTIVITY.has(e.event) && detail !== "revoked" && !b.agents.includes(e.agentId)) b.agents.push(e.agentId);

    switch (e.event) {
      case "claim_granted": {
        b.claimsGranted++;
        // A re-claim or upgrade keeps the lease id: the hold started with the first grant.
        if (e.leaseId && e.agentId && e.key) this.leases()[e.leaseId] ??= [e.ts, e.agentId, e.key];
        break;
      }
      case "claim_denied": {
        // A refused batch claim appends to the reason, after a "; " (issue 096).
        const reason = detail.split(";")[0];
        if (reason === "conflict") b.conflictsRefused++;
        else if (reason === "upgrade_conflict") b.upgradeConflicts++;
        else if (detail.startsWith("rank_violation")) b.rankViolations++;
        break;
      }
      case "takeover_denied":
      case "escalation_denied":
        if (detail.startsWith("rank_violation")) b.rankViolations++;
        break;
      case "release":
      case "expire":
        if (e.leaseId) this.end(b, e.leaseId, e.ts);
        break;
      case "takeover": {
        if (e.probe?.source === "server") b.takeoversServer++;
        else b.takeoversClient++;
        // The row names the new lease. The one it replaced is the previous holder's on the same key.
        const from = detail.replace(/^from /, "");
        const old = Object.entries(this.leases()).find(([, [, agentId, key]]) => agentId === from && key === e.key);
        if (old) this.end(b, old[0], e.ts);
        if (e.leaseId && e.agentId && e.key) this.leases()[e.leaseId] = [e.ts, e.agentId, e.key];
        break;
      }
      case "escalation_requested":
        b.escalationsRequested++;
        break;
      case "escalation_granted":
        b.escalationsGranted++;
        break;
      case "merge_check": {
        const verdict = detail.split(" ")[1];
        if (verdict === "passed") b.mergePassed++;
        else if (verdict === "blocked") b.mergeBlocked++;
        else if (verdict === "failed") b.mergeFailed++;
        break;
      }
      case "gate_result": {
        const status = detail.split(" ")[1];
        if (status === "passed") b.gatePassed++;
        else if (status === "failed") b.gateFailed++;
        else if (status === "pending") b.gatePending++;
        break;
      }
    }
  }

  private end(b: DayBucket, leaseId: string, at: number): void {
    const open = this.leases();
    const lease = open[leaseId];
    if (!lease) return; // an escalation, or granted before metrics could see it
    delete open[leaseId];
    b.holds++;
    if (b.holdMs.length < MAX_HOLD_SAMPLES_PER_DAY) b.holdMs.push(Math.max(0, at - lease[0]));
  }

  private leases(): OpenLeases {
    return (this.open ??= readJson<OpenLeases>(this.store.getSetting(OPEN)) ?? {});
  }

  save(): void {
    // Unknown (buckets from before issue 112) stays unknown until expireMetrics has looked at them all.
    const known = this.store.getMeta(EXPIRES) ?? (this.store.getMeta(CURSOR) === undefined ? NONE_STORED : undefined);
    if (known !== undefined && this.changed.size > 0) {
      const first = expiryOf(Math.min(...this.changed));
      this.store.putMeta(EXPIRES, known === NONE_STORED ? first : Math.min(known, first));
    }
    for (const day of this.changed) this.store.putSetting(slotName(day), JSON.stringify(this.days.get(day)));
    this.changed.clear();
    if (this.open) this.store.putSetting(OPEN, JSON.stringify(this.open));
  }
}

/** Feeds `tally` the rows after `cursor`, at most `limit`. Returns the last one read, and whether more remain. */
function replay(store: Store, tally: Tally, cursor: number, limit: number): { through: number; first?: LedgerEvent; more: boolean } {
  let through = cursor;
  let first: LedgerEvent | undefined;
  let read = 0;
  while (read < limit) {
    const want = Math.min(READ_BATCH, limit - read);
    const page = store.readLedger(through, want);
    for (const e of page) {
      first ??= e;
      tally.add(e);
      through = e.seq ?? through;
    }
    read += page.length;
    if (page.length < want) return { through, first, more: false };
  }
  return { through, first, more: store.readLedger(through, 1).length > 0 };
}

/**
 * Adds the ledger rows not yet counted to the day buckets. Call it inside a transaction, before
 * deleting ledger rows, and delete none after `through`: they are not counted yet.
 */
export function rollUpMetrics(store: Store, limit: number = ROLLUP_BATCH): { through: number; more: boolean } {
  const tally = new Tally(store);
  const done = replay(store, tally, store.getMeta(CURSOR) ?? 0, limit);
  if (done.first) {
    tally.save();
    store.putMeta(CURSOR, done.through);
    if (store.getMeta(SINCE) === undefined) store.putMeta(SINCE, done.first.ts);
  }
  return { through: done.through, more: done.more };
}

/** When expireMetrics next has something to delete, or undefined if no day bucket is stored. Two indexed reads. */
export function nextMetricsExpiry(store: Store): number | undefined {
  const at = store.getMeta(EXPIRES);
  // Rolled up before issue 112: what is stored, and how old it is, is not known yet. Look now.
  if (at === undefined) return store.getMeta(CURSOR) === undefined ? undefined : 0;
  return at === NONE_STORED ? undefined : at;
}

/**
 * Deletes the day buckets past the age limit, and any that cannot be read, since no report can use one and its age
 * is unknown. Call it inside a transaction, after rollUpMetrics: rows counted late can add to a day that is
 * already past the limit. Returns how many were deleted.
 */
export function expireMetrics(store: Store, now: number): number {
  const due = nextMetricsExpiry(store);
  if (due === undefined || due > now) return 0;
  let deleted = 0;
  let next: number | undefined;
  for (let slot = 0; slot < SLOTS; slot++) {
    const text = store.getSetting(slotName(slot));
    if (text === undefined) continue;
    const day = readJson<DayBucket>(text)?.day;
    const at = typeof day === "number" && Number.isSafeInteger(day) ? expiryOf(day) : -Infinity;
    if (at <= now) {
      store.deleteSetting(slotName(slot));
      deleted++;
    } else {
      next = Math.min(next ?? at, at);
    }
  }
  store.putMeta(EXPIRES, next ?? NONE_STORED);
  return deleted;
}

/** The window in days, from a query value. Absent means the default. */
export function checkMetricsDays(input: unknown): number {
  if (input === undefined || input === null) return DEFAULT_METRICS_DAYS;
  const days = typeof input === "number" ? input : typeof input === "string" && /^\d{1,4}$/.test(input) ? Number(input) : NaN;
  if (!Number.isInteger(days) || days < 1 || days > MAX_METRICS_DAYS) {
    throw new InputError("days", `days must be a whole number from 1 to ${MAX_METRICS_DAYS}.`);
  }
  return days;
}

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}

function summarize(buckets: DayBucket[]): MetricCounts {
  const sum = (field: (b: DayBucket) => number) => buckets.reduce((n, b) => n + field(b), 0);
  return {
    claimsGranted: sum((b) => b.claimsGranted),
    conflictsRefused: sum((b) => b.conflictsRefused),
    upgradeConflicts: sum((b) => b.upgradeConflicts),
    rankViolations: sum((b) => b.rankViolations),
    takeovers: { serverProbed: sum((b) => b.takeoversServer), clientAsserted: sum((b) => b.takeoversClient) },
    escalations: { requested: sum((b) => b.escalationsRequested), granted: sum((b) => b.escalationsGranted) },
    mergeChecks: { passed: sum((b) => b.mergePassed), blockedByLeases: sum((b) => b.mergeBlocked), failedOther: sum((b) => b.mergeFailed) },
    gateResults: { passed: sum((b) => b.gatePassed), failed: sum((b) => b.gateFailed), pending: sum((b) => b.gatePending) },
    activeAgents: new Set(buckets.flatMap((b) => b.agents)).size,
    holds: sum((b) => b.holds),
    medianHoldMs: median(buckets.flatMap((b) => b.holdMs)),
  };
}

/** Days since 1970-01-01, a Thursday, of the Monday of `day`'s week. */
const mondayOf = (day: number) => day - ((day + 3) % 7);

/** The report for the last `days` UTC days up to `now`. Reads only. */
export function metricsReport(store: Store, now: number, daysInput?: unknown): MetricsReport {
  const days = checkMetricsDays(daysInput);
  const today = Math.floor(now / DAY);
  const firstDay = today - days + 1;

  const tally = new Tally(store);
  const tail = replay(store, tally, store.getMeta(CURSOR) ?? 0, Number.MAX_SAFE_INTEGER);
  const buckets = Array.from({ length: days }, (_, i) => tally.bucket(firstDay + i));

  const weeks: MetricsReport["weeks"] = [];
  for (let monday = mondayOf(firstDay); monday <= today; monday += 7) {
    const from = Math.max(monday, firstDay);
    weeks.push({
      weekOf: new Date(monday * DAY).toISOString().slice(0, 10),
      from: from * DAY,
      to: Math.min((monday + 7) * DAY, now),
      ...summarize(buckets.filter((b) => mondayOf(b.day) === monday)),
    });
  }
  return {
    generatedAt: now,
    window: { days, from: firstDay * DAY, to: now },
    coveredFrom: store.getMeta(SINCE) ?? tail.first?.ts ?? null,
    totals: summarize(buckets),
    weeks,
  };
}
