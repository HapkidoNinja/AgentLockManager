import type { Store } from "./store";
import {
  APPROVAL_LIMITS,
  APPROVAL_NONCES,
  ApprovalRefusedError,
  approvalStatus,
  checkApprovalKey,
  checkApprove,
  checkClosing,
  checkFreeze,
  checkSight,
  checkWaive,
  mergeApproval,
  type ApprovalAnswer,
  type ApprovalInput,
  type ApprovalRecord,
  type ApprovalState,
  type ApproveAnswer,
  type CancelAnswer,
  type CarriedApproval,
  type FreezeAnswer,
  type FreezeEntry,
  type FreezeReason,
  type RequireAnswer,
  type WaiveAnswer,
} from "./approvals";
import {
  checkDescription,
  checkEta,
  checkGateDetail,
  checkId,
  checkKey,
  checkLabel,
  checkMeta,
  checkMode,
  checkModes,
  checkName,
  checkNonce,
  checkPurpose,
  checkRank,
  checkReason,
  checkSha,
  checkTtl,
  clampDetail,
  InputError,
} from "./limits";
import {
  checkEpoch,
  checkGrantLife,
  checkTargetKeys,
  checkTargetName,
  GRANT_LIMITS,
  grantTargetInfo,
  newGrantKey,
  type GrantDecision,
  type GrantTarget,
} from "./grants";
import { expireMetrics, metricsReport, nextMetricsExpiry, rollUpMetrics, type MergeVerdict } from "./metrics";
import { describeTarget, type RestoreCarry, type RestoreTarget } from "./restore";
import {
  APPROVAL_ROW_EVENTS,
  APPROVAL_ROW_LIMITS,
  applyRetention,
  LEDGER_LIMITS,
  nextApprovalRowsPrune,
  pruneApprovalRows,
  retentionChanges,
  PRUNE_BATCH,
  PRUNE_CONTINUE_MS,
  PRUNE_INTERVAL_MS,
  readRetention,
  resetApprovalRowsPause,
  storedLimits,
  type PruneResult,
  type RetentionPolicy,
} from "./retention";
import {
  ALL_PATHS,
  canonicalPath,
  comparePathKeys,
  coversPath,
  isPathKey,
  parseFilePath,
  parsePathKey,
  PATH_CASES,
  pathsOverlap,
  patternCovers,
  samePathKey,
  subtreeBefore,
  type PathCase,
  type PathOptions,
  type PathPattern,
} from "./paths";
import { DEFAULT_TENANT, equalHashes } from "./tenancy";
import { lasted } from "./slack";
import {
  byAge, checkWaitAsk, checkWaiting, checkWaitQueue, estimateOf, finishOf, freshUntil, keysOf, later, overlapFinder, passing, readWaiting, readWaitQueue, WAIT_LIMITS, Waits,
  type Behind, type Blockers, type Finish, type InLine, type WaitHost, type WaitRecord,
} from "./waiting";
import {
  applyReachability,
  CONTACT_RESOLUTION_MS,
  reachabilityChanges,
  reachabilityState,
  readReachability,
  type ReachabilityPolicy,
} from "./reachability";
import {
  checkPageNumber,
  checkRefusal,
  NOT_VALID,
  REFUSAL_LIMITS,
  refusalAgeLine,
  refusalPruneAt,
  TRUSTED_RESOURCE_META,
} from "./refusals";
import {
  filesByPrefix,
  historyComplete,
  historyFloor,
  nextHistoryPrune,
  noteRestored,
  pruneHistory,
  recordRow,
  resetHistoryPause,
  spanPrefix,
  type GrantSpan,
  type WatchedChanges,
} from "./token-history";
import {
  checkProbePrefix,
  checkProbeRetries,
  checkProbeTimeout,
  checkProbeUrl,
  combineProbeOutcomes,
  describeServerProbe,
  probeCovers,
  sameProbePrefix,
  probeHost,
  PROBE_LIMITS,
  type ProbeEvidence,
  type ProbeInfo,
  type ProbeOutcome,
  type ProbeSpec,
} from "./probes";
import {
  DEFAULT_CONFIG,
  ESCALATION_KEY,
  ESCALATION_RANK,
  GATE_STATUSES,
  LEDGER_EVENTS,
  MERGE_GATE_MODES,
  type Agent,
  type AgentReachability,
  type BatchClaimResult,
  type ChangeActorStatus,
  type ChangeCheckRequest,
  type ChangeCheckResult,
  type ChangeHolder,
  type ChangeEscalation,
  type ClaimResult,
  type EscalationResult,
  type FenceCheck,
  type FenceProblem,
  type FenceValidation,
  type EngineConfig,
  type EtaAsk,
  type Actor,
  type GateCheck,
  type GateRecord,
  type GateStatus,
  type GrantResult,
  type GrantTargetInfo,
  type KeyOrder,
  type KeptKey,
  type Lease,
  type LeaseHolder,
  type LeaseMode,
  type LedgerEvent,
  type MergeGateMode,
  type MergeGateResult,
  type MetricsReport,
  type NeedsToken,
  type NoticeAddressInfo,
  type NoticeKind,
  type NoticeMessage,
  type NoticeOutcome,
  type ReachabilityState,
  type ReachabilityView,
  type RefreshedLease,
  type SignOffResult,
  type RefusalConfidence,
  type RefusedWrite,
  type RefusedWritePage,
  type RefusedWriteReceipt,
  type ResourceSpec,
  type SettingsResult,
  type TakeoverResult,
  type TokenFinding,
  type TokenHistory,
  type TokenInfo,
  type TokenRecord,
  type TokenRole,
  type WaitAhead,
  type WaitAsk,
  type WaitingPolicy,
  type WaitQueueMode,
  type WaitReply,
  type WaitView,
} from "./types";

export interface ClaimRequest extends EtaAsk {
  agentId: string;
  key: string;
  mode?: LeaseMode;
  ttlMs?: number;
  purpose?: string;
  /** Required. A retry with the same nonce returns the original result. */
  nonce: string;
  /** The agent will ask again until it gets the key (docs/design.md "Waiting agents"). Information only: it never changes the decision. */
  wait?: WaitAsk;
}

/**
 * A batch claim (issue 096): several keys in any order, one mode, TTL and purpose for all. The
 * service puts them in acquisition order and grants every one or none.
 */
export interface BatchClaimRequest extends EtaAsk {
  agentId: string;
  /** 1 to MAX_BATCH_KEYS keys, in any order. A key given twice (in any spelling) counts once. */
  keys: string[];
  mode?: LeaseMode;
  ttlMs?: number;
  purpose?: string;
  /** Required. A retry with the same nonce returns the original result. */
  nonce: string;
  /** The agent will ask again until it gets them all: one wait for the whole set. Information only, as in a ClaimRequest. */
  wait?: WaitAsk;
}

/** Most keys in one batch claim or one sort (issue 096). */
export const MAX_BATCH_KEYS = 100;

function checkBatchKeys(keys: unknown): string[] {
  if (!Array.isArray(keys) || keys.length === 0 || keys.length > MAX_BATCH_KEYS) {
    throw new InputError("keys", `keys must be a list of 1 to ${MAX_BATCH_KEYS} resource keys.`);
  }
  return keys.map((k) => checkKey(k));
}

/**
 * Thrown inside a batch claim's transaction when one key is refused, so the store rolls back the
 * grants made for the keys before it. Carries the reply and the refusal's ledger row, which the
 * engine then writes in a transaction of their own.
 */
class BatchRefused extends Error {
  constructor(
    readonly result: Extract<BatchClaimResult, { failedKey: string }>,
    readonly denial: Omit<LedgerEvent, "ts">,
    readonly line?: LineView,
  ) {
    super("batch claim refused");
  }
}

/** A claim that was refused, with the ledger row that records it, unwritten. */
interface Refusal {
  result: ClaimResult;
  denial: Omit<LedgerEvent, "ts">;
}

/** Where a claim is in the line (docs/design.md "The queue"). */
interface LineView {
  /** The agent's own wait that the claim belongs to. Without one it is newer than every wait. */
  place?: WaitRecord;
  /** The keys that the agent did not hold yet, as claimed. */
  wanted: string[];
  /** How many waits hold it back. */
  ahead: number;
  /** What a refusal says about them. */
  shown: Pick<Extract<ClaimResult, { status: "conflict" }>, "ahead" | "moreAhead">;
  /** If there are any: the refusal by the queue alone, ready to use, and the first of the claim's keys that is kept for one. */
  heldBack?: Refusal & { key: string };
  /** Whether the queue is on, and worked. */
  queued: boolean;
  /** The open waits that are older, oldest first, also those that hold nobody back now. */
  older: WaitRecord[];
  /**
   * For the estimate in the reply: when the leases that count for it are done, from what was read for the decision. Worked out
   * only when it is called, once the claim is decided. Absent if no other agent waits.
   */
  finish?: () => Finish;
}

/** A wait that holds a claim back. `key`: its key that clashes. `kept`: the claim's keys that are kept for it. `next`: nothing is in its way. */
interface Ahead {
  wait: WaitRecord;
  key: string;
  kept: string[];
  next: boolean;
}

/**
 * Waits that count and are in the same situation, with what R2 derives: many agents can wait for one key, and then the same
 * holds for nearly all of them. Keys are numbers of one decision (`readLine`).
 */
interface Waiting {
  /** Oldest first. */
  waits: WaitRecord[];
  keys: number[];
  mode: LeaseMode;
  /** The keys of leases and of older waits that are in its way. Empty: it is its turn. */
  way: NumberSet;
  /** Of the leases it waits for, directly or behind others, the first in the order. */
  floor?: OrderSpan;
  /** What it keeps from others. */
  kept: NumberSet;
  /** For notices: the leases that it waits for, or else those that the waits ahead of it do. `turn`: without any, the wait whose turn it is. */
  leases?: ReadonlySet<Lease>;
  turn?: string;
  /** Which keys that others want it keeps, as far as that was asked. */
  keeps: Map<number, boolean>;
  /** The last question asked of it, and the answer. */
  askedBy: number;
  holdsBack: boolean;
}

/** How one wait came to stand where it does: what is ahead of it, and those in the same situation that it was put with, if it keeps anything. */
interface Placed {
  wait: WaitRecord;
  keys: number[];
  /** The same text for all with the same keys and mode. */
  kind: string;
  ahead: Waiting[];
  next: boolean;
  as?: Waiting;
}

/** The line, for what is only shown. */
type Line = ReturnType<CoordinationEngine["readLine"]>["line"];

/** What is known of a `Waiting` when only the first of its waits are looked at. */
interface Reached {
  waits: WaitRecord[];
  /** How many of them each agent has. */
  of: Map<string, number>;
  oneThing: boolean;
  /** When they may be served, and what that means for those behind them (`passing`). */
  finish: Finish;
  bound: Finish;
}

/** A workspace escalation request (issue 017). */
export interface EscalateRequest extends EtaAsk {
  agentId: string;
  /** Required: the destructive operation that needs the workspace. Shown to other agents as data. */
  reason: string;
  /** At most `config.escalationMaxTtlMs`. Defaults to `config.escalationTtlMs`. */
  ttlMs?: number;
  /** Required. A retry with the same nonce returns the original result. */
  nonce: string;
}

export interface TakeoverRequest {
  agentId: string;
  leaseId: string;
  nonce: string;
  /**
   * The taker's own claim that it checked the resource is free. Counts only where no probe is
   * configured for the key (then the evidence is labelled client-asserted). Where one is, the
   * service's probe decides and this is ignored (docs/issues/016).
   */
  probeConfirmedFree?: boolean;
}

/**
 * What the adapter must do before deciding a takeover: call these probes, then pass their
 * outcomes to takeover(). `secret` signs the requests; it never leaves the adapter.
 */
export interface TakeoverProbePlan {
  lease: Lease;
  probes: ProbeSpec[];
  secret: string | undefined;
}

// ---------------------------------------------------------------------------
// Identity and access (docs/issues/004)
//
// Who is calling is decided here, not in the adapters. The server derives the acting
// agent from its credential; a body may name an agent only to confirm it.
// ---------------------------------------------------------------------------

/**
 * Who is calling.
 *  - open:     no operator token is configured and no bearer was sent (local development only).
 *  - operator: the deployment secret (API_TOKEN). Manages the default tenant's workspaces (those that
 *              existed before tenants), and tenant lifecycle; it has no access to another tenant's workspaces.
 *              Cannot act as an agent.
 *  - tenant_admin: the administrator of the tenant that owns this workspace (docs/issues/049).
 *  - admin:    a workspace admin token. Manages resources, agents and tokens in its workspace.
 *  - agent:    a token bound to one agent. Claims, heartbeats, releases and takes over as that agent.
 */
export type Principal =
  | { role: "open" }
  | { role: "operator" }
  /** A tenant's administrator (docs/issues/049): the Worker authenticated its credential. Manages every workspace of its own tenant, and nothing else. */
  | { role: "tenant_admin"; tenantId: string }
  | { role: "admin"; tokenId: string }
  | { role: "agent"; tokenId: string; agentId: string };

/** What a request asks to do. Adapters map their routes onto these. */
export type Operation =
  | "read"
  /** Open the live dashboard socket. Like `read`, but a tenant administrator may not: it opens the dashboard with a workspace token. */
  | "watch"
  | "define_resource"
  | "register_agent"
  | "manage_tokens"
  | "configure"
  | "claim"
  | "heartbeat"
  | "release"
  | "takeover"
  | "manage_probes"
  /** Which resources check signed grants, and their signing keys. */
  | "manage_grant_targets"
  /** A signed grant for a lease the agent holds. */
  | "grant"
  /** Mark a key as needing approval, approve, cancel, and unmark (docs/design.md "Approvals"). Never an agent. */
  | "manage_approvals"
  /** Freeze a key. Apart from the others, because it only closes. Never an agent. */
  | "freeze_approval"
  | "record_gate"
  | "escalate"
  /** Report a write that a resource refused (docs/issues/130). */
  | "report_refusal"
  /** Say that the agent no longer waits (docs/design.md "Waiting agents"). */
  | "withdraw_wait"
  /** Say that the agent is done for now (docs/issues/148). */
  | "sign_off"
  /** Where messages about waiting agents go. */
  | "manage_notice_address"
  /** The pilot metrics (docs/issues/087): admins only, not agents. */
  | "read_metrics";

const AGENT_OPERATIONS: ReadonlySet<Operation> = new Set(["claim", "heartbeat", "grant", "release", "takeover", "record_gate", "escalate", "report_refusal", "withdraw_wait", "sign_off"]);

/** A bearer credential, reduced to what can be checked synchronously inside a transaction. */
export type Credential =
  | { kind: "open" }
  | { kind: "missing" }
  /** The deployment secret. `hash` is its SHA-256, so a kept credential can be re-checked after rotation. */
  | { kind: "operator"; hash: string }
  /** The Worker has authenticated the administrator of this tenant (docs/issues/049); the Coordinator checks the tenant is its own. */
  | { kind: "tenant_admin"; tenantId: string }
  | { kind: "token"; hash: string };

export type AccessErrorCode = "unauthorized" | "forbidden" | "agent_mismatch";

/** Thrown when a caller is not authenticated or not allowed. Adapters map it to 401 / 403. */
export class AccessError extends Error {
  constructor(readonly code: AccessErrorCode, message: string) {
    super(message);
    this.name = "AccessError";
  }
}

/** Most holders named in the text of a ResourceHeldError. The reply lists them all. */
const HOLDERS_NAMED = 5;

/**
 * Thrown when a rank cannot change because the resource is held (issue 168). Adapters map it to 409. The text has to be
 * enough alone, since clients pass on little else. It names agents by id: names and purposes are agent text.
 */
export class ResourceHeldError extends Error {
  readonly code = "resource_held";
  constructor(
    readonly key: string,
    /** The rank it has, and keeps. */
    readonly rank: number,
    readonly requestedRank: number,
    readonly holders: LeaseHolder[],
  ) {
    const held = (h: LeaseHolder) => {
      const done = h.etaInMs === undefined ? "" : h.etaInMs >= 0 ? `, expects to be done in ${lasted(h.etaInMs)}` : `, expected to be done ${lasted(-h.etaInMs)} ago`;
      return `${h.agentId} (for ${lasted(h.heldMs)}${done})`;
    };
    const more = holders.length - HOLDERS_NAMED;
    super(
      `${key} keeps rank ${rank}, and nothing was changed: it is held by ${holders.slice(0, HOLDERS_NAMED).map(held).join(", ")}${more > 0 ? ` and ${more} more` : ""}. ` +
        "Changing the rank of a held key can leave agents waiting for each other. Try again when nobody holds it.",
    );
    this.name = "ResourceHeldError";
  }
}

const TOKEN_PREFIX = "alm_";
/** Tenant-administrator credentials (docs/issues/049) start with this, so they are told apart from workspace tokens. */
export const TENANT_TOKEN_PREFIX = "almt_";

/** Hex SHA-256 of a bearer secret. Only this hash is ever stored. */
export async function hashToken(token: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** A fresh bearer secret (256 random bits) and its hash. Return the secret to the caller once; store the hash. */
export async function mintToken(prefix: string = TOKEN_PREFIX): Promise<{ token: string; hash: string }> {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const token = prefix + btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  return { token, hash: await hashToken(token) };
}


/**
 * Reads an Authorization header. Hashing is asynchronous, so it happens here, before the
 * synchronous authenticate() call that runs alongside the operation itself.
 * The operator secret is compared by hash, in constant time.
 */
export async function readCredential(authorization: string | null | undefined, operatorToken?: string): Promise<Credential> {
  const match = authorization?.match(/^Bearer\s+(\S+)\s*$/i);
  if (!authorization) return operatorToken ? { kind: "missing" } : { kind: "open" };
  if (!match) return { kind: "token", hash: "" };
  const hash = await hashToken(match[1]);
  if (operatorToken && equalHashes(hash, await hashToken(operatorToken))) return { kind: "operator", hash };
  return { kind: "token", hash };
}

/** Agent tokens live this long unless the request says otherwise. */
export const DEFAULT_AGENT_TOKEN_TTL_SECONDS = 90 * 24 * 60 * 60;
const MAX_TOKEN_TTL_SECONDS = 10 * 365 * 24 * 60 * 60;

/** A requested lifetime: undefined, or a whole number of seconds from 1 to ten years. */
function checkTokenTtl(v: unknown): number | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "number" || !Number.isInteger(v) || v < 1 || v > MAX_TOKEN_TTL_SECONDS) {
    throw new Error(`expiresInSeconds must be a whole number of seconds from 1 to ${MAX_TOKEN_TTL_SECONDS}.`);
  }
  return v;
}

function tokenInfo({ hash: _hash, ...info }: TokenRecord): TokenInfo {
  return info;
}

/**
 * Total acquisition order: by rank, then by key. Two `path:` keys compare segment by
 * segment, so a directory sorts just before its contents (`src` < `src/a.ts` < `src-old`).
 * Claiming keys in this order always passes the ranking check, unless two of them overlap.
 */
export function compareOrder(a: { rank: number; key: string }, b: { rank: number; key: string }, opts: PathOptions = {}): number {
  // The workspace escalation (issue 017) is first in the order, whatever a resource's rank.
  if ((a.key === ESCALATION_KEY) !== (b.key === ESCALATION_KEY)) return a.key === ESCALATION_KEY ? -1 : 1;
  if (a.rank !== b.rank) return a.rank - b.rank;
  if (isPathKey(a.key) && isPathKey(b.key)) {
    const bySegment = comparePathKeys(a.key, b.key, opts);
    if (bySegment !== 0) return bySegment;
  }
  return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
}

/**
 * What a claim's `rank_violation` tells the agent (issue 096): the key that should have come first,
 * or, when the two keys' spans overlap (a directory or glob over the other), that one agent cannot
 * hold both. Composed from keys only, which are validated; never from purposes or other agent text.
 */
function rankViolationMessage(requested: string, held: string, requestedFirst: boolean, sameBatch = false): string {
  if (sameBatch) {
    return (
      `${requested} overlaps ${held}, which is in the same batch (a directory or glob spans everything under it), so one agent cannot hold both. ` +
      `Claim one key that covers both.`
    );
  }
  if (requestedFirst) {
    return (
      `${requested} should have come first: it sorts before ${held}, which you hold. ` +
      `Release ${held} and anything else after ${requested}, then claim in order, or claim the keys together in one batch claim, which orders them for you.`
    );
  }
  return (
    `${requested} overlaps ${held}, which you hold (a directory or glob spans everything under it), so one agent cannot hold both. ` +
    `Claim one key that covers both, or release ${held} first.`
  );
}

/**
 * The part of the acquisition order a resource occupies. An ordinary key is one point.
 * A path key spans the subtree of its literal prefix: everything it could overlap.
 */
interface OrderSpan {
  rank: number;
  key: string;
  /** Set for path keys: the subtree this key spans. */
  subtree?: string[];
  /** Set for the workspace escalation (issue 017): it comes before every resource. */
  first?: true;
}

/**
 * True if span `a` lies entirely before span `b`. All `path:` keys sort as one block, and
 * an ordinary key falls wholly before or after it ("path:" is a prefix of every path key).
 */
function wholeBefore(a: OrderSpan, b: OrderSpan): boolean {
  if (a.first || b.first) return a.first === true && b.first !== true;
  if (a.rank !== b.rank) return a.rank < b.rank;
  if (a.subtree && b.subtree) return subtreeBefore(a.subtree, b.subtree);
  if (a.subtree) return b.key > a.key;
  if (b.subtree) return a.key < b.key;
  return a.key < b.key;
}

/** Of two spans, the one that starts first: whatever lies wholly before that one lies before both. */
function earlier(a: OrderSpan | undefined, b: OrderSpan | undefined): OrderSpan | undefined {
  if (!a || !b || a === b) return a ?? b;
  if (wholeBefore(a, b)) return a;
  if (wholeBefore(b, a)) return b;
  return (b.subtree?.length ?? 0) < (a.subtree?.length ?? 0) ? b : a; // one contains the other
}

/** Whether every one of these spans, in any order, is wholly before or after each of the others: one agent can hold them all. */
function canHoldTogether(spans: OrderSpan[]): boolean {
  const sorted = [...spans].sort((a, b) => (wholeBefore(a, b) ? -1 : wholeBefore(b, a) ? 1 : (a.subtree?.length ?? 0) - (b.subtree?.length ?? 0)));
  return sorted.every((s, i) => i === 0 || wholeBefore(sorted[i - 1], s));
}

/** Whether a key is for one file or one named resource, and not for a directory or a glob. Then all that overlaps it has all of it. */
function isOneThing(area: PathPattern | string): boolean {
  return typeof area === "string" || area.literalPrefix.length === area.segments.length;
}

/** A set of the numbers below `limit`, one bit for each: reading a long line compares such sets hundreds of thousands of times. */
class NumberSet {
  private readonly words: Uint32Array;
  constructor(limit: number, numbers: Iterable<number> = []) {
    this.words = new Uint32Array(Math.ceil(limit / 32));
    for (const n of numbers) this.add(n);
  }
  add(n: number): void {
    this.words[n >>> 5] |= 1 << (n & 31);
  }
  /** Adds what the two have in common. */
  addCommon(a: NumberSet, b: NumberSet): void {
    for (let i = 0; i < this.words.length; i++) this.words[i] |= a.words[i] & b.words[i];
  }
  has(n: number): boolean {
    return (this.words[n >>> 5] & (1 << (n & 31))) !== 0;
  }
  isEmpty(): boolean {
    return this.words.every((word) => word === 0);
  }
  meets(other: NumberSet): boolean {
    for (let i = 0; i < this.words.length; i++) if ((this.words[i] & other.words[i]) !== 0) return true;
    return false;
  }
  equals(other: NumberSet): boolean {
    return this.words.every((word, i) => word === other.words[i]);
  }
}

/** All that is in any of these sets: one of them, if it has everything. `known`: the answers for pairs, which come again and again. */
function union<T>(sets: ReadonlySet<T>[], known: Map<ReadonlySet<T>, Map<ReadonlySet<T>, ReadonlySet<T>>>): ReadonlySet<T> {
  return [...new Set(sets)].reduce((a, b) => {
    let answers = known.get(a);
    if (!answers) known.set(a, (answers = new Map()));
    let both = answers.get(b);
    if (!both) {
      const all = new Set([...a, ...b]);
      answers.set(b, (both = all.size === a.size ? a : all.size === b.size ? b : all));
    }
    return both;
  });
}

function modesConflict(a: LeaseMode, b: LeaseMode): boolean {
  return a === "exclusive" || b === "exclusive";
}

/** True for the workspace escalation lease (issue 017). */
export function isEscalation(lease: Pick<Lease, "key">): boolean {
  return lease.key === ESCALATION_KEY;
}

/** A lease in someone's way, as a reply made at `now` shows it. */
function holderOf({ agentId, key, mode, etaAt, heartbeatAt, grantedAt }: Lease, now: number): LeaseHolder {
  return { agentId, key, mode, etaAt, heartbeatAt, heldMs: Math.max(0, now - grantedAt), ...(etaAt !== undefined ? { etaInMs: etaAt - now } : {}) };
}

/**
 * When the holder expects to be done, on the service clock (docs/design.md "Finish times"): `etaMs` from now, or what it
 * said before for this lease, which stands until it says something else. Shown to waiters; no rule reads it.
 */
function finishTime(etaMs: number | undefined, now: number, lease?: Lease): number | undefined {
  return etaMs === undefined ? lease?.etaAt : now + etaMs;
}

/** The ledger detail of a claim or takeover an escalation refused. */
function escalatedDetail(escalation: Lease): string {
  return `escalated: ${escalation.escalation?.state ?? "active"} by ${escalation.agentId}`;
}

// ---------------------------------------------------------------------------
// Expiry (docs/issues/002)
//
// One rule decides both liveness and expiry: a lease is live while dueAt > now, on the
// service clock, and the sweep removes exactly the leases that are not live. The alarm is
// only a wake-up: it never says what is due, so one that fires early or twice is harmless.
// ---------------------------------------------------------------------------

const GATE_SHA = /^([0-9a-f]{40}|[0-9a-f]{64})(?: |$)/;

/** The commit a `gate_result` ledger row is for: recordGate writes the SHA first in its detail. */
export function gateShaOf(detail: string | undefined): string | undefined {
  return detail?.match(GATE_SHA)?.[1];
}

function checkPathCase(input: unknown): PathCase {
  if (typeof input !== "string" || !(PATH_CASES as readonly string[]).includes(input)) {
    throw new InputError("pathCase", `pathCase must be one of: ${PATH_CASES.join(", ")}.`);
  }
  return input as PathCase;
}

function checkMergeGate(input: unknown): MergeGateMode {
  if (typeof input !== "string" || !(MERGE_GATE_MODES as readonly string[]).includes(input)) {
    throw new InputError("mergeGate", `mergeGate must be one of: ${MERGE_GATE_MODES.join(", ")}.`);
  }
  return input as MergeGateMode;
}

const RETENTION_SETTING = "retention";
/** The limits of approval rows, stored apart (LEDGER_LIMITS in retention.ts). */
const APPROVAL_RETENTION_SETTING = "retention_approvals";
const REACHABILITY_SETTING = "reachability";
const WAITING_SETTING = "waiting";
const WAIT_QUEUE_SETTING = "waitQueue";
/** Waits ahead of a claim that its refusal lists. The rest are counted. */
const AHEAD_LISTED = 20;
/** Parsed path keys that are kept in memory. */
const MAX_PARSED = 5_000;
/** Issue 077: when "true", the merge check recognises only agents with a matching `meta.github`. */
const REQUIRE_GITHUB_BINDING_SETTING = "requireGithubBinding";

function checkRequireGithubBinding(v: unknown): boolean {
  if (typeof v !== "boolean") throw new InputError("requireGithubBinding", "requireGithubBinding must be true or false.");
  return v;
}
/** Order of states in the reachability view: the ones a waiting agent cares about first. */
const STATE_ORDER: Record<ReachabilityState, number> = { dark: 0, quiet: 1, active: 2, unseen: 3, signed_off: 4 };
/** Most lease ids that one sign-off may name. An agent that holds more releases some first. */
export const MAX_SIGN_OFF_RELEASES = 500;

function checkReleaseIds(ids: unknown): string[] {
  if (ids === undefined || ids === null) return [];
  if (!Array.isArray(ids) || ids.length > MAX_SIGN_OFF_RELEASES) {
    throw new InputError("releaseLeaseIds", `releaseLeaseIds must be a list of at most ${MAX_SIGN_OFF_RELEASES} lease ids.`);
  }
  return ids.map((id) => checkId("releaseLeaseIds", id));
}
/** Meta key: the earliest time the next prune run may start. */
const PRUNE_NOT_BEFORE = "prune_not_before";

/** After an alarm fails, wake again this soon even if the platform gives up retrying. */
export const EXPIRY_RETRY_MS = 30_000;
/** The alarm never sleeps longer than this. A far-off or unrepresentable due time just means a re-plan. */
export const MAX_ALARM_DELAY_MS = 24 * 60 * 60_000;
/** After a fault in the waiting code: how long the alarm leaves it alone. Longer than for an expiry, since no lease depends on it. */
export const WAIT_RETRY_MS = 5 * 60_000;

/**
 * When a lease lapses, on the service clock. A due time that is not a number (a malformed
 * stored lease) counts as already lapsed, so it can neither block anyone nor stall the alarm.
 */
export function leaseDueAt(lease: Pick<Lease, "heartbeatAt" | "ttlMs">): number {
  const due = Number(lease.heartbeatAt) + Number(lease.ttlMs);
  return Number.isNaN(due) ? -Infinity : due;
}

/**
 * What the Durable Object should do with its alarm.
 *  - set:    write the alarm for `at`.
 *  - delete: no lease can lapse; clear the alarm.
 *  - keep:   the alarm already set is at or before the earliest due time; leave it.
 */
export type AlarmPlan = { action: "set"; at: number } | { action: "delete" } | { action: "keep" };

/** Most changed paths one check accepts. GitHub lists at most 3,000 files per pull request. */
export const MAX_CHANGE_PATHS = 10_000;
const MAX_PATH_LENGTH = 4096;
const MAX_FENCES = 100;
/** Gate results kept per workspace (issue 018). The oldest is dropped first. */
export const MAX_GATES = 1000;
/** An agent whose `meta.gate` is this was registered by an admin to record gates for any change (CI). */
export const CI_GATE_META = "ci";

/**
 * Changed file paths, as the repository records them. Unlike agent text they may hold any
 * character git allows (a file name can contain a control character), so they are bounded
 * and parsed but not held to textProblem. Whoever shows them must make them visible.
 */
function validateChangePaths(paths: unknown): string[] {
  if (!Array.isArray(paths)) throw new InputError("paths", "paths must be an array of file paths.");
  if (paths.length > MAX_CHANGE_PATHS) throw new InputError("paths", `At most ${MAX_CHANGE_PATHS} paths per check.`);
  const out = new Set<string>();
  for (const p of paths) {
    if (typeof p !== "string" || p.length > MAX_PATH_LENGTH) throw new InputError("paths", `Each path must be a string of at most ${MAX_PATH_LENGTH} characters.`);
    const parsed = parseFilePath(p);
    if (!parsed.ok) throw new InputError("paths", `Invalid path: ${parsed.reason}.`);
    out.add(p);
  }
  return [...out];
}

/** Declared fences. Keys come from pull request text, so they follow the same rules as any key (checkKey). */
function validateFences(fences: unknown): { key: string; fencingToken: number }[] {
  if (fences === undefined) return [];
  if (!Array.isArray(fences) || fences.length > MAX_FENCES) throw new InputError("fences", `fences must be an array of at most ${MAX_FENCES} entries.`);
  return fences.map((f) => {
    const { key, fencingToken } = (f ?? {}) as { key?: unknown; fencingToken?: unknown };
    if (!Number.isSafeInteger(fencingToken)) throw new InputError("fencingToken", "Each fence needs an integer fencingToken.");
    return { key: checkKey(key), fencingToken: fencingToken as number };
  });
}

/** The reporter's answer: never which lease is current, nor whose the token was. */
function receiptOf({ id, reportedAt, finding, confidence, contradicted }: RefusedWrite): RefusedWriteReceipt {
  return { id, reportedAt, finding, confidence, ...(contradicted ? { contradicted } : {}) };
}

/** One change, as the fence rules need it: its files, and every agent's leases that may have covered them. */
interface ChangeFiles {
  paths: string[];
  segments: string[][];
  /** The files under each prefix a covering key can have (token-history.ts). */
  byPrefix: Map<string, number[]>;
  spans: GrantSpan[];
}

/** The earlier of two optional times. */
function earliest(a: number | undefined, b: number | undefined): number | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return Math.min(a, b);
}

/** Whole seconds, for ledger details. */
function seconds(ms: number): number {
  return Math.max(0, Math.round(ms / 1000));
}

/**
 * The coordination rules. Principles:
 *  - The lock is the safety property. Nothing here depends on a message being delivered.
 *  - Acquisition follows a total order (rank, then key), so circular waits cannot form.
 *  - Leases, not ownership: every hold has a heartbeat and a hard TTL.
 *  - One clock: the service stamps grants and heartbeats; clients never supply times.
 *  - Every state change and its ledger entry commit in one transaction.
 *  - Retries are safe: each mutating request carries a nonce.
 */
export class CoordinationEngine {
  readonly config: EngineConfig;
  /** The workspace's path case setting, read once from the store. Only this engine writes it. */
  private pathCaseCache?: PathCase;
  /** Path keys as they were parsed, under one path case. The same few hundred keys are looked at again on every claim. */
  private readonly parsed = { case: undefined as PathCase | undefined, keys: new Map<string, PathPattern>() };
  /** Which of those overlap, as far as that was asked. */
  private readonly overlaps = new WeakMap<PathPattern, WeakMap<PathPattern, boolean>>();
  /** The tenant that owns this workspace (docs/issues/049). Set once by the service; unset only when the engine is used directly. */
  private tenantId?: string;
  /** Who is waiting (docs/design.md "Waiting agents"). Reached only through `waiting`, or by a call that is about nothing else. */
  private readonly waits: Waits;
  /** After a fault in the waiting code: the alarm does not come back for it before this. In memory, so that it cannot spin. */
  private waitRetryAt = 0;

  constructor(
    private readonly store: Store,
    private readonly now: () => number = Date.now,
    private readonly newId: () => string = () => crypto.randomUUID(),
    config: Partial<EngineConfig> = {},
  ) {
    this.config = { ...DEFAULT_CONFIG, ...config };
    this.waits = this.makeWaits();
  }

  /**
   * Records which tenant owns this workspace (docs/issues/049). It can be set once: a second,
   * different tenant is refused, so a request routed to the wrong workspace cannot rebind it.
   * From then on the engine refuses credentials that do not belong to that tenant, and every
   * actor on a ledger row names it.
   */
  bindTenant(tenantId: string): void {
    if (this.tenantId !== undefined && this.tenantId !== tenantId) throw new Error("This workspace belongs to another tenant.");
    this.tenantId = tenantId;
  }

  /** Returns the row's sequence number. */
  private log(event: Omit<LedgerEvent, "ts">): number {
    if (!(LEDGER_EVENTS as readonly string[]).includes(event.event)) {
      throw new Error(`Unknown ledger event '${event.event}'`);
    }
    const row: LedgerEvent = { ...event, detail: clampDetail(event.detail), ts: this.now() };
    if (row.actor === undefined) delete row.actor;
    const seq = this.store.appendLedger(row);
    // Every grant and end is a row, so the token history follows from the rows, in their transaction (docs/issues/129).
    recordRow(this.store, { ...row, seq });
    return seq;
  }

  /**
   * Who acted, for a ledger row (docs/issues/056): derived from the principal the adapter
   * authenticated, never from a request body. Holds ids only. Call it inside the transaction
   * that writes the row, so the token's label is read in the same step as the change. A caller
   * with no principal (the engine used directly, as in tests) leaves the row without an actor.
   */
  private actorFor(by: Principal | undefined): Actor | undefined {
    if (!by) return undefined;
    // The tenant is the workspace's own, set by the service (bindTenant), never read from a request (docs/issues/049).
    const tenant = this.tenantId !== undefined ? { tenantId: this.tenantId } : {};
    switch (by.role) {
      case "operator":
        return { role: "operator", ...tenant };
      case "open":
        return { role: "open", ...tenant };
      case "tenant_admin":
        return { role: "tenant_admin", tenantId: by.tenantId };
      case "admin": {
        const label = this.store.getToken(by.tokenId)?.label;
        return { role: "admin", tokenId: by.tokenId, ...(label !== undefined ? { label } : {}), ...tenant };
      }
      case "agent": {
        const label = this.store.getToken(by.tokenId)?.label;
        return { role: "agent", tokenId: by.tokenId, agentId: by.agentId, ...(label !== undefined ? { label } : {}), ...tenant };
      }
    }
  }

  /**
   * Defines a resource. `path:` keys need no definition; defining one only sets its modes
   * or description, and its rank must be omitted or equal `config.pathRank`.
   *
   * The rank of a resource cannot change while a live lease on it has another rank (issue 168). A lease keeps the rank it
   * was granted with, so there would be two orders at once, and two agents could each wait for what the other holds. A
   * rank that its leases already have is fine: setting it back repairs a difference from before this rule.
   */
  defineResource(input: ResourceSpec, by?: Principal): ResourceSpec {
    // Only known fields are kept, each validated (docs/issues/011).
    let spec: ResourceSpec = {
      key: checkKey(input.key),
      rank: input.rank,
      modes: checkModes(input.modes),
      description: checkDescription(input.description),
    };
    if (spec.modes === undefined) delete spec.modes;
    if (spec.description === undefined) delete spec.description;
    if (spec.key === ESCALATION_KEY) throw new InputError("key", `'${ESCALATION_KEY}' is reserved for the workspace escalation.`);
    if (isPathKey(spec.key)) {
      const parsed = this.parsePath(spec.key);
      if (!parsed.ok) throw new Error(`Invalid path key: ${parsed.reason}.`);
      // One definition per path: another spelling of the same key updates that definition.
      const equivalent = this.findPathResource(spec.key);
      if (equivalent) spec.key = equivalent.key;
      if (spec.rank !== undefined && spec.rank !== this.config.pathRank) {
        throw new Error(`Path resources all have rank ${this.config.pathRank} (config.pathRank).`);
      }
      spec = { ...spec, rank: this.config.pathRank };
    }
    checkRank(spec.rank);
    return this.store.transaction(() => {
      const current = isPathKey(spec.key) ? undefined : this.store.getResource(spec.key);
      if (current && current.rank !== spec.rank) {
        // A lapsed lease blocks nobody, but while it is stored it can be taken over, with its old rank. So it ends here.
        this.sweepLapsed(this.now());
        const inTheWay = this.holders(spec.key).filter((l) => l.rank !== spec.rank);
        if (inTheWay.length > 0) {
          const now = this.now();
          throw new ResourceHeldError(spec.key, current.rank, spec.rank, inTheWay.map((l) => holderOf(l, now)));
        }
      }
      const stored: ResourceSpec = { modes: ["exclusive", "shared"], ...spec };
      this.store.putResource(stored);
      this.log({ event: "resource_defined", key: spec.key, detail: `rank=${spec.rank}`, actor: this.actorFor(by) });
      return stored;
    });
  }

  registerAgent(name: string, meta?: Record<string, string>, by?: Principal): Agent {
    name = checkName(name);
    meta = checkMeta(meta);
    return this.store.transaction(() => {
      const agent: Agent = { id: this.newId(), name, meta, registeredAt: this.now() };
      this.store.putAgent(agent);
      this.log({ event: "agent_registered", agentId: agent.id, detail: name, actor: this.actorFor(by) });
      return agent;
    });
  }

  /** Registers an agent and issues its first agent token, in one transaction. */
  enrollAgent(name: string, meta: Record<string, string> | undefined, tokenHash: string, label?: string, by?: Principal, expiresInSeconds?: unknown): { agent: Agent; token: TokenInfo } {
    name = checkName(name);
    meta = checkMeta(meta);
    label = checkLabel(label);
    const ttlSeconds = checkTokenTtl(expiresInSeconds);
    return this.store.transaction(() => {
      const agent: Agent = { id: this.newId(), name, meta, registeredAt: this.now() };
      this.store.putAgent(agent);
      const actor = this.actorFor(by);
      this.log({ event: "agent_registered", agentId: agent.id, detail: name, actor });
      const token = this.putToken("agent", tokenHash, agent.id, label, actor, ttlSeconds);
      return { agent, token };
    });
  }

  // ----- Server-side probes (docs/issues/016) -----

  /**
   * Defines or replaces the probe for a prefix. The first probe in a workspace also issues the
   * workspace's probe secret, which is returned here once and never again (rotateProbeSecret
   * issues a new one). Neither the secret nor the probe URL goes into the ledger: only the host.
   * Another spelling of a path prefix (NFD, or a case variant in an insensitive workspace)
   * replaces that probe, keeping its key as first written, like a path resource definition.
   */
  defineProbe(input: { prefix?: unknown; url?: unknown; timeoutMs?: unknown; retries?: unknown }, by?: Principal): { probe: ProbeInfo; secret?: string } {
    let prefix = checkProbePrefix(input.prefix, this.pathOptions());
    const url = checkProbeUrl(input.url, this.config.allowLocalProbes);
    const timeoutMs = checkProbeTimeout(input.timeoutMs);
    const retries = checkProbeRetries(input.retries);
    return this.store.transaction(() => {
      const existing = this.store.listProbes();
      const same = this.findProbe(prefix);
      if (same) prefix = same.prefix;
      if (!same && existing.length >= PROBE_LIMITS.maxProbes) {
        throw new InputError("prefix", `A workspace has at most ${PROBE_LIMITS.maxProbes} probes. Remove one first.`);
      }
      const spec: ProbeSpec = { prefix, url, timeoutMs, retries, definedAt: this.now() };
      this.store.putProbe(spec);
      const actor = this.actorFor(by);
      this.log({ event: "probe_defined", key: prefix, detail: `host=${probeHost(url)} timeout=${timeoutMs}ms retries=${retries}`, actor });
      const secret = this.store.getProbeSecret() === undefined ? this.issueProbeSecret(actor) : undefined;
      return { probe: { ...spec, host: probeHost(url) }, ...(secret ? { secret } : {}) };
    });
  }

  /**
   * Removes the probe for this prefix (any spelling of a path prefix). Takeovers it covered fall
   * back to client-asserted probes. A prefix that is stored can always be removed, also one that no
   * new probe may have, such as one with a hidden character from before issue 156.
   */
  removeProbe(prefix: unknown, by?: Principal): boolean {
    const stored = this.store.listProbes().find((p) => p.prefix === prefix);
    const key = stored?.prefix ?? checkProbePrefix(prefix, this.pathOptions());
    return this.store.transaction(() => {
      const probe = stored ?? this.findProbe(key);
      if (!probe) return false;
      this.store.deleteProbe(probe.prefix);
      this.log({ event: "probe_removed", key: probe.prefix, actor: this.actorFor(by) });
      return true;
    });
  }

  /** Issues a new probe secret for the workspace and returns it once. Every probe must switch to it. */
  rotateProbeSecret(by?: Principal): { secret: string } {
    return this.store.transaction(() => ({ secret: this.issueProbeSecret(this.actorFor(by)) }));
  }

  /** The configured probes, with their hosts. Never the secret. */
  listProbes(): ProbeInfo[] {
    return this.store.listProbes().map((p) => ({ ...p, host: probeHost(p.url) }));
  }

  /** The probes that cover `key`: by string prefix, or for path keys by overlap under the workspace's path rules. */
  probesFor(key: string): ProbeSpec[] {
    const opts = this.pathOptions();
    return this.store.listProbes().filter((p) => probeCovers(p.prefix, key, opts));
  }

  private findProbe(prefix: string): ProbeSpec | undefined {
    const opts = this.pathOptions();
    return this.store.listProbes().find((p) => sameProbePrefix(p.prefix, prefix, opts));
  }

  private issueProbeSecret(actor: Actor | undefined): string {
    const bytes = crypto.getRandomValues(new Uint8Array(32));
    const secret = "almprobe_" + btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    this.store.putProbeSecret(secret);
    this.log({ event: "probe_secret_issued", actor });
    return secret;
  }

  // ----- Signed grants (docs/design.md "Signed grants") -----

  /**
   * Defines a resource that checks grants, or changes its keys and grant life. A new one gets its first signing key, whose
   * secret is returned here once. `workspace` comes from the adapter, never from a request.
   */
  defineGrantTarget(input: { resource?: unknown; keys?: unknown; maxLifeMs?: unknown }, workspace: string, by?: Principal): { target: GrantTargetInfo; secret?: string } {
    const resource = checkTargetName(input.resource);
    const keys = checkTargetKeys(input.keys);
    const maxLifeMs = checkGrantLife(input.maxLifeMs);
    return this.store.transaction(() => {
      const existing = this.store.getGrantTarget(resource);
      if (!existing && this.store.listGrantTargets().length >= GRANT_LIMITS.maxTargets) {
        throw new InputError("resource", `A workspace has at most ${GRANT_LIMITS.maxTargets} grant targets. Remove one first.`);
      }
      const now = this.now();
      const target: GrantTarget = { ...(existing ?? { resource, workspace, current: newGrantKey(now) }), keys, maxLifeMs, definedAt: now };
      this.store.putGrantTarget(target);
      const actor = this.actorFor(by);
      this.log({ event: "grant_target_defined", detail: `resource=${resource} life=${maxLifeMs}ms keys=${keys.length}: ${keys.join(", ")}`, actor });
      if (!existing) this.log({ event: "grant_key_issued", detail: `resource=${resource} kid=${target.current.kid}`, actor });
      return { target: grantTargetInfo(target), ...(existing ? {} : { secret: target.current.secret }) };
    });
  }

  listGrantTargets(): GrantTargetInfo[] {
    return this.store.listGrantTargets().map(grantTargetInfo);
  }

  /** No more grants for this resource. Those already issued stay good until they expire: only the resource can refuse them sooner. */
  removeGrantTarget(resource: unknown, by?: Principal): boolean {
    const name = checkTargetName(resource);
    return this.store.transaction(() => {
      if (!this.store.getGrantTarget(name)) return false;
      this.store.deleteGrantTarget(name);
      this.log({ event: "grant_target_removed", detail: `resource=${name}`, actor: this.actorFor(by) });
      return true;
    });
  }

  /**
   * Issues the next signing key and returns its secret once. It signs nothing until activateGrantKey, because the resource
   * refuses grants signed with a key it does not have yet. It replaces a next key that was never activated.
   */
  issueGrantKey(resource: unknown, by?: Principal): { target: GrantTargetInfo; kid: string; secret: string } {
    return this.store.transaction(() => {
      const target = this.grantTarget(resource);
      const next = newGrantKey(this.now());
      const changed = { ...target, next };
      this.store.putGrantTarget(changed);
      this.log({ event: "grant_key_issued", detail: `resource=${target.resource} kid=${next.kid}`, actor: this.actorFor(by) });
      return { target: grantTargetInfo(changed), kid: next.kid, secret: next.secret };
    });
  }

  /**
   * Signs with the next key from now on and forgets the old one. `oldGrantsEndBy` is when the last grant signed with the old
   * key has expired, so that the resource can drop it too. Naming the key that already signs changes nothing.
   */
  activateGrantKey(resource: unknown, kid: unknown, by?: Principal): { target: GrantTargetInfo; oldGrantsEndBy?: number } {
    return this.store.transaction(() => {
      const target = this.grantTarget(resource);
      if (kid === target.current.kid) return { target: grantTargetInfo(target) };
      if (!target.next || kid !== target.next.kid) throw new InputError("kid", "kid must name the key that was issued last for this resource.");
      const { next, ...rest } = target;
      const changed: GrantTarget = { ...rest, current: next };
      this.store.putGrantTarget(changed);
      this.log({ event: "grant_key_activated", detail: `resource=${target.resource} kid=${next.kid} instead of ${target.current.kid}`, actor: this.actorFor(by) });
      // The ceiling, not maxLifeMs, which may have been lowered since the last grant.
      return { target: grantTargetInfo(changed), oldGrantsEndBy: this.now() + GRANT_LIMITS.maxLifeMs };
    });
  }

  private grantTarget(resource: unknown): GrantTarget {
    const target = this.store.getGrantTarget(checkTargetName(resource));
    if (!target) throw new InputError("resource", "No such grant target.");
    return target;
  }

  /**
   * Decides on a grant for a lease the agent holds now. The caller signs it (signDecision): signing is asynchronous, the
   * decision is not. Asking again is a renewal: the same generation, expiring as late as the lease's last heartbeat allows.
   * It is not a heartbeat itself, so an agent that stops heartbeating runs out of grants with its lease.
   */
  decideGrant(input: { agentId?: unknown; leaseId?: unknown; resource?: unknown; epoch?: unknown }): GrantDecision {
    const agentId = checkId("agentId", input.agentId);
    const leaseId = checkId("leaseId", input.leaseId);
    const resource = checkTargetName(input.resource);
    const epoch = checkEpoch(input.epoch);
    return this.store.transaction(() => {
      const now = this.now();
      const lease = this.liveLeases(this.store.leasesForAgent(agentId)).find((l) => l.id === leaseId);
      const deny = (reason: Extract<GrantResult, { status: "denied" }>["reason"]): GrantDecision => {
        this.log({ event: "grant_denied", agentId, key: lease?.key, leaseId, fencingToken: lease?.fencingToken, detail: `${reason}: resource=${resource}` });
        return { status: "denied", reason };
      };
      if (!lease || !this.isActiveAgent(agentId)) return deny("not_owner");
      // Two shared holders have different generations, and the resource keeps only the newest.
      if (lease.mode !== "exclusive") return deny("shared_lease");
      const target = this.store.getGrantTarget(resource);
      if (!target) return deny("unknown_target");
      if (!target.keys.includes(lease.key)) return deny("key_not_covered");
      const expires = Math.min(now + target.maxLifeMs, lease.heartbeatAt + lease.ttlMs);
      this.log({ event: "grant_issued", agentId, key: lease.key, leaseId, fencingToken: lease.fencingToken, detail: `resource=${resource} kid=${target.current.kid} life=${expires - now}ms` });
      return { status: "sign", key: target.current, payload: { workspace: target.workspace, resource, key: lease.key, agent: agentId, generation: lease.fencingToken, issued: now, expires, epoch } };
    });
  }

  // ----- Approvals (docs/design.md "Approvals") -----
  //
  // Nothing here touches a lease, and no grant is checked against an approval yet.

  /** Marks a key: from now on it needs an approval. A key that is marked already stays as it is. */
  requireApproval(input: ApprovalInput, by?: Principal): RequireAnswer {
    const req = checkClosing(input);
    return this.changeApproval<RequireAnswer>("manage_approvals", "require", req, by, (record, actor) => {
      if (!record && this.store.listApprovals().length >= APPROVAL_LIMITS.keys) {
        throw new ApprovalRefusedError("limit_reached", req.key, undefined, `At most ${APPROVAL_LIMITS.keys} keys of a workspace can need an approval.`);
      }
      const { version } = record ?? this.markKey(req.key, req.reason, actor);
      return { status: record ? "unchanged" : "required", key: req.key, version, oldGrantsEndBy: this.oldGrantsEndBy(), targets: this.targetsOf(req.key) };
    });
  }

  /** Approves a release, and lifts the open freezes, which the request names. The approval before it has ended. */
  approve(input: ApprovalInput, by?: Principal): ApproveAnswer {
    const req = checkApprove(input);
    const { key, release, conditions, seen, lifts, reason } = req;
    return this.changeApproval<ApproveAnswer>("manage_approvals", "approve", req, by, (record, actor) => {
      if (!record) throw this.notRequired(key);
      checkSight(record, seen, lifts);
      const replaced = record.open?.version;
      const version = this.log({
        event: "approval_given", key, detail: reason, actor,
        approval: { previous: record.version, release, ...(conditions.length > 0 ? { conditions } : {}), ...(lifts.length > 0 ? { lifts } : {}), ...(replaced !== undefined ? { ended: replaced } : {}) },
      });
      this.store.deleteFreezes(key);
      this.store.putApproval({
        key, version, requiredSince: record.requiredSince, freezes: [],
        open: { version, release, conditions, at: this.now(), note: reason, ...(actor ? { actor } : {}) },
      });
      return { status: "approved", key, version, lifted: lifts, ...(replaced !== undefined ? { replaced } : {}) };
    });
  }

  /**
   * Freezes a key. It is never refused because of the key's state, of how many freezes it has, or of what its author has seen
   * (rule R7). Each freeze has a version and a row of its own. A key that is not marked is marked first, with a row for that.
   */
  freezeApproval(input: ApprovalInput, by?: Principal): FreezeAnswer {
    const req = checkFreeze(input);
    const { key, conditions, reason } = req;
    return this.changeApproval<FreezeAnswer>("freeze_approval", "freeze", req, by, (before, actor) => {
      const record = before ?? this.markKey(key, reason, actor);
      const { open } = record;
      const at = this.now();
      const version = this.log({
        event: "approval_frozen", key, detail: reason, actor,
        approval: { previous: record.version, ...(conditions.length > 0 ? { broken: conditions } : {}), ...(open ? { ended: open.version } : {}) },
      });
      const freezes = [...record.freezes];
      const last = freezes[freezes.length - 1];
      const joins = freezes.length >= APPROVAL_LIMITS.entries;
      // An entry that is joined gets the new version, so whoever saw the key before has to look again (rule R5).
      if (joins) freezes[freezes.length - 1] = { ...last, version, count: last.count + 1 };
      else freezes.push({ first: version, version, count: 1 });
      const decision = { at, note: reason, ...(actor ? { actor } : {}) };
      this.store.addFreeze({ key, version, entry: joins ? last.first : version, ...decision, ...(conditions.length > 0 ? { conditions } : {}) });
      this.store.putApproval({
        key, version, requiredSince: record.requiredSince, freezes,
        ...(open ? { ended: { how: "frozen", version, approval: open.version, release: open.release, ...decision } } : record.ended ? { ended: record.ended } : {}),
      });
      const unknown = conditions.filter((id) => !open?.conditions.some((c) => c.id === id));
      return {
        status: "frozen", key, version,
        ...(before ? {} : { marked: true }),
        ...(joins ? { joined: last.count + 1 } : {}),
        ...(open ? { ended: { version: open.version, release: open.release } } : {}),
        oldGrantsEndBy: this.oldGrantsEndBy(),
        targets: this.targetsOf(key),
        ...(unknown.length > 0 ? { unknownConditions: unknown } : {}),
      };
    });
  }

  /** Ends the approval that is in force, whichever it is. */
  cancelApproval(input: ApprovalInput, by?: Principal): CancelAnswer {
    const req = checkClosing(input);
    const { key, reason } = req;
    return this.changeApproval<CancelAnswer>("manage_approvals", "cancel", req, by, (record, actor) => {
      if (!record) throw this.notRequired(key);
      const { open } = record;
      if (!open) throw new ApprovalRefusedError("nothing_approved", key, record, `${key} has no approval in force: it is ${approvalStatus(record)}. Nothing was changed.`);
      const version = this.log({ event: "approval_cancelled", key, detail: reason, actor, approval: { previous: record.version, release: open.release, ended: open.version } });
      this.store.putApproval({
        key, version, requiredSince: record.requiredSince, freezes: record.freezes,
        ended: { how: "cancelled", version, approval: open.version, release: open.release, at: this.now(), note: reason, ...(actor ? { actor } : {}) },
      });
      return { status: "cancelled", key, version, ended: { version: open.version, release: open.release }, oldGrantsEndBy: this.oldGrantsEndBy() };
    });
  }

  /** Unmarks a key: it needs no approval any more. That opens it, so it follows the same rules as an approval. */
  waiveApproval(input: ApprovalInput, by?: Principal): WaiveAnswer {
    const req = checkWaive(input);
    const { key, seen, lifts, reason } = req;
    return this.changeApproval<WaiveAnswer>("manage_approvals", "waive", req, by, (record, actor) => {
      if (!record) throw this.notRequired(key);
      checkSight(record, seen, lifts);
      const version = this.log({
        event: "approval_not_required", key, detail: reason, actor,
        approval: { previous: record.version, ...(lifts.length > 0 ? { lifts } : {}), ...(record.open ? { ended: record.open.version } : {}) },
      });
      this.store.deleteFreezes(key);
      this.store.deleteApproval(key);
      return { status: "not_required", key, version, lifted: lifts };
    });
  }

  /** The state of one key, or of each marked key. */
  approvals(key?: unknown): ApprovalState[] {
    if (key !== undefined) return [this.approvalState(checkApprovalKey(key))];
    return this.store.listApprovals().map((r) => this.approvalState(r.key, r));
  }

  /**
   * The reasons of one entry of open freezes, newest first: a page of those older than the freeze `before`. `entry` is a version
   * that the entry has or had: a freeze that joins it while somebody reads on does not stop them.
   */
  freezeReasons(key: unknown, entry: unknown, before?: unknown): { key: string; entry: number; count: number; reasons: FreezeReason[]; more: number; lost?: number } {
    const name = checkApprovalKey(key);
    const wanted = checkPageNumber("entry", entry, Number.MAX_SAFE_INTEGER);
    const line = checkPageNumber("before", before, Number.MAX_SAFE_INTEGER) ?? Number.MAX_SAFE_INTEGER;
    const found = this.store.getApproval(name)?.freezes.find((e) => wanted !== undefined && wanted >= e.first && wanted <= e.version);
    if (!found) throw new InputError("entry", "entry must be the version of an open entry of freezes of this key.");
    return { key: name, entry: found.version, count: found.count, more: 0, ...this.reasonsOf(name, found, line, APPROVAL_LIMITS.page), ...(found.lost ? { lost: found.lost } : {}) };
  }

  private reasonsOf(key: string, entry: FreezeEntry, before: number, limit: number): { reasons: FreezeReason[]; more?: number } {
    const reasons = this.store.listFreezes(key, entry, before, limit).map(({ key: _key, entry: _entry, ...reason }) => reason);
    const more = reasons.length < limit ? 0 : this.store.countFreezes(key, entry, reasons[reasons.length - 1].version);
    return { reasons, ...(more > 0 ? { more } : {}) };
  }

  private approvalState(key: string, r: ApprovalRecord | undefined = this.store.getApproval(key)): ApprovalState {
    const state = approvalStatus(r);
    const targets = this.targetsOf(key);
    if (!r) return { key, state, freezes: [], targets };
    return {
      key, state, version: r.version, requiredSince: r.requiredSince,
      ...(r.open && state === "approved" ? { approval: r.open } : {}),
      freezes: r.freezes.map((e) => ({ version: e.version, count: e.count, ...this.reasonsOf(key, e, Number.MAX_SAFE_INTEGER, APPROVAL_LIMITS.shown), ...(e.lost ? { lost: e.lost } : {}) })),
      ...(r.ended ? { ended: r.ended } : {}),
      targets,
    };
  }

  private targetsOf(key: string): string[] {
    return this.store.listGrantTargets().filter((t) => t.keys.includes(key)).map((t) => t.resource);
  }

  /** The longest that a grant lasts. */
  private oldGrantsEndBy(): number {
    return this.now() + GRANT_LIMITS.maxLifeMs;
  }

  private notRequired(key: string): ApprovalRefusedError {
    return new ApprovalRefusedError("approval_not_required", key, undefined, `${key} does not need an approval. Nothing was changed.`);
  }

  /** Writes the row and the record of a key that is marked from now on. Only a defined key, so that a typing error is noticed. */
  private markKey(key: string, reason: string, actor: Actor | undefined): ApprovalRecord {
    if (!this.store.getResource(key)) throw new ApprovalRefusedError("unknown_resource", key, undefined, `${key} is not a defined resource. Nothing was changed.`);
    const version = this.log({ event: "approval_required", key, detail: reason, actor });
    const record: ApprovalRecord = { key, version, requiredSince: this.now(), freezes: [] };
    this.store.putApproval(record);
    return record;
  }

  /**
   * One change of a key's approval, in one transaction with its ledger row: a refusal throws, and leaves nothing behind. A
   * repeat of an accepted request gets its first answer, and the state as it is now (rule R12). Nonces are shared by all
   * people, so that two who chose the same one are not both told that their own request is recorded.
   */
  private changeApproval<A extends ApprovalAnswer>(
    op: Operation, name: string, { nonce, ...content }: { key: string; reason: string; nonce: string }, by: Principal | undefined,
    change: (record: ApprovalRecord | undefined, actor: Actor | undefined) => Omit<A, "current" | "repeated">,
  ): A {
    if (by) this.authorize(by, op);
    const { key } = content;
    const asked = JSON.stringify({ change: name, ...content });
    return this.store.transaction(() => {
      const record = this.store.getApproval(key);
      const prior = this.store.getNonceResult(APPROVAL_NONCES, nonce);
      if (prior) {
        const first = JSON.parse(prior) as { asked: string; answer: Omit<A, "current" | "repeated"> };
        if (first.asked !== asked) throw new ApprovalRefusedError("nonce_reused", key, record, "Another request was sent with this nonce. This one was not recorded. Send it with a new nonce.");
        return { ...first.answer, repeated: true, current: this.approvalState(key) } as unknown as A;
      }
      const answer = change(record, this.actorFor(by));
      this.store.putNonceResult(APPROVAL_NONCES, nonce, JSON.stringify({ asked, answer }), this.now());
      return { ...answer, current: this.approvalState(key) } as unknown as A;
    });
  }

  // ----- Identity and access -----

  /**
   * Resolves a credential to a principal, or throws AccessError("unauthorized").
   * Call it in the same synchronous run as the operation, so a revocation cannot slip in between.
   */
  authenticate(credential: Credential): Principal {
    switch (credential.kind) {
      case "open":
        return { role: "open" };
      case "operator":
        // The deployment secret manages the default tenant's workspaces and tenant lifecycle. It never opens a tenant's workspace.
        if (this.tenantId !== undefined && this.tenantId !== DEFAULT_TENANT) {
          throw new AccessError("forbidden", "The operator secret has no access to a tenant's workspace.");
        }
        return { role: "operator" };
      case "tenant_admin":
        // Only the administrator of the tenant that owns this workspace. The default tenant has none: its administrator is the operator.
        if (this.tenantId === undefined || this.tenantId === DEFAULT_TENANT || credential.tenantId !== this.tenantId) {
          throw new AccessError("unauthorized", "Invalid or revoked token.");
        }
        return { role: "tenant_admin", tenantId: credential.tenantId };
      case "missing":
        throw new AccessError("unauthorized", "A bearer token is required.");
      case "token": {
        const token = credential.hash ? this.store.getTokenByHash(credential.hash) : undefined;
        if (!token || token.revokedAt !== undefined || this.isExpired(token)) {
          throw new AccessError("unauthorized", "Invalid or revoked token.");
        }
        if (token.role === "admin") return { role: "admin", tokenId: token.id };
        if (!token.agentId || !this.isActiveAgent(token.agentId)) {
          throw new AccessError("unauthorized", "Invalid or revoked token.");
        }
        return { role: "agent", tokenId: token.id, agentId: token.agentId };
      }
    }
  }

  /**
   * Re-checks a credential kept from an earlier request, such as a dashboard socket's.
   * An operator or open-mode credential was resolved against the deployment secret of its
   * time, so it is checked again against the current one: `operatorHash` is the SHA-256 of
   * the API_TOKEN now configured, or undefined when none is. Rotating the secret ends every
   * operator credential issued under the old one; setting one ends open-mode credentials.
   * Workspace tokens are looked up again, as in authenticate().
   */
  reauthenticate(credential: Credential, operatorHash: string | undefined): Principal {
    if (credential.kind === "open" && operatorHash !== undefined) {
      throw new AccessError("unauthorized", "A bearer token is now required.");
    }
    // A tenant administrator's credential lives in the registry, which the Coordinator cannot re-check, so it never opens a socket.
    if (credential.kind === "tenant_admin") throw new AccessError("unauthorized", "Open the dashboard with a workspace token.");
    if (credential.kind === "operator") {
      const hash = (credential as { hash?: unknown }).hash;
      if (operatorHash === undefined || typeof hash !== "string" || !equalHashes(hash, operatorHash)) {
        throw new AccessError("unauthorized", "The operator token has changed.");
      }
    }
    return this.authenticate(credential);
  }

  /**
   * Decides whether a principal may perform an operation, and as which agent.
   * For agent operations the acting agent comes from the token; a claimed agentId (from the
   * request body) must match it. Only open development mode trusts the claimed agentId.
   */
  authorize(principal: Principal, op: Operation, claimedAgentId?: unknown): { agentId?: string } {
    const claimed = claimedAgentId === undefined || claimedAgentId === "" ? undefined : String(claimedAgentId);
    const agentOp = AGENT_OPERATIONS.has(op);
    switch (principal.role) {
      case "open":
        return agentOp ? { agentId: claimed } : {};
      case "tenant_admin":
        if (op === "watch") throw new AccessError("forbidden", "A tenant administrator opens the dashboard with a workspace token.");
      // falls through
      case "operator":
      case "admin":
        if (agentOp) throw new AccessError("forbidden", `'${op}' needs an agent token.`);
        return {};
      case "agent":
        if (!agentOp && op !== "read" && op !== "watch") throw new AccessError("forbidden", `An agent token cannot '${op}'.`);
        if (agentOp && claimed !== undefined && claimed !== principal.agentId) {
          throw new AccessError("agent_mismatch", "agentId does not match the token's agent.");
        }
        return agentOp ? { agentId: principal.agentId } : {};
    }
  }

  /**
   * Issues a token. Admin tokens manage the workspace; agent tokens are bound to an existing, active agent.
   * `expiresInSeconds` is a lifetime counted on the service clock from now: agent tokens default to 90 days,
   * admin tokens to no expiry.
   */
  issueToken(req: { role: TokenRole; tokenHash: string; agentId?: string; label?: string; expiresInSeconds?: unknown }, by?: Principal): TokenInfo {
    if (req.role !== "admin" && req.role !== "agent") throw new Error("role must be 'admin' or 'agent'.");
    if (req.role === "admin" && req.agentId !== undefined) throw new Error("An admin token is not bound to an agent.");
    const label = checkLabel(req.label);
    const agentId = req.agentId === undefined ? undefined : checkId("agentId", req.agentId);
    const ttlSeconds = checkTokenTtl(req.expiresInSeconds);
    return this.store.transaction(() => {
      if (req.role === "agent" && (!agentId || !this.isActiveAgent(agentId))) {
        throw new Error("An agent token needs the id of an active agent.");
      }
      return this.putToken(req.role, req.tokenHash, agentId, label, this.actorFor(by), ttlSeconds);
    });
  }

  listTokens(): TokenInfo[] {
    return this.store.listTokens().map(tokenInfo);
  }

  /**
   * Revokes one token. If it was the last active token of its agent, that agent's leases are
   * released too: nobody is left who could heartbeat them. Revoking a revoked token is a no-op.
   */
  revokeToken(tokenId: string, by?: Principal): { token: TokenInfo; released: Lease[] } | undefined {
    tokenId = checkId("tokenId", tokenId);
    return this.store.transaction(() => {
      const token = this.store.getToken(tokenId);
      if (!token) return undefined;
      if (token.revokedAt !== undefined) return { token: tokenInfo(token), released: [] };
      const actor = this.actorFor(by);
      this.markRevoked(token, actor);
      const orphaned =
        token.role === "agent" &&
        token.agentId !== undefined &&
        !this.store.tokensForAgent(token.agentId).some((t) => t.revokedAt === undefined);
      const released = orphaned ? this.releaseAllFor(token.agentId!, actor) : [];
      return { token: tokenInfo(token), released };
    });
  }

  /** Revokes an agent: all its tokens, all its leases, and any future claim or takeover. */
  revokeAgent(agentId: string, by?: Principal): { agent: Agent; tokens: TokenInfo[]; released: Lease[] } | undefined {
    agentId = checkId("agentId", agentId);
    return this.store.transaction(() => {
      const agent = this.store.getAgent(agentId);
      if (!agent) return undefined;
      const tokens = this.store.tokensForAgent(agentId).filter((t) => t.revokedAt === undefined);
      const actor = this.actorFor(by);
      for (const t of tokens) this.markRevoked(t, actor);
      if (agent.revokedAt === undefined) {
        agent.revokedAt = this.now();
        this.store.putAgent(agent);
        this.log({ event: "agent_revoked", agentId, actor });
      }
      this.store.deleteContact(agentId); // a revoked agent is no longer watched for reachability
      const released = this.releaseAllFor(agentId, actor);
      return { agent, tokens: tokens.map(tokenInfo), released };
    });
  }

  /**
   * Makes a workspace whose storage was just put back to an earlier moment safe to use (docs/issues/078). Runs once,
   * before the workspace answers anyone, in one transaction:
   *  - fencing tokens and ledger sequence numbers continue above every one already used (invariant 5);
   *  - every restored lease ends. It says who held what then, not now, and its holder may have released it since;
   *  - what was revoked since stays revoked;
   *  - nobody waits any more, and an address for notices that was changed or removed since does not come back;
   *  - every key that needed an approval then, or just before, needs one, and is frozen: a person approves again;
   *  - nonce results are dropped: they answer with leases that no longer exist;
   *  - a `workspace_restored` row names the actor and the reason.
   */
  applyRestore(carry: RestoreCarry, info: { id: string; target: RestoreTarget; reason: string }, by: Principal): { leasesEnded: number; fence: number } {
    return this.store.transaction(() => {
      const actor = this.actorFor(by);
      const last = this.store.highestLedgerRow();
      const leases = this.store.allLeases();
      const fence = leases.reduce((max, l) => Math.max(max, l.fencingToken), carry.fence);
      noteRestored(this.store, fence);
      this.store.raiseFencingFloor(fence);
      this.store.raiseLedgerFloor(carry.ledgerSeq);
      // The verifier reads this range to explain the gap, and nothing from "; reason: " on: that is a person's text.
      const gap = carry.ledgerSeq > last ? `; ledger rows seq ${last + 1} to ${carry.ledgerSeq} are not in it` : "";
      this.log({
        event: "workspace_restored",
        detail: `${describeTarget(info.target)}${gap}; restore ${info.id}; leases ended: ${leases.length}; fencing tokens continue above ${fence}; reason: ${info.reason}`,
        actor,
      });
      for (const l of leases) {
        this.store.deleteLease(l.id);
        this.log({ event: "release", agentId: l.agentId, key: l.key, mode: l.mode, leaseId: l.id, fencingToken: l.fencingToken, detail: "workspace restored", actor });
        this.logEscalationEnd(l, "workspace restored", actor);
      }
      for (const { id, revokedAt } of carry.revokedTokens) {
        const token = this.store.getToken(id);
        if (!token || token.revokedAt !== undefined) continue;
        this.store.putToken({ ...token, revokedAt });
        this.log({ event: "token_revoked", agentId: token.agentId, detail: `${id} role=${token.role}; revoked before the restore`, actor });
      }
      for (const { id, revokedAt } of carry.revokedAgents) {
        const agent = this.store.getAgent(id);
        if (!agent || agent.revokedAt !== undefined) continue;
        this.store.putAgent({ ...agent, revokedAt });
        this.store.deleteContact(id);
        this.log({ event: "agent_revoked", agentId: id, detail: "revoked before the restore", actor });
      }
      this.closeApprovals(carry.approvals ?? [], actor);
      this.waiting(undefined, (w) => w.restored(carry.noticeAddressId, actor));
      this.store.deleteNoncesBefore(Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER);
      return { leasesEnded: leases.length, fence };
    });
  }

  /** Rule R14. `before`: the marked keys as they were just before the restore. None if an older version of the service read them. */
  private closeApprovals(before: CarriedApproval[], actor: Actor | undefined): void {
    const then = new Map(this.store.listApprovals().map((r) => [r.key, r]));
    const carried = new Map(before.map((c) => [c.key, c]));
    for (const key of [...new Set([...then.keys(), ...carried.keys()])].sort()) {
      const mine = then.get(key);
      const theirs = carried.get(key);
      const note = "The workspace was restored to an earlier moment.";
      const ended = theirs?.open?.version ?? (theirs?.ended ? undefined : mine?.open?.version);
      const at = this.now();
      const version = this.log({
        event: "approval_frozen", key, detail: note, actor,
        approval: { previous: theirs?.version ?? mine?.version, ...(ended !== undefined ? { ended } : {}) },
      });
      const merged = mergeApproval(key, mine && { record: mine, freezes: this.store.freezesOf(key) }, theirs, { version, at, note, ...(actor ? { actor } : {}) });
      this.store.deleteFreezes(key);
      for (const f of merged.freezes) this.store.addFreeze(f);
      this.store.putApproval(merged.record);
    }
  }

  private putToken(role: TokenRole, hash: string, agentId: string | undefined, label: string | undefined, actor: Actor | undefined, ttlSeconds?: number): TokenInfo {
    if (!/^[0-9a-f]{64}$/.test(hash)) throw new Error("tokenHash must be a hex SHA-256.");
    if (this.store.getTokenByHash(hash)) throw new Error("Token already exists.");
    const createdAt = this.now();
    const seconds = ttlSeconds ?? (role === "agent" ? DEFAULT_AGENT_TOKEN_TTL_SECONDS : undefined);
    const record: TokenRecord = { id: this.newId(), hash, role, agentId, label, createdAt };
    if (seconds !== undefined) record.expiresAt = createdAt + seconds * 1000;
    this.store.putToken(record);
    this.log({ event: "token_issued", agentId, detail: `${record.id} role=${role}${label ? ` label=${label}` : ""}`, actor });
    return tokenInfo(record);
  }

  private markRevoked(token: TokenRecord, actor: Actor | undefined): void {
    token.revokedAt = this.now();
    this.store.putToken(token);
    this.log({ event: "token_revoked", agentId: token.agentId, detail: `${token.id} role=${token.role}`, actor });
  }

  /** Releases every lease an agent holds, live or lapsed, and ends its waits: it can no longer act. */
  private releaseAllFor(agentId: string, actor?: Actor): Lease[] {
    const leases = this.store.leasesForAgent(agentId);
    for (const l of leases) {
      this.store.deleteLease(l.id);
      this.log({ event: "release", agentId, key: l.key, mode: l.mode, leaseId: l.id, fencingToken: l.fencingToken, detail: "revoked", actor });
      this.logEscalationEnd(l, "revoked", actor);
    }
    this.waiting(undefined, (w) => w.revoked(agentId, actor));
    return leases;
  }

  /** Expiry is judged on the service clock only (invariant 6). */
  private isExpired(token: TokenRecord): boolean {
    return token.expiresAt !== undefined && this.now() >= token.expiresAt;
  }

  private isActiveAgent(agentId: string): boolean {
    const agent = this.store.getAgent(agentId);
    return agent !== undefined && agent.revokedAt === undefined;
  }

  // ----- Coordination -----

  claim(input: ClaimRequest): ClaimResult {
    // Validated before the transaction, so text that breaks a limit never reaches the ledger.
    const req: ClaimRequest = {
      agentId: checkId("agentId", input.agentId),
      key: checkKey(input.key),
      mode: checkMode(input.mode),
      ttlMs: checkTtl(input.ttlMs),
      etaMs: checkEta(input),
      purpose: checkPurpose(input.purpose),
      nonce: checkNonce(input.nonce),
    };
    const ask = checkWaitAsk(input.wait);
    return this.store.transaction(() => {
      const prior = this.store.getNonceResult(req.agentId, req.nonce);
      if (prior) return JSON.parse(prior) as ClaimResult;

      // Lapsed leases are logged as expired before the decision, so a re-claim after a lapse
      // is a new lease (new id) and the old one still gets its single `expire` row.
      this.sweepLapsed(this.now());
      const before = this.leaseIds(req.agentId);
      const { result: decided, denial, line } = this.evaluateClaim(req);
      if (denial) this.log(denial);
      const result = this.noteWait(req, [req.key], ask, decided, line, before);
      this.store.putNonceResult(req.agentId, req.nonce, JSON.stringify(result), this.now());
      return result;
    });
  }

  /**
   * After a claim, single or batch, is decided: what it means for the agent's waits (docs/design.md "Waiting agents"). If the
   * claim declared one, adds `wait` to a `conflict` and `alreadyHeld` to a grant, and changes nothing else about the result.
   * `keys`: those it asked for, in acquisition order. `line`: its place, if it was looked up. `before`: the ids of the leases
   * the agent held until then.
   */
  private noteWait<R extends ClaimResult | BatchClaimResult>(req: Omit<ClaimRequest, "key">, keys: string[], ask: WaitAsk | undefined, result: R, line?: LineView, before: string[] = []): R {
    if (result.status === "granted") this.endWaits(req.agentId, line);
    if (ask === undefined) return result;
    if (result.status === "granted") {
      const leases = "lease" in result ? [result.lease] : result.leases;
      return { ...result, alreadyHeld: leases.map((l) => l.id).filter((id) => before.includes(id)) };
    }
    if (result.status !== "conflict" && result.status !== "escalated") return result;
    const held = this.liveLeases(this.store.leasesForAgent(req.agentId));
    const { agentId, mode, purpose } = req;
    const wanted = { agentId, mode, purpose, keys: keys.filter((k) => !held.some((l) => this.sameKey(l.key, k))) };
    if (result.status === "conflict") {
      const refused = "failedKey" in result ? result.failedKey : keys[0];
      const wait = this.waiting<WaitReply>({ notRecorded: "error" }, (w) => w.ask({ ...wanted, refused }, ask));
      if (!("id" in wait)) return { ...result, wait };
      const estimate = this.forShow(undefined, () => this.estimateFor(wanted, line));
      return { ...result, wait: { ...wait, ...(line?.queued ? { place: line.ahead + 1 } : {}), ...(estimate ? { estimate } : {}) } };
    }
    // A workspace escalation holds the agent up for now. It is still asking, so a wait it has goes on.
    this.waiting(undefined, (w) => void w.refresh(wanted, ask));
    return result;
  }

  private leaseIds(agentId: string): string[] {
    return this.store.leasesForAgent(agentId).map((l) => l.id);
  }

  /** The agent has a new lease: a wait for what it now holds is over, and so is the one whose place the claim used. */
  private endWaits(agentId: string, line?: LineView): void {
    this.waiting(undefined, (w) => w.granted(agentId, line?.place && { place: line.place, keys: line.wanted }));
  }

  /**
   * Claims several keys at once (issue 096): the service sorts them into acquisition order with
   * the comparator the ranked check uses, then claims each in turn by the single-claim rules, in
   * one transaction. If any key is refused, the transaction rolls back, so nothing new is held and
   * leases the agent already held are as they were; the reply is that key's refusal. Each granted
   * key gets its own lease, fencing token and `claim_granted` row, as a single claim does. With
   * `wait`, a `conflict` records one wait, for every key that the agent does not hold.
   */
  claimBatch(input: BatchClaimRequest): BatchClaimResult {
    // Validated before the transaction, so text that breaks a limit never reaches the ledger.
    const keys = checkBatchKeys(input.keys);
    const base: Omit<ClaimRequest, "key"> = {
      agentId: checkId("agentId", input.agentId),
      mode: checkMode(input.mode),
      ttlMs: checkTtl(input.ttlMs),
      etaMs: checkEta(input),
      purpose: checkPurpose(input.purpose),
      nonce: checkNonce(input.nonce),
    };
    const ask = checkWaitAsk(input.wait);
    try {
      return this.store.transaction(() => {
        const prior = this.store.getNonceResult(base.agentId, base.nonce);
        if (prior) return JSON.parse(prior) as BatchClaimResult;
        this.sweepLapsed(this.now());
        const before = this.leaseIds(base.agentId);
        const { result: decided, line } = this.decideBatch(base, keys);
        const result = this.noteWait(base, keys, ask, decided, line, before);
        this.store.putNonceResult(base.agentId, base.nonce, JSON.stringify(result), this.now());
        return result;
      });
    } catch (err) {
      if (!(err instanceof BatchRefused)) throw err;
      // The attempt rolled back whole, its grants and its rows. Nothing ran in between (the engine is
      // synchronous), so the refusal is recorded now, with its nonce, in a transaction of its own.
      return this.store.transaction(() => {
        this.sweepLapsed(this.now());
        this.log(err.denial);
        const result = this.noteWait(base, err.result.order, ask, err.result, err.line);
        this.store.putNonceResult(base.agentId, base.nonce, JSON.stringify(result), this.now());
        return result;
      });
    }
  }

  private decideBatch(base: Omit<ClaimRequest, "key">, keys: string[]): { result: BatchClaimResult; line?: LineView } {
    if (!this.isActiveAgent(base.agentId)) return { result: { status: "unknown_agent", agentId: base.agentId } };
    const { order, invalid } = this.keyOrder(keys);
    const ordered = order.map((o) => o.key);
    const sequence = [...invalid.map((i) => i.key), ...ordered];
    const refuse = (key: string, { result, denial }: Refusal, line?: LineView): never => {
      if (result.status === "granted" || result.status === "unknown_agent") throw new Error("unreachable: the agent was checked above");
      const detail = `${denial.detail}; batch of ${sequence.length}: nothing granted`;
      throw new BatchRefused({ ...result, failedKey: key, order: ordered }, { ...denial, detail }, line);
    };
    // First whatever refuses the batch until it is changed: keys that cannot be claimed at all, then the mode and the order. It
    // must not get a `conflict` and wait, because it could hold keys back from others and never be granted.
    const together: ResourceSpec[] = [];
    for (const key of sequence) {
      const checked = this.checkClaim({ ...base, key }, together);
      if ("refusal" in checked) return refuse(key, checked.refusal);
      together.push(checked.resource);
    }
    // Read before any grant: the queue decides about the whole batch, by what the agent held until now.
    const line = this.lineFor(base.agentId, ordered, base.mode);
    const leases: Lease[] = [];
    for (const key of ordered) {
      const { result, denial } = this.evaluateClaim({ ...base, key }, line);
      if (result.status !== "granted") return refuse(key, { result, denial: denial! }, line);
      leases.push(result.lease);
    }
    if (line.heldBack) return refuse(line.heldBack.key, line.heldBack, line);
    return { result: { status: "granted", leases }, line };
  }

  /**
   * Puts keys in acquisition order (issue 096): the order of `compareOrder`, which the ranked check
   * uses, under this workspace's path case. Read-only. Keys come back as given, each once (another
   * spelling of a key already listed is dropped). Keys that cannot be claimed are listed in `invalid`.
   */
  sortKeys(keys: unknown): KeyOrder {
    return this.keyOrder(checkBatchKeys(keys));
  }

  private keyOrder(keys: string[]): KeyOrder {
    const order: KeyOrder["order"] = [];
    const invalid: KeyOrder["invalid"] = [];
    const seen: string[] = [];
    for (const key of keys) {
      if (seen.some((k) => this.sameKey(k, key))) continue;
      seen.push(key);
      const r = this.resolveClaimKey(key);
      if (r.ok) order.push({ key, rank: r.resource.rank });
      else if (r.result.status === "invalid_key") invalid.push({ key, status: "invalid_key", reason: r.result.reason });
      else invalid.push({ key, status: "unknown_resource" });
    }
    order.sort((a, b) => this.compare(a, b));
    return { order, invalid };
  }

  /** The resource a claim names, or why it cannot be claimed. Shared by claims and the key order. */
  private resolveClaimKey(
    key: string,
    defined = (key: string) => this.definitionOf(key),
  ):
    | { ok: true; resource: ResourceSpec; path: PathPattern | undefined }
    | { ok: false; result: Extract<ClaimResult, { status: "invalid_key" | "unknown_resource" }>; detail: string } {
    if (key === ESCALATION_KEY) {
      const reason = "reserved for the workspace escalation (use escalate)";
      return { ok: false, result: { status: "invalid_key", key, reason }, detail: `invalid_key: ${reason}` };
    }
    let path: PathPattern | undefined;
    if (isPathKey(key)) {
      const parsed = this.parsePath(key);
      if (!parsed.ok) return { ok: false, result: { status: "invalid_key", key, reason: parsed.reason }, detail: `invalid_key: ${parsed.reason}` };
      path = parsed.pattern;
    }
    const resource = this.resolveResource(key, defined);
    if (!resource) return { ok: false, result: { status: "unknown_resource", key }, detail: "unknown_resource" };
    return { ok: true, resource, path };
  }

  /** A refused claim, with the `claim_denied` row that records it, unwritten. */
  private refusal({ agentId, key, mode }: Pick<ClaimRequest, "agentId" | "key" | "mode">, result: ClaimResult, detail: string, leaseId?: string): Refusal {
    return { result, denial: { event: "claim_denied", agentId, key, mode: mode ?? "exclusive", ...(leaseId !== undefined ? { leaseId } : {}), detail } };
  }

  /**
   * What refuses a claim whatever other agents hold: the key, the mode, and the order. `together`: the resources that the
   * same batch claims before this one, which it would hold by then.
   */
  private checkClaim(req: ClaimRequest, together: ResourceSpec[] = []): { resource: ResourceSpec; path: PathPattern | undefined } | { refusal: Refusal } {
    const mode = req.mode ?? "exclusive";
    const resolved = this.resolveClaimKey(req.key);
    if (!resolved.ok) return { refusal: this.refusal(req, resolved.result, resolved.detail) };
    const { resource, path } = resolved;
    if (resource.modes && !resource.modes.includes(mode)) {
      return { refusal: this.refusal(req, { status: "mode_not_allowed", key: req.key, mode }, `mode_not_allowed:${mode}`) };
    }

    // Ranked acquisition: the requested resource must lie entirely after everything held.
    // For path keys that means after the whole span, so a waiter only ever waits on a
    // resource that sorts after everything it holds, even when resources overlap.
    const requested = this.span(resource.key, resource.rank);
    const offends = (l: { key: string; rank: number }) => !wholeBefore(this.span(l.key, l.rank), requested);
    const held = this.liveLeases(this.store.leasesForAgent(req.agentId)).filter((l) => !this.sameKey(l.key, req.key));
    const highest = this.highestOf(held.filter(offends));
    const other = highest ?? this.highestOf(together.filter(offends));
    if (other) {
      return {
        refusal: this.refusal(
          req,
          {
            status: "rank_violation",
            requested: { key: resource.key, rank: resource.rank },
            highestHeld: { key: other.key, rank: other.rank },
            message: rankViolationMessage(resource.key, other.key, wholeBefore(requested, this.span(other.key, other.rank)), !highest),
          },
          `rank_violation: ${highest ? "holds" : "in one batch with"} ${other.key}@${other.rank}`,
        ),
      };
    }
    return { resource, path };
  }

  /**
   * Decides one claim. A grant is applied, with its ledger rows. A refusal changes nothing and comes
   * back with the `claim_denied` row that records it, unwritten: a single claim writes it at once,
   * a batch claim after rolling back the batch (issue 096). `batch`: the line of the batch it is part
   * of. The queue decides about that as a whole, so it refuses nothing here.
   */
  private evaluateClaim(req: ClaimRequest, batch?: LineView): { result: ClaimResult; denial?: Omit<LedgerEvent, "ts">; line?: LineView } {
    const mode = req.mode ?? "exclusive";
    if (!this.isActiveAgent(req.agentId)) return { result: { status: "unknown_agent", agentId: req.agentId } };
    const checked = this.checkClaim(req);
    if ("refusal" in checked) return checked.refusal;
    const { resource, path } = checked;

    // A workspace escalation stops new work (issue 017). Checked after ranking, before conflicts.
    const escalation = this.escalationBlocking(req.agentId);
    if (escalation) return this.refusal(req, { status: "escalated", escalation }, escalatedDetail(escalation));

    const line = batch ?? this.lineFor(req.agentId, [req.key], mode);

    // Re-claiming a resource the agent already holds refreshes that lease instead of duplicating it.
    // The sweep above has run, so an existing lease is live.
    // Another spelling of the same key (NFD, or a case variant in an insensitive workspace) is the same lease.
    const existing = this.store.leasesForAgent(req.agentId).find((l) => this.sameKey(l.key, req.key));
    const upgrade = existing?.mode === "shared" && mode === "exclusive";

    const others = this.liveLeases(this.overlappingLeases(req.key, path)).filter((l) => l.agentId !== req.agentId);
    const blocking = others.filter((l) => modesConflict(l.mode, mode));
    if (blocking.length > 0) {
      const now = this.now();
      const holders = blocking.map((l) => holderOf(l, now));
      // An upgrade is a second acquisition of a resource already held, so ranking cannot order
      // it: two shared holders upgrading would each wait on the other forever. It is granted
      // only at once, never waited for. The agent keeps its shared lease and is told to release
      // it and claim exclusive, which is ordinary ranked acquisition (docs/issues/035).
      if (upgrade) return this.refusal(req, { status: "upgrade_conflict", key: req.key, holders }, "upgrade_conflict", existing.id);
      return { ...this.refusal(req, { status: "conflict", holders, ...line.shown }, "conflict"), line };
    }
    // Free, but an older wait goes first (issue 013). Asked last: the queue only ever adds a refusal.
    if (!batch && line.heldBack) return { result: line.heldBack.result, denial: line.heldBack.denial, line };

    const t = this.now();
    const lease: Lease = {
      id: existing?.id ?? this.newId(),
      key: existing?.key ?? req.key,
      agentId: req.agentId,
      mode,
      rank: resource.rank,
      fencingToken: this.store.nextFencingToken(),
      grantedAt: t,
      heartbeatAt: t,
      ttlMs: req.ttlMs ?? this.config.defaultTtlMs,
      etaAt: finishTime(req.etaMs, t, existing),
      purpose: req.purpose,
    };
    this.store.putLease(lease);
    this.log({ event: "claim_granted", agentId: req.agentId, key: lease.key, mode: lease.mode, leaseId: lease.id, fencingToken: lease.fencingToken, detail: req.purpose });
    if (upgrade) this.log({ event: "upgrade", agentId: req.agentId, key: lease.key, mode: lease.mode, leaseId: lease.id, fencingToken: lease.fencingToken, detail: "shared -> exclusive" });
    return { result: { status: "granted", lease }, line };
  }

  // ----- The queue (docs/issues/013, docs/design.md "The queue"). R1 to R5 are its rules there. -----

  /** The `waitQueue` setting in force. Off: leases alone decide. */
  get waitQueue(): WaitQueueMode {
    return readWaitQueue(this.store.getSetting(WAIT_QUEUE_SETTING));
  }

  /**
   * Where a claim is in the line: its place, the waits that hold it back, and the refusal if there are any. Read it before
   * the claim changes anything. It grants nothing and stores nothing. A fault in here means no queue for this claim: leases
   * alone decide. So all that the queue adds to a reply is made in here, and what uses it only passes it on.
   */
  private lineFor(agentId: string, keys: string[], mode: LeaseMode = "exclusive"): LineView {
    const none: LineView = { wanted: [], ahead: 0, shown: {}, queued: false, older: [] };
    return this.faultless(none, () => {
      const waits = this.waits.openWaits();
      const queued = this.waitQueue === "on";
      if (waits.length === 0) return { ...none, queued };
      const held = this.liveLeases(this.store.leasesForAgent(agentId));
      const wanted = keys.filter((k) => !held.some((l) => this.sameKey(l.key, k)));
      if (wanted.length === 0) return { ...none, queued }; // a refresh or an upgrade, which the queue never refuses
      const place = this.waits.placeOf({ agentId, keys: wanted, mode }, waits);
      const older = place ? waits.slice(0, waits.indexOf(place)) : waits;
      const { ahead, finish } = queued ? this.waitsAhead(older, { agentId, keys: wanted, mode }) : { ahead: [] };
      if (ahead.length === 0) return { ...none, place, wanted, queued, older, finish };
      const shown = this.showAhead(ahead);
      return { place, wanted, queued, ahead: ahead.length, shown, heldBack: this.heldBack({ agentId, keys: wanted, mode }, ahead, shown), older, finish };
    });
  }

  /** The refusal of a claim that only the queue refuses: nobody has the key, or the modes agree, but an older wait goes first. */
  private heldBack({ agentId, keys, mode }: { agentId: string; keys: string[]; mode: LeaseMode }, ahead: Ahead[], shown: LineView["shown"]): LineView["heldBack"] {
    const key = keys.find((k) => ahead.some((x) => x.kept.includes(k)))!;
    return { key, ...this.refusal({ agentId, key, mode }, { status: "conflict", holders: [], ...shown }, `conflict; behind the wait of ${ahead[0].wait.agentId}`) };
  }

  /** What a refusal says about the line. */
  private showAhead(ahead: Ahead[]): LineView["shown"] {
    const now = this.now();
    const listed = ahead.slice(0, AHEAD_LISTED).map(({ wait, key, next }): WaitAhead => (
      { agentId: wait.agentId, key, mode: wait.mode, waitedMs: Math.max(0, now - wait.since), next, expiresInMs: freshUntil(wait) - now }
    ));
    return { ahead: listed, ...(ahead.length > listed.length ? { moreAhead: ahead.length - listed.length } : {}) };
  }

  /** The waits among `older`, oldest first, that hold this claim back (R1 to R4). */
  private waitsAhead(older: WaitRecord[], claim: { agentId: string; keys: string[]; mode: LeaseMode }): { ahead: Ahead[]; finish?: LineView["finish"] } {
    const t = this.now();
    const fresh = older.filter((w) => freshUntil(w) > t); // R1b
    if (fresh.every((w) => w.agentId === claim.agentId)) return { ahead: [] };
    const { claimed, heldBy, near, keeps, inTheWay, line } = this.readLine(fresh, claim.keys);
    const age = new Map(fresh.map((w, i) => [w, i]));
    const { behind } = inTheWay({ ...claim, keys: claimed, held: heldBy.get(claim.agentId) ?? [] });
    const ahead = behind
      .flatMap((x) => {
        const kept = claim.keys.filter((_, i) => keeps(x, claimed[i]));
        const clashes = x.keys.findIndex((o) => claimed.some((k) => near(k).has(o)));
        return x.waits.filter((w) => w.agentId !== claim.agentId).map((wait) => ({ wait, key: keysOf(wait)[clashes], kept, next: x.way.isEmpty() }));
      })
      .sort((a, b) => age.get(a.wait)! - age.get(b.wait)!);
    return { ahead, finish: () => this.finishThrough(line, { ...claim, keys: claimed }, behind) };
  }

  /**
   * Puts these waits, oldest first, in line (R1 to R3), for one of two questions. Everything is read once. A key, of a wait, a
   * lease or a claim, is known by a number here, the same for every spelling.
   *  - With `claimedKeys`: what is ahead of a claim for them? The waits must all be fresh, and only those that overlap the claim,
   *    directly or through others, are looked at. With `all`, to show the line, every wait is, and these are any keys.
   *  - Without, for notices: which waits have no lease in their way, but others ahead of them? They are in `behind`. A wait that
   *    is not fresh is ahead of nobody, but can be behind others.
   * `placed` has each wait that counts, oldest first, for what is only shown (`standings`).
   */
  private readLine(waits: WaitRecord[], claimedKeys?: string[], all = false) {
    const t = this.now();
    const [numbers, areas] = [new Map<string, number>(), [] as (PathPattern | string)[]];
    const numberOf = (key: string): number => {
      const name = isPathKey(key) ? canonicalPath(key, this.pathOptions()) : key;
      let n = numbers.get(name);
      if (n === undefined) numbers.set(name, (n = areas.push(isPathKey(key) ? this.pathPattern(key) : key) - 1));
      return n;
    };
    const listed = <T>(lists: T[][], at: number, item: T) => void (lists[at] ??= []).push(item);
    const [waitsOn, leasesOn, heldBy] = [[] as number[][], [] as { lease: Lease; span: OrderSpan }[][], new Map<string, OrderSpan[]>()];
    const keysOfWait = waits.map((w) => (w.keys ? [...new Set(w.keys.map(numberOf))] : [numberOf(w.key)]));
    keysOfWait.forEach((keys, i) => keys.forEach((k) => listed(waitsOn, k, i)));
    const claimed = (claimedKeys ?? []).map(numberOf);
    const leases = this.liveLeases(this.store.allLeases()).filter((l) => !isEscalation(l));
    for (const lease of leases) {
      const span = this.span(lease.key, lease.rank);
      listed(leasesOn, numberOf(lease.key), { lease, span });
      const held = heldBy.get(lease.agentId);
      if (held) held.push(span);
      else heldBy.set(lease.agentId, [span]);
    }
    const [find, found, sets] = [overlapFinder(areas, this.patternsOverlap), [] as number[][], [] as NumberSet[]];
    /** The keys that overlap this one, itself among them: to go through, and as a set. */
    const overlapping = (k: number): number[] => (found[k] ??= find(areas[k]));
    const near = (k: number): NumberSet => (sets[k] ??= new NumberSet(areas.length, overlapping(k)));

    // The waits that matter: those that overlap the claim, those that overlap them, and so on. Or all that overlap another.
    const overlapsAnother = (i: number): boolean => keysOfWait[i].some((k) => overlapping(k).some((o) => waitsOn[o]?.some((other) => other !== i)));
    const [matter, keys] = [new Set(all ? waits.keys() : claimedKeys ? [] : [...waits.keys()].filter(overlapsAnother)), new Set(all ? [] : claimed)];
    for (const k of keys) {
      for (const o of overlapping(k)) {
        for (const i of waitsOn[o] ?? []) {
          matter.add(i);
          for (const own of keysOfWait[i]) keys.add(own);
        }
      }
    }

    /** R3: whether these waits keep a key that others want. */
    const keeps = (x: Waiting, k: number): boolean => {
      let answer = x.keeps.get(k);
      if (answer === undefined) {
        const over = near(k);
        answer = x.keys.some((o) => over.has(o)) && over.meets(x.kept);
        x.keeps.set(k, answer);
      }
      return answer;
    };
    /**
     * R2: what a wait keeps from others. All of its keys in its turn, and always if it is for one file or one named resource.
     * Any other wait that something is in the way of keeps only what is in its way, at a certain age all, and after that nothing.
     */
    const keptBy = (wait: WaitRecord, own: number[], way: NumberSet): NumberSet => {
      const age = t - wait.since;
      if (way.isEmpty() || (own.length === 1 && isOneThing(areas[own[0]]))) return new NumberSet(areas.length, own);
      if (age < WAIT_LIMITS.keepsAllAfterMs) return way;
      return new NumberSet(areas.length, age < WAIT_LIMITS.keepsAllUntilMs ? own : []);
    };
    const inLine: Waiting[][] = []; // by key, the waits that count, oldest first
    let asked = 0;
    /** R2: what is in the way of someone who wants these keys, behind everyone in line so far. */
    const inTheWay = (who: { agentId: string; keys: number[]; mode: LeaseMode; held: OrderSpan[] }) => {
      const [way, behind] = [new NumberSet(areas.length), [] as Waiting[]];
      let floor: OrderSpan | undefined;
      asked++;
      for (const k of who.keys) {
        for (const o of overlapping(k)) {
          for (const { lease, span } of leasesOn[o] ?? []) {
            if (lease.agentId === who.agentId || !modesConflict(lease.mode, who.mode)) continue;
            way.add(o);
            floor = earlier(floor, span);
          }
          for (const x of inLine[o] ?? []) {
            if (x.askedBy !== asked) {
              x.askedBy = asked;
              const { floor: from } = x;
              x.holdsBack = // R3
                modesConflict(x.mode, who.mode) &&
                x.waits.some((w) => w.agentId !== who.agentId) &&
                who.keys.some((q) => keeps(x, q)) &&
                (!from || who.held.every((h) => wholeBefore(h, from)));
              if (x.holdsBack) {
                behind.push(x);
                floor = earlier(floor, from);
              }
            }
          }
        }
      }
      for (const x of behind) for (const k of who.keys) if (keeps(x, k)) way.addCommon(near(k), x.kept);
      return { way, floor, behind };
    };

    const direct = new Map<string, ReadonlySet<Lease>>();
    /** The leases in the way of a wait that counts. None is its own agent's: those come before all of its keys (R1d). */
    const leasesOf = (kind: string, keys: number[], mode: LeaseMode): ReadonlySet<Lease> => {
      let found = direct.get(kind);
      if (!found) direct.set(kind, (found = new Set(keys.flatMap((k) => overlapping(k).flatMap((o) => (leasesOn[o] ?? []).map((l) => l.lease))).filter((l) => modesConflict(l.mode, mode)))));
      return found;
    };
    const [behind, unions] = [new Map<string, Behind>(), new Map<ReadonlySet<Lease>, Map<ReadonlySet<Lease>, ReadonlySet<Lease>>>()];

    const counts = this.waitCounter(heldBy, matter.size);
    const alike = new Map<string, Waiting>(); // the last of those with the same keys and mode
    const placed: Placed[] = [];
    for (const i of [...matter].sort((a, b) => a - b)) {
      const [wait, own] = [waits[i], keysOfWait[i]];
      const held = heldBy.get(wait.agentId) ?? [];
      if (!counts(wait, held)) continue;
      const { way, floor, behind: ahead } = inTheWay({ agentId: wait.agentId, keys: own, mode: wait.mode, held });
      const kind = `${wait.mode} ${own.join()}`;
      let [waitsFor, turn]: [Waiting["leases"], Waiting["turn"]] = [undefined, undefined];
      if (!claimedKeys) {
        waitsFor = leasesOf(kind, own, wait.mode);
        if (waitsFor.size === 0 && ahead.length > 0) {
          waitsFor = union(ahead.map((x) => x.leases!), unions);
          const [x, first] = ahead.map((x) => [x, x.waits.find((w) => w.agentId !== wait.agentId)!] as const).reduce((a, b) => (byAge(a[1], b[1]) < 0 ? a : b));
          turn = x.way.isEmpty() ? first.id : x.turn;
          behind.set(wait.id, { first, key: keysOf(wait)[own.findIndex((k) => keeps(x, k))], leases: waitsFor, turn: turn! });
        }
        if (freshUntil(wait) <= t) continue; // R1b
      }
      const kept = keptBy(wait, own, way);
      const at: Placed = { wait, keys: own, kind, ahead, next: way.isEmpty() };
      placed.push(at);
      if (kept.isEmpty()) continue;
      const last = alike.get(kind);
      if (last && last.kept.equals(kept) && last.floor === floor && last.leases === waitsFor && last.way.equals(way)) {
        last.waits.push(wait);
        at.as = last;
        continue;
      }
      const x: Waiting = { waits: [wait], keys: own, mode: wait.mode, way, floor, kept, leases: waitsFor, turn, keeps: new Map(), askedBy: 0, holdsBack: false };
      alike.set(kind, x);
      at.as = x;
      for (const k of own) listed(inLine, k, x);
    }

    /** The first in line that keeps this key, if nobody holds any of it. `shared`: all that keep it would share it, so none refuses a shared claim. */
    const keeperOf = (k: number): { first: WaitRecord; shared: boolean } | undefined => {
      if (overlapping(k).some((o) => leasesOn[o])) return undefined;
      const keepers = overlapping(k).flatMap((o) => (inLine[o] ?? []).filter((x) => keeps(x, k)));
      if (keepers.length === 0) return undefined;
      return { first: keepers.map((x) => x.waits[0]).reduce((a, b) => (byAge(a, b) <= 0 ? a : b)), shared: keepers.every((x) => x.mode === "shared") };
    };
    return { claimed, heldBy, near, keeps, inTheWay, behind, keeperOf, line: { placed, overlapping, leasesOf } };
  }

  // What follows is only shown, on the dashboard, in a message or in a reply. It runs after a claim is decided or apart from
  // any, and always in `forShow`, so that nothing in it can change what is decided.

  /** Runs what only shows something. A fault in it is reported and costs nothing but that. */
  private forShow<T>(fallback: T, fn: () => T): T {
    try {
      return fn();
    } catch (err) {
      this.config.onWaitFault?.(err);
      return fallback;
    }
  }

  /**
   * Goes through the line as `readLine` built it, from the oldest wait on, and adds up when each may be served (docs/design.md
   * "How long a wait may take"). `each` gets that, how many waits are ahead of it, and the oldest of them. Returns what the waits
   * `ahead` add to what is known `direct`ly, from the leases in the way.
   */
  private standings({ placed, leasesOf }: Line, each?: (at: Placed, finish: Finish, before: number, first?: WaitRecord) => void) {
    const t = this.now();
    const direct = new Map<string, Finish>();
    const directOf = ({ kind, keys, wait }: Placed): Finish => {
      if (!direct.has(kind)) direct.set(kind, finishOf([...leasesOf(kind, keys, wait.mode)], t));
      return direct.get(kind);
    };
    const reached = new Map<Waiting, Reached>();
    const through = (ahead: Waiting[], direct: Finish): Finish => ahead.reduce((all, x) => later(all, reached.get(x)!.bound), direct);
    for (const at of placed) {
      const { wait, ahead, as } = at;
      const finish = through(ahead, directOf(at));
      if (each) {
        let [before, first]: [number, WaitRecord | undefined] = [0, undefined];
        for (const x of ahead) {
          const { waits, of } = reached.get(x)!;
          before += waits.length - (of.get(wait.agentId) ?? 0);
          const oldest = waits[0].agentId !== wait.agentId ? waits[0] : waits.find((w) => w.agentId !== wait.agentId)!;
          if (!first || byAge(oldest, first) < 0) first = oldest;
        }
        each(at, finish, before, first);
      }
      if (!as) continue;
      const so = reached.get(as) ?? { waits: [], of: new Map<string, number>(), oneThing: this.isForOneThing(keysOf(wait)), finish: undefined, bound: undefined };
      reached.set(as, so);
      so.waits.push(wait);
      so.of.set(wait.agentId, (so.of.get(wait.agentId) ?? 0) + 1);
      so.finish = later(so.finish, finish);
      so.bound = passing({ finish: so.finish, oneThing: so.oneThing, oldest: so.waits[0].since, youngest: wait.since }, t);
    }
    return through;
  }

  /** For a claim: when the leases in its way, and those that the waits `ahead` of it wait for, are done. */
  private finishThrough(line: Line, { agentId, keys, mode }: { agentId: string; keys: number[]; mode: LeaseMode }, ahead: Waiting[]): Finish {
    const direct = finishOf([...line.leasesOf("claim", keys, mode)].filter((l) => l.agentId !== agentId), this.now());
    return ahead.length > 0 ? this.standings(line)(ahead, direct) : direct;
  }

  /** Whether a wait for these keys is for one file or one named resource, and so always keeps it (R2). */
  private isForOneThing(keys: string[]): boolean {
    return keys.length === 1 && (!isPathKey(keys[0]) || isOneThing(this.pathPattern(keys[0])));
  }

  /**
   * Of these open waits, oldest first, those for one thing that an older one of another agent is for as well. That one goes first
   * whenever it is its turn. It may keep nothing now, or have no place, and get it back. `numbers`: of their keys, for `overlapping`.
   */
  private withRivals(open: WaitRecord[], numbers: ReadonlyMap<string, number>, overlapping: (k: number) => number[]): ReadonlySet<string> {
    const found = new Set<string>();
    // By key and mode, the agent of the older waits for it. An empty text: there are several.
    const wanted: Partial<Record<LeaseMode, string>>[] = [];
    const SEVERAL = "";
    for (const { id, agentId, mode, ...w } of open) {
      const keys = keysOf(w).map((k) => numbers.get(k)!);
      const rival = (o: number) => (["exclusive", "shared"] as const).some((other) => {
        const by = wanted[o]?.[other];
        return by !== undefined && by !== agentId && modesConflict(other, mode);
      });
      if (this.isForOneThing(keysOf(w)) && overlapping(keys[0]).some(rival)) found.add(id);
      for (const k of keys) {
        const by = (wanted[k] ??= {});
        by[mode] = by[mode] === undefined || by[mode] === agentId ? agentId : SEVERAL;
      }
    }
    return found;
  }

  /** The same for a claim for one thing: whether one of these older waits is another agent's, and for it as well. */
  private hasRival({ agentId, keys, mode = "exclusive" }: { agentId: string; keys: string[]; mode?: LeaseMode }, older: WaitRecord[]): boolean {
    const clashes = this.clashesWith(keys, mode);
    return older.some((w) => w.agentId !== agentId && clashes(w));
  }

  /** Tells whether a wait clashes with these keys in this mode, by the overlap and mode rules of the queue. Whose it is does not matter. */
  private clashesWith(keys: string[], mode: LeaseMode): (w: WaitRecord) => boolean {
    const area = (k: string) => (isPathKey(k) ? this.pathPattern(k) : k);
    const find = overlapFinder(keys.map(area), this.patternsOverlap);
    return (w) => modesConflict(w.mode, mode) && keysOf(w).some((k) => find(area(k)).length > 0);
  }

  /** When a claim that was just refused, and waits, may be served. `line`: what was found when it was decided. */
  private estimateFor(claim: { agentId: string; keys: string[]; mode?: LeaseMode }, line?: LineView): Extract<WaitReply, { id: string }>["estimate"] {
    const t = this.now();
    const finish = line?.finish ? line.finish() : finishOf(this.blockerFinder()({ mode: "exclusive", ...claim }), t);
    const estimate = estimateOf(finish, !line?.queued || line.ahead > 0 || !this.isForOneThing(claim.keys) || this.hasRival(claim, line.older));
    return "unknown" in estimate ? estimate : { inMs: estimate.at - t, ...(estimate.notBefore ? { notBefore: true } : {}) };
  }

  /**
   * Where these open waits, oldest first, stand in line. With `resources`, also which of them, and of the keys that the waits are
   * for, are kept for one of them although nobody holds them. With the queue off no wait has a place and nothing is kept.
   */
  private showLine(open: WaitRecord[], blockers: Blockers, resources?: ResourceSpec[]): { places: Map<string, InLine>; kept: KeptKey[] } {
    const t = this.now();
    if (this.waitQueue !== "on") {
      const blocked = open.filter((w) => blockers(w).length > 0); // whoever asks first gets it, so it can always be later
      return { places: new Map(blocked.map((w) => [w.id, { estimate: estimateOf(finishOf(blockers(w), t), true) }])), kept: [] };
    }
    const keys = [...new Set([...(resources ?? []).map((r) => r.key), ...open.flatMap(keysOf)])];
    const { claimed, keeperOf, line } = this.readLine(open.filter((w) => freshUntil(w) > t), keys, true);
    const rivals = this.withRivals(open, new Map(keys.map((key, i) => [key, claimed[i]])), line.overlapping);
    const places = new Map<string, InLine>();
    this.standings(line, ({ wait, next }, finish, before, first) =>
      void places.set(wait.id, {
        place: before + 1,
        ...(next ? { next } : { estimate: estimateOf(finish, before > 0 || !this.isForOneThing(keysOf(wait)) || rivals.has(wait.id)) }),
        ...(first ? { behind: first.id } : {}),
      }));
    for (const w of open) if (!places.has(w.id)) places.set(w.id, { noPlace: freshUntil(w) > t ? "refused" : "quiet" });
    let defined: ReturnType<CoordinationEngine["definitions"]> | undefined;
    const canBeShared = (key: string): boolean => {
      const r = this.resolveClaimKey(key, (defined ??= this.definitions()));
      return r.ok && (r.resource.modes ?? ["shared"]).includes("shared");
    };
    const kept = (resources ? keys : []).flatMap((key, i): KeptKey[] => {
      const keeper = keeperOf(claimed[i]);
      if (!keeper) return [];
      const { first: w, shared } = keeper;
      const always = places.get(w.id)!.next || this.isForOneThing(keysOf(w));
      const until = always ? freshUntil(w) : Math.min(freshUntil(w), w.since + WAIT_LIMITS.keepsAllUntilMs);
      return [{ key, waitId: w.id, agentId: w.agentId, mode: w.mode, ...(shared && canBeShared(key) ? { shareable: true } : {}), until }];
    });
    return { places, kept };
  }

  /** R1 c to e: whether a wait counts, given what its agent holds. One that could not be granted now holds nobody back. `many`: how many it will be asked about. */
  private waitCounter(heldBy: Map<string, OrderSpan[]>, many: number): (wait: WaitRecord, held: OrderSpan[]) => boolean {
    const escalation = this.liveEscalation();
    const [agents, defined] = many > 50 ? [new Set(this.store.listAgents().filter((a) => a.revokedAt === undefined).map((a) => a.id)), this.definitions()] : [];
    const active = (id: string) => (agents ? agents.has(id) : this.isActiveAgent(id));
    const known = new Map<string, { span: OrderSpan; modes?: LeaseMode[] } | undefined>();
    const claimable = (key: string) => {
      if (!known.has(key)) {
        const r = this.resolveClaimKey(key, defined);
        known.set(key, r.ok ? { span: this.span(r.resource.key, r.resource.rank), modes: r.resource.modes } : undefined);
      }
      return known.get(key);
    };
    return (wait, held) => {
      if (escalation && this.refusesNewWork(escalation, wait.agentId, heldBy.has(wait.agentId))) return false;
      if (!active(wait.agentId)) return false;
      const spans: OrderSpan[] = [];
      for (const key of keysOf(wait)) {
        const resource = claimable(key);
        if (!resource || (resource.modes && !resource.modes.includes(wait.mode))) return false;
        spans.push(resource.span);
      }
      const first = spans.reduce((a, b) => earlier(a, b)!);
      return held.every((h) => wholeBefore(h, first)) && (spans.length === 1 || canHoldTogether(spans));
    };
  }

  /**
   * Refreshes every lease the agent holds, and their finish time if it gives one. An estimate that cannot be used never
   * costs the agent its leases: it is left out, and the reply says so. Heartbeats are state writes, never messages.
   */
  heartbeat(agentId: string, ask: EtaAsk = {}): RefreshedLease[] {
    agentId = checkId("agentId", agentId);
    let etaMs: number | undefined;
    let etaIgnored: RefreshedLease["etaIgnored"];
    try {
      etaMs = checkEta(ask);
    } catch (err) {
      if (!(err instanceof InputError)) throw err;
      etaIgnored = { field: err.field, message: err.message };
    }
    return this.store.transaction(() => {
      const t = this.now();
      const leases = this.liveLeases(this.store.leasesForAgent(agentId));
      for (const l of leases) {
        l.heartbeatAt = t;
        l.etaAt = finishTime(etaMs, t, l);
        this.store.putLease(l);
      }
      if (leases.length) this.log({ event: "heartbeat", agentId, detail: `${leases.length} lease(s)` });
      return etaIgnored ? leases.map((l) => ({ ...l, etaIgnored })) : leases;
    });
  }

  release(agentId: string, leaseId: string): boolean {
    agentId = checkId("agentId", agentId);
    leaseId = checkId("leaseId", leaseId);
    return this.store.transaction(() => {
      const lease = this.store.getLease(leaseId);
      if (!lease || lease.agentId !== agentId) return false;
      this.store.deleteLease(leaseId);
      this.log({ event: "release", agentId, key: lease.key, mode: lease.mode, leaseId, fencingToken: lease.fencingToken });
      this.logEscalationEnd(lease, "released");
      return true;
    });
  }

  // ----- Workspace escalation (docs/issues/017) -----

  /**
   * Asks for the whole workspace, for a destructive operation. The escalation is one lease on the
   * reserved key `ESCALATION_KEY`, first in the acquisition order, so:
   *  - The agent must hold no live lease (`rank_violation` otherwise): it is acquired first, like
   *    the lowest-ranked resource. While it waits it holds nothing anyone else waits on.
   *  - Only one at a time. Another agent's live escalation refuses this one (`escalation_conflict`),
   *    never queued: two pending escalations would only wait on each other's drain.
   *  - If another agent holds a live lease, it is stored `pending` and the result lists those leases.
   *    New claims and takeovers by agents holding nothing are refused meanwhile (`escalated`); agents
   *    holding leases may go on claiming in order, so they can finish and release. Blocking them too
   *    would deadlock: the escalation would wait on them while they wait on it.
   *  - Once no other agent holds a live lease, it becomes `active` with a new fencing token, which
   *    covers every key. Calling escalate again (a new nonce) is how a pending escalation checks; an
   *    active one is returned as is. Heartbeats keep it, release ends it, and its TTL is short.
   * Every step is logged: `escalation_requested`, `escalation_granted`, `escalation_denied`, and
   * `escalation_ended` after the `release` or `expire` that ends it.
   */
  escalate(input: EscalateRequest): EscalationResult {
    const req: EscalateRequest = {
      agentId: checkId("agentId", input.agentId),
      reason: checkReason(input.reason),
      ttlMs: this.checkEscalationTtl(input.ttlMs),
      etaMs: checkEta(input),
      nonce: checkNonce(input.nonce),
    };
    return this.store.transaction(() => {
      const prior = this.store.getNonceResult(req.agentId, req.nonce);
      if (prior) return JSON.parse(prior) as EscalationResult;
      this.sweepLapsed(this.now());
      const result = this.decideEscalation(req);
      if (result.status === "granted") this.endWaits(req.agentId);
      this.store.putNonceResult(req.agentId, req.nonce, JSON.stringify(result), this.now());
      return result;
    });
  }

  private decideEscalation(req: EscalateRequest): EscalationResult {
    if (!this.isActiveAgent(req.agentId)) return { status: "unknown_agent", agentId: req.agentId };
    const row = { agentId: req.agentId, key: ESCALATION_KEY };

    // First in the order: nothing may be held before it. The agent's own escalation is not counted.
    const held = this.liveLeases(this.store.leasesForAgent(req.agentId)).filter((l) => !isEscalation(l));
    const highest = this.highestOf(held);
    if (highest) {
      this.log({ event: "escalation_denied", ...row, detail: `rank_violation: holds ${highest.key}@${highest.rank}` });
      return { status: "rank_violation", requested: { key: ESCALATION_KEY, rank: ESCALATION_RANK }, highestHeld: { key: highest.key, rank: highest.rank } };
    }

    const current = this.liveEscalation();
    if (current && current.agentId !== req.agentId) {
      this.log({ event: "escalation_denied", ...row, leaseId: current.id, detail: `escalation_conflict: ${current.escalation?.state ?? "active"} by ${current.agentId}` });
      return { status: "escalation_conflict", escalation: current };
    }
    if (current?.escalation?.state === "active") return { status: "granted", lease: current };

    const waitingOn = this.escalationWaitsOn(req.agentId);
    let lease = current;
    if (!lease) {
      const t = this.now();
      lease = {
        id: this.newId(),
        key: ESCALATION_KEY,
        agentId: req.agentId,
        mode: "exclusive",
        rank: ESCALATION_RANK,
        fencingToken: 0, // none until it is active: a pending escalation authorizes no write
        grantedAt: t,
        heartbeatAt: t,
        ttlMs: req.ttlMs ?? this.config.escalationTtlMs,
        etaAt: finishTime(req.etaMs, t),
        purpose: req.reason,
        escalation: { state: "pending", requestedAt: t },
      };
      this.store.putLease(lease);
      this.log({ event: "escalation_requested", ...row, leaseId: lease.id, detail: req.reason });
    } else if (req.etaMs !== undefined) {
      lease = { ...lease, etaAt: finishTime(req.etaMs, this.now()) };
      this.store.putLease(lease);
    }
    if (waitingOn.length > 0) {
      const now = this.now();
      return { status: "pending", lease, waitingOn: waitingOn.map((l) => holderOf(l, now)) };
    }

    // Drained: nobody else holds a live lease, and nobody else can get one now. Grant it.
    const t = this.now();
    const active: Lease = {
      ...lease,
      fencingToken: this.store.nextFencingToken(),
      grantedAt: t,
      heartbeatAt: t,
      escalation: { state: "active", requestedAt: lease.escalation?.requestedAt ?? t },
    };
    this.store.putLease(active);
    this.log({ event: "escalation_granted", ...row, leaseId: active.id, fencingToken: active.fencingToken, detail: active.purpose });
    return { status: "granted", lease: active };
  }

  /** The live escalation, if any. There is at most one: escalate refuses a second. */
  liveEscalation(): Lease | undefined {
    return this.liveLeases(this.store.leasesForKey(ESCALATION_KEY))[0];
  }

  /** Other agents' live leases, which a pending escalation waits for, in acquisition order. */
  private escalationWaitsOn(agentId: string): Lease[] {
    return this.liveLeases(this.store.allLeases())
      .filter((l) => l.agentId !== agentId && !isEscalation(l))
      .sort((a, b) => this.compare(a, b) || a.fencingToken - b.fencingToken);
  }

  /**
   * The escalation that refuses new work by `agentId`, if any: an active one held by someone else,
   * or a pending one when the agent holds no live lease (its own pending one included: it waits
   * holding nothing). An agent holding a lease may go on during a pending escalation, so it can finish.
   */
  private escalationBlocking(agentId: string): Lease | undefined {
    const escalation = this.liveEscalation();
    if (!escalation) return undefined;
    const holds = this.liveLeases(this.store.leasesForAgent(agentId)).some((l) => !isEscalation(l));
    return this.refusesNewWork(escalation, agentId, holds) ? escalation : undefined;
  }

  /** `holds`: whether the agent has a live lease, the escalation aside. */
  private refusesNewWork(escalation: Lease, agentId: string, holds: boolean): boolean {
    return escalation.escalation?.state === "pending" ? !holds : escalation.agentId !== agentId;
  }

  private logEscalationEnd(lease: Lease, how: "released" | "expired" | "revoked" | "workspace restored", actor?: Actor): void {
    if (!isEscalation(lease)) return;
    this.log({
      ...(actor ? { actor } : {}),
      event: "escalation_ended",
      agentId: lease.agentId,
      key: lease.key,
      leaseId: lease.id,
      fencingToken: lease.fencingToken,
      detail: `${how} (${lease.escalation?.state ?? "active"})`,
    });
  }

  private checkEscalationTtl(ttlMs: unknown): number | undefined {
    const ttl = checkTtl(ttlMs);
    if (ttl !== undefined && ttl > this.config.escalationMaxTtlMs) {
      throw new InputError("ttlMs", `An escalation's ttlMs is at most ${this.config.escalationMaxTtlMs} ms. Heartbeat to keep it longer.`);
    }
    return ttl;
  }

  /**
   * Takes over a lease from a holder that appears dead. Both conditions are required:
   * the heartbeat is stale beyond staleFactor x interval, AND an independent probe
   * confirms the resource is free. Either alone is not evidence. A takeover is an
   * acquisition, so it must also follow the ranked order (`rank_violation` otherwise).
   *
   * Where probes are configured for the key, only the service's probes count: `probes` holds
   * the outcomes the adapter got by calling them (see planTakeover), and the client's
   * `probeConfirmedFree` is ignored. Where none is configured, `probeConfirmedFree` decides and
   * the result says it was client-asserted. Never pass `probes` built from request data.
   */
  takeover(input: TakeoverRequest, probes: ProbeOutcome[] = []): TakeoverResult {
    const req = this.checkTakeoverRequest(input);
    return this.store.transaction(() => {
      const prior = this.store.getNonceResult(req.agentId, req.nonce);
      if (prior) return JSON.parse(prior) as TakeoverResult;

      const result = this.decideTakeover(req, probes);
      if (result.status === "granted") this.endWaits(req.agentId);
      this.store.putNonceResult(req.agentId, req.nonce, JSON.stringify(result), this.now());
      return result;
    });
  }

  /**
   * Read-only: which probes the service must call before deciding this takeover. Undefined when
   * the takeover will be decided without calling one: the nonce was used before, the taker or the
   * lease is unknown, the ranking check refuses it, the heartbeat is fresh, or no probe covers the
   * key. Call takeover() with the outcomes afterwards: it checks everything again, so a heartbeat,
   * release or probe change that lands while the probes run is never missed.
   */
  planTakeover(input: TakeoverRequest): TakeoverProbePlan | undefined {
    const req = this.checkTakeoverRequest(input);
    if (this.store.getNonceResult(req.agentId, req.nonce)) return undefined;
    const pre = this.takeoverPreconditions(req);
    if (!pre.ok) return undefined;
    const probes = this.probesFor(pre.lease.key);
    if (probes.length === 0) return undefined;
    return { lease: pre.lease, probes, secret: this.store.getProbeSecret() };
  }

  private checkTakeoverRequest(input: TakeoverRequest): Required<TakeoverRequest> {
    return {
      agentId: checkId("agentId", input.agentId),
      leaseId: checkId("leaseId", input.leaseId),
      nonce: checkNonce(input.nonce),
      probeConfirmedFree: input.probeConfirmedFree === true,
    };
  }

  /** Everything a takeover needs besides the probe, in order. A refusal carries its ledger row. */
  private takeoverPreconditions(req: Required<TakeoverRequest>): { ok: true; lease: Lease } | { ok: false; result: TakeoverResult; event?: Omit<LedgerEvent, "ts"> } {
    if (!this.isActiveAgent(req.agentId)) return { ok: false, result: { status: "denied", reason: "unknown_agent" } };
    const stored = this.store.getLease(req.leaseId);
    if (!stored) return { ok: false, result: { status: "denied", reason: "no_such_lease" } };
    // The taker gets the rank that the resource has now. A lease from before a rank could no longer change while it is held
    // (issue 168) may have another, and that must not live on: two agents could each wait for what the other holds.
    const lease = { ...stored, rank: this.resolveResource(stored.key)?.rank ?? stored.rank };
    // The escalation has a short TTL and covers the whole workspace: it lapses, it is never taken over.
    if (isEscalation(lease)) {
      return {
        ok: false,
        result: { status: "denied", reason: "escalation_lease" },
        event: { event: "takeover_denied", agentId: req.agentId, key: lease.key, leaseId: lease.id, detail: "escalation_lease" },
      };
    }

    // Ranked acquisition covers takeover too: the taken-over lease must lie entirely after
    // every other live lease the taker holds, the same span check as a claim. Only the lease
    // being taken over is left out, so a taker already holding the key is refused as well, also if that lease has an old rank.
    // Checked before the heartbeat, so an out-of-order taker is never told to wait and retry.
    const requested = this.span(lease.key, lease.rank);
    const held = this.liveLeases(this.store.leasesForAgent(req.agentId)).filter((l) => l.id !== lease.id);
    const offending = held.filter((l) => this.sameKey(l.key, lease.key) || !wholeBefore(this.span(l.key, l.rank), requested));
    const highest = this.highestOf(offending);
    if (highest) {
      return {
        ok: false,
        result: {
          status: "denied",
          reason: "rank_violation",
          requested: { key: requested.key, rank: requested.rank },
          highestHeld: { key: highest.key, rank: highest.rank },
        },
        event: { event: "takeover_denied", agentId: req.agentId, key: lease.key, leaseId: lease.id, detail: `rank_violation: holds ${highest.key}@${highest.rank}` },
      };
    }

    // A takeover starts work like a claim, so a workspace escalation refuses it by the same rule (issue 017).
    // Checked before the heartbeat, so a refused taker is never told to wait and retry, and no probe is called.
    const escalation = this.escalationBlocking(req.agentId);
    if (escalation) {
      return {
        ok: false,
        result: { status: "denied", reason: "escalated", escalation },
        event: { event: "takeover_denied", agentId: req.agentId, key: lease.key, leaseId: lease.id, detail: escalatedDetail(escalation) },
      };
    }

    const staleAfter = this.config.heartbeatIntervalMs * this.config.staleFactor;
    if (this.now() - lease.heartbeatAt <= staleAfter) {
      return {
        ok: false,
        result: { status: "denied", reason: "heartbeat_fresh" },
        event: { event: "takeover_denied", agentId: req.agentId, key: lease.key, leaseId: lease.id, detail: "heartbeat_fresh" },
      };
    }
    return { ok: true, lease };
  }

  private decideTakeover(req: Required<TakeoverRequest>, outcomes: ProbeOutcome[]): TakeoverResult {
    const pre = this.takeoverPreconditions(req);
    if (!pre.ok) {
      if (pre.event) this.log(pre.event);
      return pre.result;
    }
    const { lease } = pre;
    const row = { agentId: req.agentId, key: lease.key, leaseId: lease.id };

    // The second signal (invariant 4). The service's own probes, where configured, decide alone.
    const configured = this.probesFor(lease.key);
    let probe: ProbeEvidence;
    if (configured.length > 0) {
      const evidence = combineProbeOutcomes(configured, outcomes);
      if (evidence.verdict !== "free") {
        this.log({ event: "takeover_denied", ...row, detail: describeServerProbe(evidence), probe: evidence });
        return { status: "denied", reason: evidence.verdict === "busy" ? "probe_busy" : "probe_failed", probe: evidence };
      }
      probe = evidence;
    } else {
      const evidence = { source: "client", confirmed: req.probeConfirmedFree } as const;
      if (!evidence.confirmed) {
        this.log({ event: "takeover_denied", ...row, detail: "probe_not_confirmed", probe: evidence });
        return { status: "denied", reason: "probe_not_confirmed", probe: evidence };
      }
      probe = evidence;
    }

    const t = this.now();
    const next: Lease = {
      ...lease,
      id: this.newId(),
      agentId: req.agentId,
      fencingToken: this.store.nextFencingToken(),
      grantedAt: t,
      heartbeatAt: t,
      etaAt: undefined,
    };
    this.store.deleteLease(lease.id);
    this.store.putLease(next);
    // The row names the new lease; `previous` names the one it ended, which gets no row of its own.
    const previous = { leaseId: lease.id, fencingToken: lease.fencingToken };
    this.log({ event: "takeover", agentId: req.agentId, key: lease.key, mode: next.mode, leaseId: next.id, fencingToken: next.fencingToken, previous, detail: `from ${lease.agentId}`, probe });
    return { status: "granted", lease: next, previousHolder: lease.agentId, probe };
  }

  /**
   * Reclaims every lease that is no longer live, logging one `expire` row each, in one
   * transaction. Idempotent: a lease is deleted with its row, so a retry finds nothing to do,
   * and a throw rolls back every deletion and row together. Returns the next expiry time, if any.
   * Once that has committed, the waits get their own sweep, which cannot undo or fail it.
   */
  expireStale(): { expired: Lease[]; nextExpiryAt?: number } {
    const result = this.store.transaction(() => {
      const expired = this.sweepLapsed(this.now());
      return { expired, nextExpiryAt: this.nextExpiryAt() };
    });
    this.sweepWaits();
    return result;
  }

  /** The earliest time a live lease lapses, or undefined if none can. Read-only; for display. */
  nextExpiryAt(): number | undefined {
    let next: number | undefined;
    for (const l of this.liveLeases(this.store.allLeases())) {
      const due = leaseDueAt(l);
      if (Number.isFinite(due) && (next === undefined || due < next)) next = due;
    }
    return next;
  }

  /**
   * Decides the alarm, from the leases as they are now, the next agent due to go dark
   * (reachability, docs/issues/019), and the next thing due about a wait (docs/design.md "Waiting
   * agents"). Call it synchronously after the caller's last await, so it sees every commit,
   * including ones made while an alarm ran.
   *
   * `current` is the alarm already set: a time, null if none is set, or undefined if
   * unknown or about to be cleared (inside the alarm handler), which forces a write.
   * An alarm already set at or before the earliest due time is kept: waking early costs one
   * sweep that finds nothing, then a re-plan, so heartbeats and later claims never rewrite it.
   * After a failed sweep the alarm is set for EXPIRY_RETRY_MS from now, unless one is set
   * sooner: a backstop in case the platform stops retrying.
   */
  planAlarm(current: number | null | undefined, opts: { afterFailure?: boolean } = {}): AlarmPlan {
    const t = this.now();
    const wake = opts.afterFailure
      ? t + EXPIRY_RETRY_MS
      : earliest(earliest(this.nextSweepAt(t), this.nextDarkWake(t)), this.nextWaitWake(t, current === undefined));
    if (wake === undefined) return current === null ? { action: "keep" } : { action: "delete" };
    const at = Math.min(wake, t + MAX_ALARM_DELAY_MS);
    if (typeof current === "number" && current <= at) return { action: "keep" }; // never postpone a wake-up
    return { action: "set", at };
  }

  /** When the alarm must next record an agent as dark (markDarkAgents): `t` if one is overdue. */
  private nextDarkWake(t: number): number | undefined {
    const at = this.nextDarkAt();
    return at === undefined ? undefined : Math.max(at, t);
  }

  /**
   * When the alarm must next lapse a wait or send a message about one. What is overdue is due at once, except in the
   * alarm handler: it has just had its turn, so whatever it left (a message nobody took) must not wake it straight away.
   */
  private nextWaitWake(t: number, inHandler: boolean): number | undefined {
    const at = this.nextWaitAt();
    if (at === undefined) return undefined;
    return Math.max(at, this.waitRetryAt, at <= t && inHandler ? t + EXPIRY_RETRY_MS : t);
  }

  /**
   * When the next sweep is due: the earliest due time of any stored lease, or `t` if one has
   * already lapsed without being swept (time moves on between a sweep and the plan). Leases
   * that can never lapse are ignored.
   */
  private nextSweepAt(t: number): number | undefined {
    let next: number | undefined;
    for (const l of this.store.allLeases()) {
      const due = leaseDueAt(l);
      if (due === Infinity) continue;
      const wake = due > t ? due : t;
      if (next === undefined || wake < next) next = wake;
    }
    return next;
  }

  /** Deletes the leases that are not live at `t`, each with its `expire` row. Call inside a transaction. */
  private sweepLapsed(t: number): Lease[] {
    const lapsed = this.store.allLeases().filter((l) => !(leaseDueAt(l) > t));
    for (const l of lapsed) {
      this.store.deleteLease(l.id);
      this.log({ event: "expire", agentId: l.agentId, key: l.key, mode: l.mode, leaseId: l.id, fencingToken: l.fencingToken });
      this.logEscalationEnd(l, "expired");
    }
    return lapsed;
  }

  // ----- Waiting agents (docs/issues/143, docs/design.md "Waiting agents"). The rules are in waiting.ts. -----

  /**
   * The only way waiting code runs as part of anything else. It gets a transaction inside the caller's, so a fault undoes
   * what it did and nothing more, and the caller carries on with `fallback`: no wait can fail a claim, a release, an
   * expiry, a revocation or a restore.
   */
  private waiting<T>(fallback: T, fn: (waits: Waits) => T): T {
    return this.faultless(fallback, () => this.store.transaction(() => fn(this.waits)));
  }

  private faultless<T>(fallback: T, fn: () => T): T {
    try {
      return fn();
    } catch (err) {
      this.waitRetryAt = this.now() + WAIT_RETRY_MS;
      this.config.onWaitFault?.(err);
      return fallback;
    }
  }

  /** The overlap and mode rules of evaluateClaim, with the leases read once, and each key that is waited for looked up once. */
  private blockerFinder(): ReturnType<WaitHost["blockerFinder"]> {
    const live = this.liveLeases(this.store.allLeases()).filter((l) => !isEscalation(l));
    const inOrder = (leases: Lease[]) => (leases.length > 1 ? leases.sort((a, b) => this.compare(a, b) || a.fencingToken - b.fencingToken) : leases);
    const area = (key: string) => (isPathKey(key) ? this.pathPattern(key) : key);
    const find = overlapFinder(live.map((l) => area(l.key)), this.patternsOverlap);
    const found = new Map<string, Lease[]>();
    const over = (key: string) => {
      let leases = found.get(key);
      if (!leases) found.set(key, (leases = inOrder(find(area(key)).map((i) => live[i]))));
      return leases;
    };
    return ({ agentId, keys, mode }) => {
      const leases = (keys.length === 1 ? over(keys[0]) : [...new Set(keys.flatMap(over))]).filter((l) => l.agentId !== agentId && modesConflict(l.mode, mode));
      return keys.length === 1 ? leases : inOrder(leases);
    };
  }

  private makeWaits(): Waits {
    return new Waits(this.store, {
      now: () => this.now(),
      newId: () => this.newId(),
      log: (event) => this.log(event),
      policy: () => this.waitingPolicy(),
      allowLocal: this.config.allowLocalProbes,
      spelling: (key) => (isPathKey(key) ? canonicalPath(key, this.pathOptions()) : key),
      heldBy: (agentId) => this.liveLeases(this.store.leasesForAgent(agentId)),
      covers: (lease, key, mode) => {
        if (isEscalation(lease)) return lease.escalation?.state === "active"; // it covers every key
        if (lease.mode === "shared" && mode === "exclusive") return false;
        if (this.sameKey(lease.key, key)) return true;
        return isPathKey(lease.key) && isPathKey(key) && patternCovers(this.pathPattern(lease.key), this.pathPattern(key));
      },
      blockerFinder: () => this.blockerFinder(),
      behind: (waits) => (this.waitQueue === "on" ? this.readLine(waits).behind : new Map()),
      places: (waits, blockers) => this.forShow(new Map(), () => this.showLine(waits, blockers).places),
      clashing: (wait, others) => this.forShow(new Set<string>(), () => new Set(others.filter(this.clashesWith(keysOf(wait), wait.mode)).map((w) => w.id))),
      liveLeaseIds: () => new Set(this.liveLeases(this.store.allLeases()).map((l) => l.id)),
      leaseEndsAt: (lease) => leaseDueAt(lease),
      contact: (agentId) => {
        const c = this.store.getContact(agentId);
        return { state: reachabilityState(c, this.reachabilityPolicy(), this.now()), ...(c ? { lastContactAt: c.lastContactAt } : {}) };
      },
      agentName: (agentId) => this.store.getAgent(agentId)?.name,
    });
  }

  /** The `waiting` setting in force: when a person is told, unless the claim says otherwise. */
  waitingPolicy(): WaitingPolicy {
    return readWaiting(this.store.getSetting(WAITING_SETTING));
  }

  /** Lapses waits and tends notices (Waits.sweep). Part of expireStale, so it runs after every commit and in every alarm. Never throws. */
  private sweepWaits(): void {
    this.faultless(undefined, () => {
      const board = this.waits.look();
      if (board) this.store.transaction(() => this.waits.sweep(board));
      this.waitRetryAt = 0;
    });
  }

  /**
   * When anything about a wait is next due: one lapses, or a message must be sent. Undefined: nothing is, so the workspace
   * may sleep. planAlarm uses it. After a fault, a while from now. Read-only.
   */
  nextWaitAt(): number | undefined {
    return this.faultless(this.now() + WAIT_RETRY_MS, () => this.waits.nextAt());
  }

  /**
   * An agent says it no longer waits. Repeatable: false means that it has no such wait now, whether it never had it, it
   * is another agent's, or it is over already.
   */
  withdrawWait(agentId: string, waitId: string): { withdrawn: boolean } {
    agentId = checkId("agentId", agentId);
    waitId = checkId("waitId", waitId);
    return this.store.transaction(() => ({ withdrawn: this.waits.withdraw(agentId, waitId) }));
  }

  /**
   * The next message to send now, with its address, or undefined. For the sender only (the alarm, never a request): it
   * opens the notice and counts the attempt before anything is sent. Say how it went with settleNotice, then ask again.
   * Never throws.
   */
  takeNotice(): NoticeMessage | undefined {
    return this.waiting<NoticeMessage | undefined>(undefined, (w) => w.take());
  }

  /**
   * How an attempt went:
   *  - delivered, or gave_up: that message is settled.
   *  - retry: takeNotice hands it out again when it is due.
   *  - dropped: nobody was waiting for this outcome, for example because the address was changed meanwhile.
   * Never throws. After a fault it is `retry`: an attempt with no outcome is handed out again.
   */
  settleNotice(noticeId: string, kind: NoticeKind, outcome: NoticeOutcome): "delivered" | "retry" | "gave_up" | "dropped" {
    return this.waiting<"delivered" | "retry" | "gave_up" | "dropped">("retry", (w) => w.settle(noticeId, kind, outcome));
  }

  /** Where notices go, without its URL, or undefined if they go nowhere. An admin operation, as are the next two. */
  noticeAddress(): NoticeAddressInfo | undefined {
    return this.waits.address();
  }

  setNoticeAddress(input: { kind?: unknown; url?: unknown; dashboardUrl?: unknown }, by?: Principal): NoticeAddressInfo {
    return this.store.transaction(() => this.waits.setAddress(input, this.actorFor(by)));
  }

  /** False: there was none. */
  removeNoticeAddress(by?: Principal): boolean {
    return this.store.transaction(() => this.waits.removeAddress(this.actorFor(by)));
  }

  /** True only if a live lease with this token covers all of `key` (see fence). Use it to reject stale writers. */
  validateFence(key: string, fencingToken: number): boolean {
    return this.fence(key, fencingToken).valid;
  }

  /**
   * May a write to `key` go ahead under `fencingToken`? (invariant 5). Valid when a live lease
   * with that token covers all of `key`. For an ordinary key that is a lease on exactly that
   * key. For a `path:` key it is a lease on any path key that covers it, by the overlap rules
   * claims use: `path:src/` and `path:src/*.ts` both cover `path:src/a.ts`, and a write to a
   * directory or glob needs a lease covering all of it (patternCovers). Every live lease that
   * overlaps `key` counts for staleness, so a newer token on any of them makes an older one
   * `superseded`. Says whose lease matched. Read-only. Throws InputError on an invalid key or token.
   */
  fence(key: string, fencingToken: number): FenceValidation {
    key = checkKey(key);
    if (!Number.isSafeInteger(fencingToken)) throw new InputError("fencingToken", "fencingToken must be an integer.");
    let path: PathPattern | undefined;
    if (isPathKey(key)) {
      const parsed = this.parsePath(key);
      if (!parsed.ok) throw new InputError("key", `Invalid path key: ${parsed.reason}.`);
      path = parsed.pattern;
    }
    const live = this.liveOver(key, path);
    const match = live.find((l) => l.fencingToken === fencingToken);
    const newest = live.reduce<number | undefined>((max, l) => (max === undefined || l.fencingToken > max ? l.fencingToken : max), undefined);
    const base = { key, fencingToken };
    const current = newest !== undefined && newest !== fencingToken ? { currentToken: newest } : {};
    if (match) {
      const lease = { id: match.id, key: match.key, agentId: match.agentId, mode: match.mode, fencingToken: match.fencingToken };
      if (!path || isEscalation(match) || patternCovers(this.pathPattern(match.key), path)) return { ...base, valid: true, lease };
      return { ...base, valid: false, problem: "not_covering", lease, ...current };
    }
    if (newest !== undefined && newest > fencingToken) return { ...base, valid: false, problem: "superseded", ...current };
    return { ...base, valid: false, problem: "not_held", ...current };
  }

  /** Every live lease that can say something about a write to `key`. */
  private liveOver(key: string, path: PathPattern | undefined): Lease[] {
    // An active escalation (issue 017) covers every key. A pending one has no token and covers nothing.
    const live = this.liveLeases(this.overlappingLeases(key, path)).filter((l) => !isEscalation(l));
    const escalation = this.liveEscalation();
    if (escalation?.escalation?.state === "active") live.push(escalation);
    return live;
  }

  /**
   * Live leases that overlap `key`, in acquisition order. For a `path:` key that is every
   * path lease covering at least one path in common with it (`path:src/a.ts` finds a lease
   * on `path:src/`); any other key matches exactly. Throws on an invalid path key.
   */
  holders(key: string): Lease[] {
    key = checkKey(key);
    let path: PathPattern | undefined;
    if (isPathKey(key)) {
      const parsed = this.parsePath(key);
      if (!parsed.ok) throw new InputError("key", `Invalid path key: ${parsed.reason}.`);
      path = parsed.pattern;
    }
    return this.liveLeases(this.overlappingLeases(key, path)).sort((a, b) => this.compare(a, b) || a.fencingToken - b.fencingToken);
  }

  /**
   * Checks a change to files (a pull request) against live path leases. Applying a change is
   * a write, so it conflicts with another agent's lease in either mode on any path it touches.
   * The change's own agent, when recognised, is never blocked by its own leases, but every changed
   * file it has leased needs a declared fence that passes (docs/issues/129, checkFence). While the token history that
   * shows this is not complete, no change of a recognised agent passes. Read-only.
   */
  checkChange(req: ChangeCheckRequest): ChangeCheckResult {
    const paths = validateChangePaths(req.paths);
    const fences = validateFences(req.fences);
    const agentId = req.agentId === undefined ? undefined : checkId("agentId", req.agentId);
    const identity = req.identity === undefined ? undefined : { provider: checkId("identity.provider", req.identity?.provider), login: checkId("identity.login", req.identity?.login) };
    const headSha = req.headSha === undefined ? undefined : checkSha(req.headSha);
    const actor = this.resolveActor(agentId, identity);
    const own = actor.status === "recognised" ? actor.agentId : undefined;

    const opts = this.pathOptions();
    const segments = paths.map((p) => (parseFilePath(p, opts) as { ok: true; segments: string[] }).segments);
    const live = this.liveLeases(this.store.allLeases()).filter((l) => isPathKey(l.key));
    const blocking: ChangeHolder[] = [];
    const coveredByOwn = new Set<number>();
    const coveredByAny = new Set<number>();
    for (const lease of live.sort((a, b) => this.compare(a, b) || a.fencingToken - b.fencingToken)) {
      const pattern = this.pathPattern(lease.key);
      const hit: number[] = [];
      segments.forEach((s, i) => {
        if (coversPath(pattern, s)) hit.push(i);
      });
      if (hit.length === 0) continue;
      for (const i of hit) coveredByAny.add(i);
      if (lease.agentId === own) {
        for (const i of hit) coveredByOwn.add(i);
        continue;
      }
      const { id, key, agentId, mode, fencingToken, grantedAt, heartbeatAt, etaAt, purpose } = lease;
      blocking.push({
        lease: { id, key, agentId, mode, fencingToken, grantedAt, heartbeatAt, etaAt, purpose },
        agentName: this.store.getAgent(agentId)?.name,
        paths: hit.map((i) => paths[i]),
      });
    }

    // Then neither its fences nor the files it has leased can be judged, so nothing is said about them.
    const buildingHistory = own !== undefined && !historyComplete(this.store);
    const byPrefix = own === undefined || buildingHistory ? new Map<string, number[]>() : filesByPrefix(paths);
    if (!byPrefix) throw new InputError("paths", "The changed paths are too deep to check.");
    const change: ChangeFiles = { paths, segments, byPrefix, spans: this.store.grantSpansAt([...byPrefix.keys()]) };
    const fenceChecks = buildingHistory ? [] : fences.map((f) => this.checkFence(f, own, change));
    const needsToken = own === undefined || buildingHistory ? [] : this.unprovenFiles(own, change, coveredByOwn, fenceChecks);
    const gate = headSha === undefined ? undefined : this.checkGate(headSha, own);
    const gateOk = this.mergeGate !== "required" || gate?.status === "passed";
    const escalation = this.changeEscalation(own);
    return {
      ok: !buildingHistory && blocking.length === 0 && fenceChecks.every((f) => f.valid) && needsToken.length === 0 && gateOk && !escalation?.blocks,
      checkedAt: this.now(),
      actor,
      blocking,
      ownPaths: coveredByOwn.size,
      unleasedPaths: paths.length - coveredByAny.size,
      fences: fenceChecks,
      ...(needsToken.length > 0 ? { needsToken } : {}),
      ...(buildingHistory ? { buildingHistory } : {}),
      ...(gate ? { gate } : {}),
      ...(escalation ? { escalation } : {}),
    };
  }

  /**
   * The live escalation as a change sees it (issue 017). Applying a change is a write, so an active
   * escalation held by another agent blocks it. A pending one blocks nothing: it waits for holders
   * to finish, and finishing may mean merging.
   */
  private changeEscalation(own: string | undefined): ChangeEscalation | undefined {
    const l = this.liveEscalation();
    if (!l) return undefined;
    const state = l.escalation?.state ?? "active";
    const mine = own !== undefined && l.agentId === own;
    const { id, agentId, fencingToken, grantedAt, heartbeatAt, etaAt, purpose } = l;
    return {
      lease: { id, agentId, fencingToken, grantedAt, heartbeatAt, etaAt, purpose, state, requestedAt: l.escalation?.requestedAt ?? grantedAt },
      agentName: this.store.getAgent(agentId)?.name,
      own: mine,
      blocks: state === "active" && !mine,
    };
  }

  /**
   * The gate for one commit (issue 018). Only results recorded by the change's own recognised
   * agent, or by an active agent an admin marked as CI (`meta.gate`), count. Any other agent's
   * result for the SHA is ignored: an agent cannot vouch for someone else's change.
   */
  private checkGate(sha: string, own: string | undefined): GateCheck {
    const required = this.mergeGate === "required";
    const results: GateCheck["results"] = [];
    for (const g of this.store.gatesForSha(sha)) {
      const agent = this.store.getAgent(g.agentId);
      if (!agent || agent.revokedAt !== undefined) continue;
      const ci = agent.meta?.gate === CI_GATE_META;
      if (g.agentId !== own && !ci) continue;
      results.push({ agentId: g.agentId, agentName: agent.name, status: g.status, recordedAt: g.recordedAt, ...(g.detail !== undefined ? { detail: g.detail } : {}), ci });
    }
    if (results.length === 0) {
      const latest = own === undefined ? undefined : this.store.latestGateBy(own);
      return latest && latest.sha !== sha ? { sha, required, status: "stale", results, latestSha: latest.sha } : { sha, required, status: "missing", results };
    }
    const status: GateStatus = results.some((r) => r.status === "failed") ? "failed" : results.some((r) => r.status === "pending") ? "pending" : "passed";
    return { sha, required, status, results };
  }

  /**
   * Records what a gate run (tests and lint) reported for one commit (issue 018), as the agent
   * the token belongs to. Replaces that agent's earlier result for the same commit. The state
   * change and its `gate_result` ledger row commit together. Times are the service's.
   */
  recordGate(agentId: string, input: { sha?: unknown; status?: unknown; detail?: unknown }, by?: Principal): GateRecord {
    agentId = checkId("agentId", agentId);
    const sha = checkSha(input.sha);
    if (typeof input.status !== "string" || !(GATE_STATUSES as readonly string[]).includes(input.status)) {
      throw new InputError("status", `status must be one of: ${GATE_STATUSES.join(", ")}.`);
    }
    const status = input.status as GateStatus;
    const detail = checkGateDetail(input.detail);
    return this.store.transaction(() => {
      if (!this.isActiveAgent(agentId)) throw new Error(`Unknown or revoked agent '${agentId}'.`);
      const gate: GateRecord = { sha, agentId, status, recordedAt: this.now(), ...(detail !== undefined ? { detail } : {}) };
      this.store.putGate(gate);
      this.store.pruneGates(MAX_GATES);
      // The SHA leads the detail, so readers (the merge check watcher) can find it without parsing the note.
      this.log({ event: "gate_result", agentId, detail: `${sha} ${status}${detail !== undefined ? ` ${detail}` : ""}`, actor: this.actorFor(by) });
      return gate;
    });
  }

  // ----- Refused writes (docs/issues/130) -----
  //
  // What a resource reports when it refuses a write. A report is evidence for people: it writes no ledger row and no
  // state, and nothing here is read by a claim, a fence, a merge check or a metric.

  /**
   * Records a report from `agentId`, the resource its token belongs to. ALM sets the time, the event id, the finding and
   * the confidence. A repeated nonce gets the first answer for as long as that report is kept, and records nothing.
   * `report` is what readers of the workspace see, when it is new: it names the current lease, which the reporter's
   * answer (`receipt`) never does. Leases are not swept: one past its TTL reads as expired all the same (invariant 3).
   */
  reportRefusedWrite(agentId: string, input: Record<string, unknown>): { receipt: RefusedWriteReceipt; report?: RefusedWrite } {
    agentId = checkId("agentId", agentId);
    const { key, fencingToken, reason, attemptedBy: named, nonce } = checkRefusal(input);
    return this.store.transaction(() => {
      const reporter = this.store.getAgent(agentId);
      if (!reporter || reporter.revokedAt !== undefined) throw new Error(`Unknown or revoked agent '${agentId}'.`);
      const t = this.now();
      this.store.deleteRefusalsUpTo(refusalAgeLine(t));
      const prior = this.store.refusalByNonce(agentId, nonce);
      if (prior) return { receipt: receiptOf(prior) };

      // Only names this workspace knows are stored, so neither field can carry text of the reporter's own, except in a path.
      const target = this.resolveClaimKey(key);
      if (!target.ok) throw new InputError("key", target.result.status === "invalid_key" ? `Invalid key: ${target.result.reason}.` : "key must be a path key or a defined resource.");
      if (named !== undefined && !this.store.getAgent(named)) throw new InputError("attemptedBy", "attemptedBy must be the id of an agent registered in this workspace.");

      const { finding, issued } = this.findToken(key, target.path, fencingToken);
      const trusted = reporter.meta?.resource === TRUSTED_RESOURCE_META;
      const confidence: RefusalConfidence = !trusted ? "unverified" : NOT_VALID.has(finding) ? "verified" : "trusted_unconfirmed";
      // `other` may be about anything, such as a lease that is only shared, so a valid token does not contradict it.
      const contradicted = trusted && finding === "valid" && reason !== "other";
      const attemptedBy = issued ? { agentId: issued.agentId, source: "alm" as const } : named !== undefined ? { agentId: named, source: "reporter" as const } : undefined;
      const current = this.liveOver(key, target.path).reduce<Lease | undefined>((max, l) => (!max || l.fencingToken > max.fencingToken ? l : max), undefined);
      const report = this.store.addRefusal(
        {
          id: this.newId(), reportedAt: t, key, enforcementPoint: agentId, fencingToken, reason, finding, confidence,
          ...(contradicted ? { contradicted } : {}),
          ...(issued ? { leaseId: issued.leaseId } : {}),
          ...(attemptedBy ? { attemptedBy } : {}),
          ...(current ? { currentLeaseId: current.id } : {}),
        },
        nonce,
      );
      this.store.capRefusals(trusted, trusted ? REFUSAL_LIMITS.keepTrusted : REFUSAL_LIMITS.keepOthers);
      return { receipt: receiptOf(report), report };
    });
  }

  /** What the token history (docs/issues/129) and the live leases say about a presented token, for `key`, now. */
  private findToken(key: string, path: PathPattern | undefined, fencingToken: number | null): { finding: TokenFinding; issued?: { agentId: string; leaseId: string } } {
    if (fencingToken === null) return { finding: "none_presented" };
    if (!historyComplete(this.store)) return { finding: "history_incomplete" }; // a real token can have no record then
    const t = this.tokenHistory(fencingToken);
    if (t.status === "no_record") return { finding: "no_record" };
    const issued = { agentId: t.agentId, leaseId: t.leaseId };
    const related = t.key === ESCALATION_KEY || (path ? isPathKey(t.key) && pathsOverlap(this.pathPattern(t.key), path) : t.key === key);
    if (!related) return { finding: "other_key", issued };
    if (t.status !== "live") return { finding: t.status, issued };
    return { finding: this.validateFence(key, fencingToken) ? "valid" : "not_covering", issued };
  }

  /** The reports, newest first. They name the current lease, so only who may read the live leases may read them. */
  refusedWrites(opts: { before?: unknown; limit?: unknown } = {}): RefusedWritePage {
    const before = checkPageNumber("before", opts.before, Number.MAX_SAFE_INTEGER);
    const limit = checkPageNumber("limit", opts.limit, REFUSAL_LIMITS.maxPage) ?? REFUSAL_LIMITS.page;
    const reports = this.store.listRefusals(refusalAgeLine(this.now()), limit, before);
    return { reports, ...(reports.length === limit ? { nextBefore: reports[reports.length - 1].seq } : {}) };
  }

  /** Deletes reports past their age limit. Call it from the alarm. Returns how many. */
  pruneRefusedWrites(): number {
    const due = this.nextRefusalPruneAt();
    if (due === undefined || due > this.now()) return 0;
    return this.store.transaction(() => this.store.deleteRefusalsUpTo(refusalAgeLine(this.now())));
  }

  /** When pruneRefusedWrites next has something to do, or undefined. One indexed read. */
  nextRefusalPruneAt(): number | undefined {
    return refusalPruneAt(this.store.oldestRefusalAt());
  }

  private resolveActor(agentId: string | undefined, identity: ChangeCheckRequest["identity"]): ChangeCheckResult["actor"] {
    if (agentId === undefined || agentId === "") return { status: "none" };
    const agent = this.store.getAgent(String(agentId));
    if (!agent || agent.revokedAt !== undefined) return { status: "unknown_agent", agentId: String(agentId) };
    const named = { agentId: agent.id, agentName: agent.name };
    if (this.requireGithubBinding) {
      // Issue 077: the agent must be bound to a GitHub account, and the change authored by it.
      const github = agent.meta?.github;
      if (github === undefined || github === "") return { status: "unbound", ...named };
      const proven = identity?.provider === "github" && github.toLowerCase() === String(identity.login).toLowerCase();
      return { status: proven ? "recognised" : "identity_mismatch", ...named };
    }
    const bound = identity ? agent.meta?.[identity.provider] : undefined;
    const status: ChangeActorStatus =
      bound !== undefined && bound.toLowerCase() !== String(identity!.login).toLowerCase() ? "identity_mismatch" : "recognised";
    return { status, ...named };
  }

  /**
   * What became of a token (docs/issues/129): one indexed read, whatever its key, escalations included. A lease past
   * its TTL reads as expired before a sweep removes it. A pending escalation has no token yet, so no record.
   */
  tokenHistory(fencingToken: number): TokenHistory {
    const r = this.store.getFenceRecord(fencingToken);
    if (!r) return { status: "no_record", fencingToken };
    const { key, agentId, leaseId, mode, grantedAt, supersededBy } = r;
    let status: Exclude<TokenHistory["status"], "no_record"> = r.ended ?? "live";
    let endedAt = r.endedAt;
    if (status === "live") {
      const lease = this.store.getLease(leaseId);
      if (!lease || lease.fencingToken !== fencingToken) status = "unrecorded";
      else if (leaseDueAt(lease) <= this.now()) [status, endedAt] = ["expired", leaseDueAt(lease)];
    }
    return {
      status, fencingToken, key, agentId, leaseId,
      ...(mode !== undefined ? { mode } : {}),
      ...(grantedAt !== undefined ? { grantedAt } : {}),
      ...(endedAt !== undefined ? { endedAt } : {}),
      ...(supersededBy !== undefined ? { supersededBy } : {}),
    };
  }

  /** The files a key covers, of `among` (by index). An escalation covers every file; any other key that is not a path covers none. */
  private filesUnder(key: string, change: ChangeFiles, among: number[] = change.byPrefix.get(spanPrefix(key)) ?? []): number[] {
    if (key === ESCALATION_KEY) return among;
    if (!isPathKey(key) || among.length === 0) return [];
    const pattern = this.pathPattern(key);
    return among.filter((i) => coversPath(pattern, change.segments[i]));
  }

  /** One declared fence: whether it passes (judgeFence), and the key's newest live token when it does not. */
  private checkFence(f: { key: string; fencingToken: number }, own: string | undefined, change: ChangeFiles): FenceCheck {
    const r: FenceCheck = own === undefined ? { ...f, valid: false, problem: "no_agent" } : this.judgeFence(f, own, change);
    if (r.valid || r.problem === "not_yours") return r;
    const newest = this.liveLeases(this.leasesOnKey(f.key)).reduce((max, l) => Math.max(max, l.fencingToken), 0);
    return newest > 0 && newest !== f.fencingToken ? { ...r, currentToken: newest } : r;
  }

  /**
   * Judges one fence, for the change's recognised agent (docs/issues/129). It passes while it is the live token of
   * that agent's lease on exactly that key, and after the agent released that lease itself, until another agent is granted
   * a lease that could write on a changed file the key covers. Every other end refuses it, and so does history that is gone.
   */
  private judgeFence(f: { key: string; fencingToken: number }, own: string, change: ChangeFiles): FenceCheck {
    const base = { key: f.key, fencingToken: f.fencingToken };
    const refuse = (problem: FenceProblem, more: Partial<FenceCheck> = {}): FenceCheck => ({ ...base, valid: false, problem, ...more });
    const t = this.tokenHistory(f.fencingToken);
    if (t.status === "no_record") return refuse("no_record");
    if (t.agentId !== own) return refuse("not_yours");
    if (!this.sameKey(t.key, f.key)) return refuse("wrong_key");
    const files = this.filesUnder(f.key, change);
    const covers = files.map((i) => change.paths[i]);
    // Only a lease known to be exclusive gives authority to change a file. The token's own outcome is judged all the same.
    const readOnly = t.mode === "exclusive" || covers.length === 0 ? {} : { readOnly: { mode: t.mode ?? ("unknown" as const), paths: covers } };
    if (t.status === "live") return { ...base, valid: true, ...readOnly };
    if (t.status === "superseded") return refuse("superseded", t.supersededBy === undefined ? {} : { currentToken: t.supersededBy });
    if (t.status === "unrecorded") return refuse("history_incomplete");
    if (t.status !== "released") return refuse(t.status);

    const later: NonNullable<FenceCheck["later"]> = [];
    for (const s of change.spans) {
      if (s.agentId === own || s.lastExclusive === undefined || s.lastExclusive <= f.fencingToken) continue;
      const under = this.filesUnder(s.key, change, files);
      if (under.length > 0) later.push({ key: s.key, agentId: s.agentId, fencingToken: s.lastExclusive, paths: under.map((i) => change.paths[i]) });
    }
    if (later.length > 0) return refuse("needs_revalidation", { later: later.sort((a, b) => a.fencingToken - b.fencingToken) });
    if (f.fencingToken < historyFloor(this.store)) return refuse("history_incomplete");
    return { ...base, valid: true, released: true, ...readOnly };
  }

  /**
   * The changed files that `own` has leased, in any mode and however the lease ended, and that no passing fence of an
   * exclusive lease covers. An escalation it held says nothing about these files, so it asks for no token.
   */
  private unprovenFiles(own: string, change: ChangeFiles, liveOwn: Set<number>, fences: FenceCheck[]): NeedsToken[] {
    const leased = new Set(liveOwn);
    const mine = change.spans.filter((s) => s.agentId === own && isPathKey(s.key));
    const filesOf = new Map(mine.map((s) => [s, this.filesUnder(s.key, change)]));
    for (const files of filesOf.values()) for (const i of files) leased.add(i);
    if (leased.size === 0) return [];
    const reason = new Map<number, NeedsToken["reason"]>();
    for (const f of fences) {
      const why = !f.valid ? "refused" : f.readOnly ? "read_only" : undefined;
      for (const i of this.filesUnder(f.key, change)) {
        if (why === undefined) leased.delete(i);
        else if (why === "read_only" || !reason.has(i)) reason.set(i, why);
      }
    }
    // For each file, the newest token of this agent that would pass, if it has one.
    const use = new Map<number, NonNullable<NeedsToken["use"]>>();
    for (const [s, files] of filesOf) {
      if (s.lastExclusive === undefined || !files.some((i) => leased.has(i))) continue;
      const candidate = { key: s.key, fencingToken: s.lastExclusive };
      const r = this.judgeFence(candidate, own, change);
      if (!r.valid || r.readOnly) continue;
      for (const i of files) if ((use.get(i)?.fencingToken ?? 0) < candidate.fencingToken) use.set(i, candidate);
    }
    return [...leased].sort((a, b) => a - b).map((i) => ({ path: change.paths[i], reason: reason.get(i) ?? "missing", ...(use.has(i) ? { use: use.get(i) } : {}) }));
  }

  /** The workspace's settings (docs/design.md, Path resources, Merge check and Retention). */
  settings(): { pathCase: PathCase; mergeGate: MergeGateMode; retention: RetentionPolicy; reachability: ReachabilityPolicy; requireGithubBinding: boolean; waiting: WaitingPolicy; waitQueue: WaitQueueMode } {
    return {
      pathCase: this.pathCase,
      mergeGate: this.mergeGate,
      retention: this.retention(),
      reachability: this.reachabilityPolicy(),
      requireGithubBinding: this.requireGithubBinding,
      waiting: this.waitingPolicy(),
      waitQueue: this.waitQueue,
    };
  }

  /**
   * Changes workspace settings: any of `pathCase` (see setPathCase), `mergeGate` (setMergeGate) and
   * `retention` (a partial policy, applyRetention; a change of both kinds of limit writes two rows). One transaction: every value is checked first,
   * a refused path case changes nothing, and one that is not valid changes nothing. The reply names
   * the settings that were in the request, with their values now in force. Retention takes effect
   * at the next alarm. `requireGithubBinding` (issue 077) is a boolean. `waiting` holds for waits already open too.
   * `waitQueue` takes effect at the next claim, and changes no lease and no wait. It is stored once it is set, also to what is
   * the default anyway, so that a workspace that chose keeps its choice if the default changes.
   */
  updateSettings(
    input: { pathCase?: unknown; mergeGate?: unknown; retention?: unknown; reachability?: unknown; requireGithubBinding?: unknown; waiting?: unknown; waitQueue?: unknown },
    by?: Principal,
  ): SettingsResult {
    if (
      input.pathCase === undefined &&
      input.mergeGate === undefined &&
      input.retention === undefined &&
      input.reachability === undefined &&
      input.requireGithubBinding === undefined &&
      input.waiting === undefined &&
      input.waitQueue === undefined
    ) {
      this.setPathCase(undefined); // as before: names the field that is missing
    }
    // Everything is checked before anything changes.
    if (input.pathCase !== undefined) checkPathCase(input.pathCase);
    if (input.mergeGate !== undefined) checkMergeGate(input.mergeGate);
    const nextBinding = input.requireGithubBinding === undefined ? undefined : checkRequireGithubBinding(input.requireGithubBinding);
    const before = this.retention();
    const nextRetention = input.retention === undefined ? undefined : applyRetention(before, input.retention);
    const reachBefore = this.reachabilityPolicy();
    const nextReach = input.reachability === undefined ? undefined : applyReachability(reachBefore, input.reachability);
    const nextWaiting = input.waiting === undefined ? undefined : checkWaiting(input.waiting);
    const nextQueue = input.waitQueue === undefined ? undefined : checkWaitQueue(input.waitQueue);
    try {
      return this.store.transaction((): SettingsResult => {
        const reply: Extract<SettingsResult, { status: "updated" | "unchanged" }> = { status: "unchanged" };
        const note = (status: string) => { if (status === "updated") reply.status = "updated"; };
        if (input.pathCase !== undefined) {
          const r = this.setPathCase(input.pathCase, by);
          if (r.status === "refused") return r; // nothing else is applied
          reply.pathCase = r.pathCase;
          note(r.status);
        }
        if (input.mergeGate !== undefined) {
          const r = this.setMergeGate(input.mergeGate, by);
          reply.mergeGate = r.mergeGate;
          note(r.status);
        }
        if (nextRetention !== undefined) {
          const changes = retentionChanges(before, nextRetention, LEDGER_LIMITS);
          if (changes.length > 0) {
            this.store.putSetting(RETENTION_SETTING, storedLimits(nextRetention, LEDGER_LIMITS));
            this.log({ event: "settings_changed", detail: `retention: ${changes.join("; ")}`, actor: this.actorFor(by) });
            this.store.putMeta(PRUNE_NOT_BEFORE, 0); // a tighter policy takes effect at once
            resetHistoryPause(this.store);
            note("updated");
          }
          // The limits of approval rows have a row of their own, which is kept as long as they are.
          const forApprovals = retentionChanges(before, nextRetention, APPROVAL_ROW_LIMITS);
          if (forApprovals.length > 0) {
            this.store.putSetting(APPROVAL_RETENTION_SETTING, storedLimits(nextRetention, APPROVAL_ROW_LIMITS));
            this.log({ event: "approval_limits_changed", detail: forApprovals.join("; "), actor: this.actorFor(by) });
            this.store.putMeta(PRUNE_NOT_BEFORE, 0);
            resetApprovalRowsPause(this.store);
            note("updated");
          }
          reply.retention = nextRetention;
        }
        if (nextReach !== undefined) {
          const changes = reachabilityChanges(reachBefore, nextReach);
          if (changes.length > 0) {
            this.store.putSetting(REACHABILITY_SETTING, JSON.stringify(nextReach));
            this.log({ event: "settings_changed", detail: `reachability: ${changes.join("; ")}`, actor: this.actorFor(by) });
            note("updated");
          }
          reply.reachability = nextReach;
        }
        if (nextBinding !== undefined) {
          const current = this.requireGithubBinding;
          if (nextBinding !== current) {
            this.store.putSetting(REQUIRE_GITHUB_BINDING_SETTING, String(nextBinding));
            this.log({ event: "settings_changed", detail: `requireGithubBinding: ${current} -> ${nextBinding}`, actor: this.actorFor(by) });
            note("updated");
          }
          reply.requireGithubBinding = nextBinding;
        }
        if (nextWaiting !== undefined) {
          const current = this.waitingPolicy();
          if (nextWaiting.pingAfterMs !== current.pingAfterMs) {
            this.store.putSetting(WAITING_SETTING, JSON.stringify(nextWaiting));
            this.log({ event: "settings_changed", detail: `waiting: pingAfterMs ${current.pingAfterMs} -> ${nextWaiting.pingAfterMs}`, actor: this.actorFor(by) });
            note("updated");
          }
          reply.waiting = nextWaiting;
        }
        if (nextQueue !== undefined) {
          const stored = this.store.getSetting(WAIT_QUEUE_SETTING);
          if (nextQueue !== stored) {
            const from = stored === undefined ? `${this.waitQueue} (default)` : this.waitQueue;
            this.store.putSetting(WAIT_QUEUE_SETTING, nextQueue);
            this.log({ event: "settings_changed", detail: `waitQueue: ${from} -> ${nextQueue}`, actor: this.actorFor(by) });
            note("updated");
          }
          reply.waitQueue = nextQueue;
        }
        return reply;
      });
    } catch (err) {
      this.pathCaseCache = undefined; // a rolled back path case must not stay cached
      throw err;
    }
  }

  /** Whether the merge check recognises only agents bound to the change's GitHub author (issue 077). Off unless an admin set it. */
  get requireGithubBinding(): boolean {
    return this.store.getSetting(REQUIRE_GITHUB_BINDING_SETTING) === "true";
  }

  /** Whether the merge check requires a passed gate for the exact head SHA (issue 018). `off` unless an admin set it. */
  get mergeGate(): MergeGateMode {
    return this.store.getSetting("mergeGate") === "required" ? "required" : "off";
  }

  /** Turns the merge check's gate requirement on (`required`) or off. An admin operation. */
  setMergeGate(input: unknown, by?: Principal): MergeGateResult {
    const next = checkMergeGate(input);
    return this.store.transaction((): MergeGateResult => {
      const current = this.mergeGate;
      if (next === current) return { status: "unchanged", mergeGate: current };
      this.store.putSetting("mergeGate", next);
      this.log({ event: "settings_changed", detail: `mergeGate: ${current} -> ${next}`, actor: this.actorFor(by) });
      return { status: "updated", mergeGate: next };
    });
  }

  /** How this workspace compares the case of path names: `sensitive` (default) or `insensitive`. */
  get pathCase(): PathCase {
    if (this.pathCaseCache === undefined) {
      const stored = this.store.getSetting("pathCase");
      this.pathCaseCache = stored === "insensitive" ? "insensitive" : "sensitive";
    }
    return this.pathCaseCache;
  }

  /** Options for every path comparison in this workspace. The one place paths.ts learns the setting. */
  pathOptions(): PathOptions {
    return { case: this.pathCase };
  }

  /**
   * Changes how path names compare (issue 037). An admin operation. Refused, with nothing
   * changed, if two other agents' live leases would then overlap in conflicting modes, or two
   * path definitions would become one key. Going to `sensitive` only splits names, so it never
   * conflicts. Ranking needs no check: every claim is ranked against what its agent holds,
   * in the order of the moment, so leases granted under the old setting cannot form a cycle.
   */
  setPathCase(input: unknown, by?: Principal): SettingsResult {
    const next = checkPathCase(input);
    const result = this.store.transaction((): SettingsResult => {
      const current = this.pathCase;
      if (next === current) return { status: "unchanged", pathCase: current };
      const opts: PathOptions = { case: next };
      const live = this.liveLeases(this.store.allLeases()).filter((l) => isPathKey(l.key));
      const patterns = live.map((l) => {
        const parsed = parsePathKey(l.key, opts);
        return parsed.ok ? parsed.pattern : ALL_PATHS;
      });
      const clashing = new Set<string>();
      for (let i = 0; i < live.length; i++) {
        for (let j = i + 1; j < live.length; j++) {
          const [a, b] = [live[i], live[j]];
          if (a.agentId === b.agentId || !modesConflict(a.mode, b.mode)) continue;
          if (pathsOverlap(patterns[i], patterns[j])) clashing.add(a.key).add(b.key);
        }
      }
      if (clashing.size > 0) return { status: "refused", reason: "lease_conflict", pathCase: current, keys: [...clashing].sort() };
      const byCanonical = new Map<string, string[]>();
      for (const r of this.store.listResources().filter((r) => isPathKey(r.key))) {
        const c = canonicalPath(r.key, opts);
        byCanonical.set(c, [...(byCanonical.get(c) ?? []), r.key]);
      }
      const merged = [...byCanonical.values()].filter((keys) => keys.length > 1).flat();
      if (merged.length > 0) return { status: "refused", reason: "definition_conflict", pathCase: current, keys: merged.sort() };
      this.store.putSetting("pathCase", next);
      this.log({ event: "settings_changed", detail: `pathCase: ${current} -> ${next}`, actor: this.actorFor(by) });
      return { status: "updated", pathCase: next };
    });
    // The transaction has committed (a throw rolls back and skips this).
    if (result.status === "updated") this.pathCaseCache = result.pathCase;
    return result;
  }

  /**
   * `nextExpiryAt` is when the earliest live lease lapses (service clock), for the dashboard.
   * `escalation` is the live workspace escalation (issue 017), which is also among `leases`.
   * `waits` are the agents that said they are waiting, oldest first (docs/design.md "Waiting agents"), each with its place in
   * line. `kept`: what nobody holds but is kept for one of them, of the defined resources and of the keys that they wait for.
   * `serverTime` is what the times in it, such as a lease's `etaAt`, are to be compared with.
   */
  state(): { serverTime: number; resources: ResourceSpec[]; leases: Lease[]; nextExpiryAt?: number; escalation?: Lease; waits: WaitView[]; kept?: KeptKey[] } {
    const escalation = this.liveEscalation();
    const resources = this.store.listResources();
    let kept: KeptKey[] = [];
    const places: WaitHost["places"] = (open, blockers) =>
      this.forShow(new Map(), () => {
        const line = this.showLine(open, blockers, resources);
        kept = line.kept;
        return line.places;
      });
    const waits = this.faultless<WaitView[]>([], () => this.waits.list(places));
    return {
      serverTime: this.now(),
      resources,
      leases: this.liveLeases(this.store.allLeases()),
      nextExpiryAt: this.nextExpiryAt(),
      ...(escalation ? { escalation } : {}),
      waits,
      ...(kept.length > 0 ? { kept } : {}),
    };
  }

  ledger(sinceSeq?: number, limit?: number) {
    return this.store.readLedger(sinceSeq, limit);
  }

  // ----- Pilot metrics (docs/issues/087) -----

  /** Counts for the last `days` UTC days (default 7, at most 90), from the ledger and its day roll-ups. Read-only. */
  metrics(days?: unknown): MetricsReport {
    return metricsReport(this.store, this.now(), days);
  }

  /**
   * Records what a merge check found for a commit, when that first is so or changes, so the metrics
   * can count checks blocked by leases. Ids and counts only. The adapter posts the check itself.
   */
  recordMergeCheck(input: { sha: string; pr: number; verdict: MergeVerdict; agentId?: string; blocking: number }): void {
    const sha = checkSha(input.sha);
    this.store.transaction(() => {
      this.log({
        event: "merge_check",
        ...(input.agentId !== undefined ? { agentId: input.agentId } : {}),
        // The SHA leads and the verdict follows, as in gate_result rows: metrics.ts reads them back.
        detail: `${sha} ${input.verdict} pr=${Math.trunc(input.pr)} blocking=${Math.trunc(input.blocking)}`,
      });
    });
  }

  // ----- Retention (docs/issues/020) -----

  /** The retention policy in force: the stored settings over the defaults. */
  retention(): RetentionPolicy {
    return readRetention(this.store.getSetting(RETENTION_SETTING), this.store.getSetting(APPROVAL_RETENTION_SETTING));
  }

  /**
   * One small batch of retention work, in one transaction: expired nonce results, then ledger
   * rows past the age or row limit, oldest first, at most PRUNE_BATCH of each. Call it from the
   * alarm, never on a request's path.
   *
   * Never deleted: a row at or after `unreadFrom` (the merge check watcher has not read it yet),
   * any row that names a lease that is still live (its grant, upgrade or takeover), any
   * `gate_result` row for a commit in `keepGateShas` (the head of a pull request still watched),
   * and any row the pilot metrics have not counted yet (docs/issues/087).
   * They wait until they are no longer needed. A run that deleted ledger rows writes one `ledger_pruned` summary row,
   * unless it only deleted earlier summaries, so an idle workspace settles instead of cycling.
   *
   * The token history (docs/issues/129) follows the same limits, apart from what live leases and the pull requests in
   * `watched` still need (pruneHistory).
   *
   * Approval rows (issue 173) are not deleted then. They move to a table of their own, in the same transaction, and
   * are deleted there when they are past the limits of that table as well (pruneApprovalRows). Nothing but approvals
   * uses it, so a workspace without them prunes as if it were not there.
   *
   * It also deletes the pilot metrics' day counts past their own age limit (docs/issues/112), whatever the ledger's
   * limits are. That writes no row: a row would be counted, start a new day and so never let the workspace settle.
   */
  pruneRetention(opts: { unreadFrom?: number; keepGateShas?: ReadonlySet<string>; watched?: WatchedChanges } = {}): PruneResult {
    // The alarm is a wake-up, not evidence: it may fire for a lease or a merge check, or early.
    const dueAt = this.nextPruneAt();
    if (dueAt === undefined || dueAt > this.now()) return { ledgerRows: 0, nonces: 0, more: false };
    return this.store.transaction(() => {
      const t = this.now();
      const policy = this.retention();
      const nonces = this.store.deleteNoncesBefore(t - policy.nonceWindowMs, PRUNE_BATCH);
      // Count rows for the pilot metrics before any is deleted, in the same transaction (docs/issues/087).
      const counted = rollUpMetrics(this.store);
      expireMetrics(this.store, t);
      const keepFrom = Math.min(opts.unreadFrom ?? Infinity, counted.through + 1);

      const bounds = this.store.ledgerBounds();
      const doomed: LedgerEvent[] = [];
      const moved: number[] = [];
      let more = false;
      if (bounds) {
        // seq <= capLine is over the cap. One slot is kept for the summary row this run may write,
        // so after it the span is exactly the cap and an idle workspace does not prune again.
        const capLine = policy.ledgerMaxRows === null ? -Infinity : bounds.maxSeq + 1 - policy.ledgerMaxRows;
        const ageLine = policy.ledgerMaxAgeMs === null ? -Infinity : t - policy.ledgerMaxAgeMs; // ts < ageLine is too old
        const live = new Set(this.liveLeases(this.store.allLeases()).map((l) => l.id));
        const keepShas = opts.keepGateShas;
        // The agent_dark row of each agent still dark (docs/issues/019): rows of earlier episodes are older than darkSince.
        const darkSince = new Map(this.store.listContacts().filter((c) => c.darkSince !== undefined).map((c) => [c.agentId, c.darkSince!]));
        const needed = (e: LedgerEvent) =>
          (e.leaseId !== undefined && live.has(e.leaseId)) ||
          (e.event === "agent_dark" && e.agentId !== undefined && e.ts >= (darkSince.get(e.agentId) ?? Infinity)) ||
          (keepShas !== undefined && keepShas.size > 0 && e.event === "gate_result" && keepShas.has(gateShaOf(e.detail) ?? ""));
        // The newest restore explains approvals whose rows it lost, so it stays with them. Without approvals it explains nothing.
        const explainsApprovals = (e: LedgerEvent) =>
          e.event === "workspace_restored" && (moved.length > 0 || this.store.approvalRowCount() > 0 || this.store.listApprovals().length > 0) && e.seq === this.store.newestRestoreSeq();
        scan: for (let cursor = 0; ; ) {
          const batch = this.store.readLedgerTable(cursor, PRUNE_BATCH);
          if (batch.length === 0) break;
          for (const e of batch) {
            const seq = e.seq ?? 0;
            if (!(seq <= capLine || e.ts < ageLine)) break scan; // oldest first: nothing later is over a limit
            if (seq >= keepFrom) break scan; // all later rows are unread or uncounted too
            if (needed(e)) continue;
            if (doomed.length + moved.length >= PRUNE_BATCH) {
              more = true;
              break scan;
            }
            if (APPROVAL_ROW_EVENTS.has(e.event) || explainsApprovals(e)) moved.push(seq);
            else doomed.push(e);
          }
          cursor = batch[batch.length - 1].seq ?? cursor;
        }
        if (moved.length) this.store.moveToApprovalRows(moved);
        if (doomed.length) {
          this.store.deleteLedgerRows(doomed.map((e) => e.seq!));
          if (doomed.some((e) => e.event !== "ledger_pruned")) {
            const first = doomed[0].seq;
            const last = doomed[doomed.length - 1].seq;
            this.log({
              event: "ledger_pruned",
              detail: `deleted ${doomed.length} ledger row(s), seq ${first} to ${last}; ${nonces} nonce result(s)`,
            });
          }
        }
      }
      const approvalRows = pruneApprovalRows(this.store, t, policy);
      if (approvalRows.summary !== undefined) this.log({ event: "approval_rows_pruned", detail: approvalRows.summary });
      const history = pruneHistory(this.store, t, {
        capLine: bounds && policy.ledgerMaxRows !== null ? bounds.maxSeq + 1 - policy.ledgerMaxRows : -Infinity,
        ageLine: policy.ledgerMaxAgeMs === null ? -Infinity : t - policy.ledgerMaxAgeMs,
      }, opts.watched);
      more = more || nonces >= PRUNE_BATCH || counted.more || history.more || approvalRows.more;
      this.store.putMeta(PRUNE_NOT_BEFORE, t + (more ? PRUNE_CONTINUE_MS : PRUNE_INTERVAL_MS));
      return { ledgerRows: doomed.length, nonces, more, ...(history.dropped ? { historyDropped: true } : {}) };
    });
  }

  /** Holds retention work off for `ms`, for example after a fault, so a persistent one cannot spin the alarm. */
  deferPruning(ms: number): void {
    this.store.putMeta(PRUNE_NOT_BEFORE, this.now() + ms);
  }

  /**
   * When retention work next becomes due, or undefined if none can be: nothing is over a limit
   * and no row, nonce result or day of pilot metrics will age past one. Read-only, a handful of indexed reads. Never
   * earlier than the pause a previous run set, so a row that cannot be deleted yet (a protected
   * one) does not spin the alarm.
   */
  nextPruneAt(): number | undefined {
    const policy = this.retention();
    const t = this.now();
    let due: number | undefined;
    const soonest = (at: number) => { due = due === undefined ? at : Math.min(due, at); };
    const bounds = this.store.ledgerBounds();
    if (bounds) {
      if (policy.ledgerMaxRows !== null && bounds.maxSeq - bounds.minSeq + 1 > policy.ledgerMaxRows) soonest(t);
      if (policy.ledgerMaxAgeMs !== null) {
        const oldest = this.store.readLedgerTable(bounds.minSeq - 1, 1)[0];
        if (oldest) soonest(oldest.ts + policy.ledgerMaxAgeMs + 1);
      }
    }
    const approvalRows = nextApprovalRowsPrune(this.store, t, policy);
    if (approvalRows !== undefined) soonest(approvalRows);
    const oldestNonce = this.store.oldestNonceAt();
    if (oldestNonce !== undefined) soonest(oldestNonce + policy.nonceWindowMs + 1);
    const history = nextHistoryPrune(this.store, t, policy.ledgerMaxAgeMs, bounds && policy.ledgerMaxRows !== null ? bounds.maxSeq + 1 - policy.ledgerMaxRows : -Infinity);
    if (history !== undefined) soonest(history);
    const metricsExpiry = nextMetricsExpiry(this.store);
    if (metricsExpiry !== undefined) soonest(metricsExpiry);
    if (due === undefined) return undefined;
    return Math.max(due, this.store.getMeta(PRUNE_NOT_BEFORE) ?? 0);
  }

  // ----- Reachability (docs/issues/019) -----
  //
  // Information only. Nothing here releases, expires or transfers a lease: leases still end only
  // by release, expiry or takeover. Contact is any authenticated request an agent makes, so this
  // asks nothing new of clients; the adapter reports it with recordContact.

  /** The thresholds in force: the stored settings over the defaults. */
  reachabilityPolicy(): ReachabilityPolicy {
    return readReachability(this.store.getSetting(REACHABILITY_SETTING));
  }

  /**
   * Records an authenticated request from an agent: `via` is the operation it asked for. Writes at
   * most once per CONTACT_RESOLUTION_MS per agent, so most reads write nothing. An agent recorded
   * dark, or signed off, comes back here, with one `agent_back` row in the same transaction. Unknown or
   * revoked agents are ignored. Returns `reachable: true` when the agent was unseen, dark or signed off until
   * now, which is when the adapter must re-plan its alarm (any other contact only moves a due time later).
   */
  recordContact(agentId: unknown, via: Operation): { recorded: boolean; reachable: boolean; back: boolean } {
    const none = { recorded: false, reachable: false, back: false };
    // A report of a refused write is not contact (docs/issues/130): it must leave the ledger and the metrics as they were.
    if (via === "report_refusal") return none;
    if (typeof agentId !== "string" || agentId === "") return none;
    const t = this.now();
    const seen = this.store.getContact(agentId);
    if (seen?.signedOffAt !== undefined && via === "sign_off") return none; // signing off again is not a return
    if (seen && seen.darkSince === undefined && seen.signedOffAt === undefined && seen.lastContactAt <= t && t - seen.lastContactAt < CONTACT_RESOLUTION_MS) return none;
    return this.store.transaction(() => {
      if (!this.isActiveAgent(agentId)) return none;
      const prior = this.store.getContact(agentId);
      this.store.putContact({ agentId, lastContactAt: t, via });
      const back = prior?.darkSince !== undefined || prior?.signedOffAt !== undefined;
      if (back) {
        const away = seconds(t - (prior!.signedOffAt ?? prior!.lastContactAt));
        this.log({ event: "agent_back", agentId, detail: `contact via ${via} after ${away}s ${prior!.signedOffAt !== undefined ? "signed off" : "without contact"}` });
      }
      return { recorded: true, reachable: prior === undefined || back, back };
    });
  }

  /**
   * An agent says that it is done for now (docs/issues/148). It withdraws its waits, and it is never marked dark until it is
   * heard from again. It is not a revocation: its token stays valid, and its next request brings it back (recordContact).
   *
   * No lease is dropped by surprise: if the agent holds a live lease that `releaseLeaseIds` does not name, nothing changes
   * and the answer lists them all. Ids of leases that it does not hold, or no longer, are ignored, so a call can be repeated:
   * the repeat finds nothing to do and writes no row. No lock rule reads the state.
   */
  signOff(agentId: string, releaseLeaseIds?: unknown): SignOffResult {
    agentId = checkId("agentId", agentId);
    const named = new Set(checkReleaseIds(releaseLeaseIds));
    return this.store.transaction((): SignOffResult => {
      if (!this.isActiveAgent(agentId)) return { status: "unknown_agent", agentId };
      const held = this.liveLeases(this.store.leasesForAgent(agentId)).sort((a, b) => this.compare(a, b) || a.fencingToken - b.fencingToken);
      if (held.some((l) => !named.has(l.id))) return { status: "holding", leases: held };
      for (const l of held) this.release(agentId, l.id);
      const waits = this.waiting(0, (w) => w.signedOff(agentId));
      const before = this.store.getContact(agentId)?.signedOffAt;
      if (before !== undefined) return { status: "signed_off", signedOffAt: before, released: held };
      const t = this.now();
      this.store.putContact({ agentId, lastContactAt: t, via: "sign_off", signedOffAt: t });
      this.log({ event: "agent_signed_off", agentId, detail: `released ${held.length} lease(s), withdrew ${waits} wait(s)` });
      return { status: "signed_off", signedOffAt: t, released: held };
    });
  }

  /**
   * Records every agent whose silence has reached darkAfterMs as dark, with one `agent_dark` row
   * each, in one transaction. Call it from the alarm, never on a request. Idempotent: an agent
   * already recorded dark is skipped, so an alarm that fires twice or early writes nothing.
   * Leases are not touched.
   */
  markDarkAgents(): { dark: string[] } {
    const t = this.now();
    const due = this.nextDarkAt();
    if (due === undefined || due > t) return { dark: [] };
    return this.store.transaction(() => {
      const policy = this.reachabilityPolicy();
      const dark: string[] = [];
      for (const c of this.store.listContacts()) {
        if (c.darkSince !== undefined || c.signedOffAt !== undefined) continue;
        const darkAt = c.lastContactAt + policy.darkAfterMs;
        if (darkAt > t) continue;
        if (!this.isActiveAgent(c.agentId)) {
          this.store.deleteContact(c.agentId);
          continue;
        }
        const held = this.liveLeases(this.store.leasesForAgent(c.agentId)).length;
        this.store.putContact({ ...c, darkSince: darkAt });
        this.log({
          event: "agent_dark",
          agentId: c.agentId,
          detail: `no contact for ${seconds(t - c.lastContactAt)}s (last via ${c.via}); holds ${held} live lease(s)`,
        });
        dark.push(c.agentId);
      }
      return { dark };
    });
  }

  /** When the next agent goes dark if nobody else is heard from, or undefined if none can. Read-only, one indexed read. */
  nextDarkAt(): number | undefined {
    const oldest = this.store.earliestReachableContact();
    return oldest === undefined ? undefined : oldest + this.reachabilityPolicy().darkAfterMs;
  }

  /**
   * Who is reachable (GET reachability): every active agent with its state, last contact and live
   * leases, on the service clock. `agentId` narrows it to one agent. Read-only.
   */
  reachability(agentId?: string): ReachabilityView {
    const only = agentId === undefined || agentId === "" ? undefined : checkId("agentId", agentId);
    const policy = this.reachabilityPolicy();
    const t = this.now();
    const contacts = new Map(this.store.listContacts().map((c) => [c.agentId, c]));
    const leases = new Map<string, Lease[]>();
    for (const l of this.liveLeases(this.store.allLeases())) leases.set(l.agentId, [...(leases.get(l.agentId) ?? []), l]);
    const agents: AgentReachability[] = [];
    for (const a of only === undefined ? this.store.listAgents() : [this.store.getAgent(only)]) {
      if (!a || a.revokedAt !== undefined) continue;
      const c = contacts.get(a.id);
      const held = (leases.get(a.id) ?? []).sort((x, y) => this.compare(x, y) || x.fencingToken - y.fencingToken);
      agents.push({
        agentId: a.id,
        name: a.name,
        state: reachabilityState(c, policy, t),
        ...(c
          ? {
              lastContactAt: c.lastContactAt,
              via: c.via,
              silentMs: Math.max(0, t - c.lastContactAt),
              ...(c.signedOffAt !== undefined
                ? { signedOffAt: c.signedOffAt }
                : { quietAt: c.lastContactAt + policy.quietAfterMs, darkAt: c.darkSince ?? c.lastContactAt + policy.darkAfterMs }),
              ...(c.darkSince !== undefined ? { darkSince: c.darkSince } : {}),
            }
          : {}),
        leases: held.map(({ id, key, mode, heartbeatAt, ttlMs }) => ({ id, key, mode, heartbeatAt, ttlMs })),
      });
    }
    agents.sort((x, y) => STATE_ORDER[x.state] - STATE_ORDER[y.state] || (x.name < y.name ? -1 : x.name > y.name ? 1 : 0) || (x.agentId < y.agentId ? -1 : 1));
    return { serverTime: t, quietAfterMs: policy.quietAfterMs, darkAfterMs: policy.darkAfterMs, agents };
  }

  private liveLeases(leases: Lease[]): Lease[] {
    const t = this.now();
    return leases.filter((l) => leaseDueAt(l) > t);
  }

  /**
   * A defined resource, or for a `path:` key an implicit one. Path resources always take
   * `config.pathRank`, whatever rank was stored, so they stay in one block of the order.
   */
  private resolveResource(key: string, defined = (key: string) => this.definitionOf(key)): ResourceSpec | undefined {
    const stored = defined(key);
    return isPathKey(key) ? { modes: ["exclusive", "shared"], ...stored, key, rank: this.config.pathRank } : stored;
  }

  private definitionOf(key: string): ResourceSpec | undefined {
    return isPathKey(key) ? this.findPathResource(key) : this.store.getResource(key);
  }

  /** `definitionOf`, for many keys: the definitions are read once. */
  private definitions(): (key: string) => ResourceSpec | undefined {
    const [exact, paths] = [new Map<string, ResourceSpec>(), new Map<string, ResourceSpec>()];
    const name = (key: string) => canonicalPath(key, this.pathOptions());
    for (const r of this.store.listResources()) {
      exact.set(r.key, r);
      if (isPathKey(r.key) && !paths.has(name(r.key))) paths.set(name(r.key), r);
    }
    return (key) => exact.get(key) ?? (isPathKey(key) ? paths.get(name(key)) : undefined);
  }

  /** The definition of a path key under any spelling of it (NFC, and case in an insensitive workspace). */
  private findPathResource(key: string): ResourceSpec | undefined {
    return this.store.getResource(key) ?? this.store.listResources().find((r) => isPathKey(r.key) && this.sameKey(r.key, key));
  }

  private span(key: string, rank: number): OrderSpan {
    if (key === ESCALATION_KEY) return { rank: ESCALATION_RANK, key, first: true };
    if (!isPathKey(key)) return { rank, key };
    return { rank: this.config.pathRank, key, subtree: this.pathPattern(key).literalPrefix };
  }

  /** Leases on keys that cover at least one path in common with the requested key. */
  private overlappingLeases(key: string, path: PathPattern | undefined): Lease[] {
    if (!path) return this.store.leasesForKey(key);
    return this.store.allLeases().filter((l) => isPathKey(l.key) && pathsOverlap(this.pathPattern(l.key), path));
  }

  /** Leases on exactly this key. A path key matches every spelling of itself (samePathKey). */
  private leasesOnKey(key: string): Lease[] {
    if (!isPathKey(key)) return this.store.leasesForKey(key);
    return this.store.allLeases().filter((l) => isPathKey(l.key) && this.sameKey(l.key, key));
  }

  /** Exact key identity: equal strings, or for path keys equal normalized forms. */
  private sameKey(a: string, b: string): boolean {
    if (a === b) return true;
    return isPathKey(a) && isPathKey(b) && samePathKey(a, b, this.pathOptions());
  }

  private compare(a: { rank: number; key: string }, b: { rank: number; key: string }): number {
    return compareOrder(a, b, this.pathOptions());
  }

  private highestOf<T extends { key: string; rank: number }>(leases: T[]): T | undefined {
    return leases.reduce<T | undefined>((max, l) => (!max || this.compare(l, max) > 0 ? l : max), undefined);
  }

  private parsePath(key: string) {
    return parsePathKey(key, this.pathOptions());
  }

  /** pathsOverlap, for patterns from pathPattern, which are the same objects each time. */
  private readonly patternsOverlap = (a: PathPattern, b: PathPattern): boolean => {
    let known = this.overlaps.get(a);
    if (!known) this.overlaps.set(a, (known = new WeakMap()));
    let answer = known.get(b);
    if (answer === undefined) known.set(b, (answer = pathsOverlap(a, b)));
    return answer;
  };

  /** A stored path key that does not parse (it predates validation) is treated as covering every path. */
  private pathPattern(key: string): PathPattern {
    const memo = this.parsed;
    if (memo.case !== this.pathCase || memo.keys.size >= MAX_PARSED) memo.keys.clear();
    memo.case = this.pathCase;
    let pattern = memo.keys.get(key);
    if (!pattern) {
      const parsed = this.parsePath(key);
      memo.keys.set(key, (pattern = parsed.ok ? parsed.pattern : ALL_PATHS));
    }
    return pattern;
  }
}
