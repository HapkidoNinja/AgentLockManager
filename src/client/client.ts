// Typed client for the coordination REST API (docs/issues/012, docs/client.md).
//
// This file only calls the HTTP routes (see src/index.ts). It holds no coordination rules:
// ranking, conflicts, takeover and expiry are decided by the service, and every time comes
// from the service's clock. What the client adds is plumbing:
//
// - Identity is the bearer token. The client never sends an agentId.
// - A nonce is made per claim or takeover, and reused when the same request is retried after
//   a network error, so a retry returns the original answer instead of acting twice.
// - `withLease` claims, heartbeats in the background, and always releases.
// - While it waits for a held key it says so (`wait`), and withdraws that on the way out.
//
// Only fetch and timers are used, so it runs in Node, Workers, Deno, Bun and browsers.
// Types come from src/core/types.ts as type-only imports (erased at runtime); src/core/names.ts has no imports of its own.

import { isDotName } from "../core/names.ts";
import type { AgentReachability, BatchClaimResult, ClaimResult, EscalationResult, FenceValidation, GateRecord, GateStatus, GrantResult, GrantTargetInfo, KeptKey, KeyOrder, LedgerEvent, Lease, LeaseHolder, LeaseMode, MetricsReport, ProbeEvidence, ProbeInfo, ReachabilityView, RefreshedLease, RefusalReason, RefusedWrite, RefusedWriteInput, RefusedWritePage, RefusedWriteReceipt, ResourceSpec, SignOffResult, TakeoverResult, WaitAsk, WaitNotRecorded, WaitReply, WaitUnknown, WaitView } from "../core/types";

export type { AgentReachability, BatchClaimResult, ClaimResult, EscalationResult, FenceValidation, GrantResult, GrantTargetInfo, KeptKey, KeyOrder, LedgerEvent, Lease, LeaseHolder, LeaseMode, MetricsReport, ProbeEvidence, ProbeInfo, ReachabilityView, RefreshedLease, RefusalReason, RefusedWrite, RefusedWriteInput, RefusedWritePage, RefusedWriteReceipt, ResourceSpec, SignOffResult, TakeoverResult, WaitAsk, WaitNotRecorded, WaitReply, WaitUnknown, WaitView };

type FetchFn = (input: string, init?: RequestInit) => Promise<Response>;

export interface ClientOptions {
  /** Origin of the deployed Worker, such as `https://alm.example.workers.dev`. */
  baseUrl: string;
  workspace: string;
  /**
   * The tenant that owns the workspace (docs/issues/049). Omit it for a workspace in the default tenant,
   * which is every workspace that existed before tenants.
   */
  tenant?: string;
  /** Bearer token. Agent routes need an agent token, which also decides which agent you are. */
  token?: string;
  /** Defaults to the global `fetch`. Tests pass a mock. */
  fetch?: FetchFn;
  /** Extra attempts after a network error or a 502/503/504 reply. Default 3. */
  retries?: number;
  /** First retry delay in ms. It doubles each attempt. Default 200. */
  retryDelayMs?: number;
  /** Extra attempts after a 429 reply. Each waits for the service's Retry-After and reuses the nonce. Default 3. */
  rateLimitRetries?: number;
  /** Longest single wait for a 429's Retry-After, in ms. Default 30 000. */
  maxRetryAfterMs?: number;
  /** Source of nonces. Defaults to `crypto.randomUUID()`. */
  newNonce?: () => string;
  /** Sleep function, replaceable in tests. Rejects when the signal aborts. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

/** The service answered with an error status. `code` is the service's `error` field. */
export class AlmError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "AlmError";
    this.status = status;
    this.code = code;
  }
}

/** 429: over the service's rate limit, still so after the client's own waits. Never mistaken for a lost lease. */
export class RateLimitedError extends AlmError {
  /** Which bucket ran dry, as the service reports it. */
  readonly scope: string | undefined;
  /** How long the service asked callers to wait, in ms. */
  readonly retryAfterMs: number | undefined;
  constructor(message: string, scope: string | undefined, retryAfterMs: number | undefined) {
    super(429, "rate_limited", message);
    this.name = "RateLimitedError";
    this.scope = scope;
    this.retryAfterMs = retryAfterMs;
  }
}

/** 400 invalid_input: the service refused a value. `field` names it. Retrying the same input cannot succeed. */
export class InvalidInputError extends AlmError {
  readonly field: string | undefined;
  constructor(field: string | undefined, message: string) {
    super(400, "invalid_input", message);
    this.name = "InvalidInputError";
    this.field = field;
  }
}

/** 413: the request body is over the service's size cap. Never retried. */
export class PayloadTooLargeError extends AlmError {
  constructor(message: string) {
    super(413, "payload_too_large", message);
    this.name = "PayloadTooLargeError";
  }
}

/** The request never got an answer, even after retries. */
export class AlmNetworkError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "AlmNetworkError";
  }
}

/** `withLease` could not get the lease. `result` is the service's answer (conflict, rank_violation, ...). */
export class LeaseDeniedError extends Error {
  readonly result: Exclude<ClaimResult, { status: "granted" }>;
  constructor(result: Exclude<ClaimResult, { status: "granted" }>, message?: string) {
    super(message ?? `Lease not granted: ${result.status}`);
    this.name = "LeaseDeniedError";
    this.result = result;
  }
}

/** `withEscalation` could not get the workspace. `result` is the service's last answer (pending, escalation_conflict, ...). */
export class EscalationDeniedError extends Error {
  readonly result: Exclude<EscalationResult, { status: "granted" }>;
  constructor(result: Exclude<EscalationResult, { status: "granted" }>, message?: string) {
    super(message ?? `Escalation not granted: ${result.status}`);
    this.name = "EscalationDeniedError";
    this.result = result;
  }
}

/** The lease was lost while `withLease` was running: it expired, was taken over, or could not be refreshed. */
export class LeaseLostError extends Error {
  readonly lease: Lease;
  readonly reason: string;
  constructor(lease: Lease, reason: string, options?: { cause?: unknown }) {
    super(`Lease on ${lease.key} (fencing token ${lease.fencingToken}) was lost: ${reason}`, options);
    this.name = "LeaseLostError";
    this.lease = lease;
    this.reason = reason;
  }
}

export interface ClaimOptions {
  mode?: LeaseMode;
  /** Lease lifetime without a heartbeat. The service default applies when omitted. */
  ttlMs?: number;
  purpose?: string;
  /** How much longer you expect to need, counted from the grant. An estimate for agents that wait for you: it never ends the lease. */
  etaMs?: number;
  /** Pass the same nonce to retry a call whose answer you never received. Generated when omitted. */
  nonce?: string;
}

/** One attempt, for one key or a batch. */
export interface SingleClaimOptions extends ClaimOptions {
  /**
   * Say that you will ask again until you get the key, or all keys of the batch (docs/design.md "Waiting agents"). A
   * `conflict` then carries `wait`, with your place in line. Ask again about once a minute: your turn passes to others when
   * you have not asked for two minutes. Call `withdrawWait` if you stop. A service without the feature ignores it.
   */
  wait?: WaitAsk;
}

/** How `claimAndWait`, `claimBatchAndWait` and `withLease` wait for a held key. */
export interface WaitOptions extends ClaimOptions {
  /**
   * When the resource is held, or kept for an agent that has waited longer: keep trying for this long before giving up.
   * Default 0: one attempt, no wait declared, and so no place in line.
   */
  waitMs?: number;
  /** Pause between attempts while waiting. Default 2000. With two minutes or more, others go first. */
  pollMs?: number;
  /** How long to be kept waiting before a person may be told. The workspace's setting applies when omitted. Needs `waitMs`. */
  pingAfterMs?: number;
  /** Aborts waiting, and withdraws the wait. */
  signal?: AbortSignal;
  /** Called once, when the service says a person was notified about what blocks this wait. */
  onNotified?: () => void;
  /** Called once, when the service says that this wait is not on record, and why: it gives no place in line, and nobody sees it or will be told. Asking goes on. */
  onNotRecorded?: (reason: WaitNotRecorded) => void;
  /**
   * Called with `wait` of each `conflict` that puts the wait on record: its place in line, and an estimate of when it may be
   * served (docs/design.md "How long a wait may take"). Information only. An older service sends neither.
   */
  onWaiting?: (wait: Extract<WaitReply, { id: string }>) => void;
}

export interface TakeoverOptions {
  leaseId: string;
  /**
   * Whether you checked that the resource is really free. Counts only where the workspace has no
   * probe configured for the key; the result's `probe` then says `source: "client"`. Where one is
   * configured, the service asks the probe itself and ignores this (docs/design.md, "Probes").
   * The service always requires a stale heartbeat too.
   */
  probeConfirmedFree?: boolean;
  nonce?: string;
}

/** A probe definition (`POST probes`, admin). See docs/design.md, "Probes". */
export interface ProbeDefinition {
  /** A key prefix (`db:`), or a path key (`path:src/api/`) that covers the path keys it overlaps. */
  prefix: string;
  /** Public https URL the service POSTs signed requests to. */
  url: string;
  /** Per attempt, 500 to 10 000 ms. Default 3000. */
  timeoutMs?: number;
  /** Extra attempts after a timeout, network error, 429 or 5xx, 0 to 2. Default 1. */
  retries?: number;
}

/** Options for `escalate` (docs/design.md, "Escalation"). The reason is a separate, required argument. */
export interface EscalateOptions {
  /** Lifetime without a heartbeat. At most 10 minutes; the service default (5 minutes) applies when omitted. */
  ttlMs?: number;
  /** How much longer you expect to need, counted from the answer. An estimate for others: it never ends the escalation. */
  etaMs?: number;
  /** Pass the same nonce to retry a call whose answer you never received. Generated when omitted. */
  nonce?: string;
}

/** How `withLease` and `withEscalation` keep a lease while `fn` runs. */
interface HoldOptions {
  /** Heartbeat period. Default: a third of the lease TTL, at most 60 s. */
  heartbeatIntervalMs?: number;
  /** Aborts waiting, and aborts the `signal` that `fn` receives. */
  signal?: AbortSignal;
  /** Called when a background heartbeat fails. The lease is only declared lost once its TTL could have run out. */
  onHeartbeatError?: (error: unknown) => void;
}

export interface WithEscalationOptions extends EscalateOptions, HoldOptions {
  /**
   * How long to wait for other agents' leases to drain, or for another agent's escalation to end.
   * Default 0: give up unless granted at once. A pending escalation is released on giving up.
   */
  waitMs?: number;
  /** Pause between attempts while waiting. Default 2000. */
  pollMs?: number;
}

export interface WithLeaseOptions extends WaitOptions {
  /** Heartbeat period. Default: a third of the lease TTL, at most 60 s. */
  heartbeatIntervalMs?: number;
  /** Aborts waiting (withdrawing the wait), and aborts the `signal` that `fn` receives. */
  signal?: AbortSignal;
  /** Called when a background heartbeat fails. The lease is only declared lost once its TTL could have run out. */
  onHeartbeatError?: (error: unknown) => void;
}

/** What `fn` receives inside `withLease`. */
export interface LeaseHandle {
  lease: Lease;
  /** Strictly increasing. Send it with every write to a downstream system that checks fences. */
  fencingToken: number;
  /** Aborts when the lease is lost or the caller's signal aborts. Stop work when it does. */
  signal: AbortSignal;
  /** Throws `LeaseLostError` if the lease has been lost. Call it before an irreversible step. */
  assertHeld(): void;
}

const MAX_HEARTBEAT_MS = 60_000;
/** After the caller aborts a wait: how long an attempt already sent may still answer, so that its wait can be withdrawn. */
const ABORTED_ATTEMPT_GRACE_MS = 2000;
/** Longest a withdrawal may take. Past it, the wait lapses by itself. */
const WITHDRAW_TIMEOUT_MS = 3000;
const RETRYABLE_STATUS = new Set([502, 503, 504]);

/** Keys under `path:` name files and directories (docs/design.md, "Path resources"). The service validates them. */
export function pathKey(path: string): string {
  return path.startsWith("path:") ? path : `path:${path}`;
}

export class AlmClient {
  private readonly options: ClientOptions;
  private readonly base: string;
  private readonly fetchFn: FetchFn;
  private readonly retries: number;
  private readonly retryDelayMs: number;
  private readonly rateLimitRetries: number;
  private readonly maxRetryAfterMs: number;
  private readonly nonce: () => string;
  private readonly sleepFn: (ms: number, signal?: AbortSignal) => Promise<void>;

  constructor(options: ClientOptions) {
    this.options = options;
    if (!options.baseUrl) throw new Error("baseUrl is required.");
    if (!options.workspace) throw new Error("workspace is required.");
    // A URL would read these as steps in the path, and the request would go to another route.
    if (isDotName(options.workspace)) throw new Error(`workspace cannot be "${options.workspace}".`);
    if (options.tenant && isDotName(options.tenant)) throw new Error(`tenant cannot be "${options.tenant}".`);
    const root = options.baseUrl.replace(/\/+$/, "");
    this.base = options.tenant
      ? `${root}/v1/tenants/${encodeURIComponent(options.tenant)}/workspaces/${encodeURIComponent(options.workspace)}`
      : `${root}/v1/workspaces/${encodeURIComponent(options.workspace)}`;
    this.fetchFn = options.fetch ?? ((input, init) => fetch(input, init));
    this.retries = options.retries ?? 3;
    this.retryDelayMs = options.retryDelayMs ?? 200;
    this.rateLimitRetries = options.rateLimitRetries ?? 3;
    this.maxRetryAfterMs = options.maxRetryAfterMs ?? 30_000;
    this.nonce = options.newNonce ?? (() => crypto.randomUUID());
    this.sleepFn = options.sleep ?? sleep;
  }

  // ----- Agent operations (agent token) -----

  /** One claim attempt. Conflicts and rank violations come back as results, not exceptions. */
  claim(key: string, options: SingleClaimOptions = {}, signal?: AbortSignal): Promise<ClaimResult> {
    const { nonce, ...rest } = options;
    return this.request<ClaimResult>("POST", "claim", { key, ...rest, nonce: nonce ?? this.nonce() }, signal);
  }

  /**
   * Claims `key`, asking again while it is held until it is granted or `waitMs` is up, and returns the last
   * answer. With `waitMs` every attempt declares a wait, which gives this agent a place in line, and lets others see it and
   * a person be told.
   * The wait is withdrawn on every way out but a grant, which ends it by itself: time up, another refusal,
   * an error, or an abort. A withdrawal that fails is ignored, because the wait then lapses by itself. A grant
   * that arrives after an abort is released, but not a lease that this agent held before. Without `waitMs` this is
   * one `claim`.
   */
  claimAndWait(key: string, options: WaitOptions = {}): Promise<ClaimResult> {
    return this.askUntil((attempt, signal) => this.claim(key, attempt, signal), options);
  }

  /** As `claimAndWait`, for several keys, all or none: every attempt is one `claimBatch`, and there is one wait for them all. */
  claimBatchAndWait(keys: string[], options: WaitOptions = {}): Promise<BatchClaimResult> {
    return this.askUntil((attempt, signal) => this.claimBatch(keys, attempt, signal), options);
  }

  private async askUntil<R extends ClaimResult | BatchClaimResult>(ask: (attempt: SingleClaimOptions, signal?: AbortSignal) => Promise<R>, options: WaitOptions): Promise<R> {
    const { waitMs = 0, pollMs = 2000, pingAfterMs, signal, onNotified, onNotRecorded, onWaiting, nonce, mode, ttlMs, purpose, etaMs } = options;
    const claimOptions = { mode, ttlMs, purpose, etaMs };
    if (waitMs <= 0) return ask({ ...claimOptions, nonce }, signal);

    // Every attempt carries the limit: one that leaves it out goes back to the workspace's setting.
    const wait: WaitAsk = pingAfterMs === undefined ? {} : { pingAfterMs };
    const deadline = Date.now() + waitMs;
    let waitId: string | undefined;
    let notified = false;
    let unrecorded = false;
    const attemptSignal = abortedLater(signal, ABORTED_ATTEMPT_GRACE_MS);
    try {
      for (let attempt = 0; ; attempt++) {
        signal?.throwIfAborted();
        // The first attempt may use a caller-supplied nonce. A conflict is remembered under its nonce,
        // so each later attempt needs a new one.
        const result = await ask({ ...claimOptions, wait, nonce: attempt === 0 ? nonce : undefined }, attemptSignal.signal);
        if (result.status === "granted") {
          waitId = undefined;
          if (signal?.aborted) {
            // Only what this claim newly got: the agent may be working under a lease that it only refreshed. An older
            // service does not say which those are. Then none is released, and a new one lapses by itself.
            const { alreadyHeld } = result;
            const leases = "lease" in result ? [result.lease] : result.leases;
            const until = AbortSignal.timeout(WITHDRAW_TIMEOUT_MS);
            await Promise.all(leases.filter((l) => alreadyHeld && !alreadyHeld.includes(l.id)).map((l) => this.release(l.id, until).catch(() => false)));
          }
          signal?.throwIfAborted();
          return result;
        }
        if (result.status === "conflict" && result.wait && "id" in result.wait) {
          waitId = result.wait.id;
          onWaiting?.(result.wait);
          if (result.wait.notifiedAt !== undefined && !notified) {
            notified = true;
            onNotified?.();
          }
        }
        if (result.status === "conflict" && result.wait && "notRecorded" in result.wait && !unrecorded) {
          unrecorded = true;
          onNotRecorded?.(result.wait.notRecorded);
        }
        signal?.throwIfAborted();
        if (result.status !== "conflict" || Date.now() + pollMs > deadline) return result;
        await this.sleepFn(pollMs, signal);
      }
    } finally {
      attemptSignal.done();
      // Its own time limit, not the caller's signal, which may be why we are leaving.
      if (waitId !== undefined) await this.withdrawWait(waitId, AbortSignal.timeout(WITHDRAW_TIMEOUT_MS)).catch(() => false);
    }
  }

  /**
   * Says that you no longer wait (`POST wait/withdraw`). `waitId` comes from a `conflict`'s `wait`. False if you
   * have no such wait, or no longer. It releases no lease.
   */
  async withdrawWait(waitId: string, signal?: AbortSignal): Promise<boolean> {
    return (await this.request<{ withdrawn: boolean }>("POST", "wait/withdraw", { waitId }, signal)).withdrawn;
  }

  /**
   * Claims several keys at once (`POST claim/batch`, docs/issues/096). Give them in any order: the
   * service sorts them into its acquisition order and grants all or none. A refusal is a result: the
   * first refused key's claim result plus `failedKey` and `order`, with nothing new held.
   */
  claimBatch(keys: string[], options: SingleClaimOptions = {}, signal?: AbortSignal): Promise<BatchClaimResult> {
    const { nonce, ...rest } = options;
    return this.request<BatchClaimResult>("POST", "claim/batch", { keys, ...rest, nonce: nonce ?? this.nonce() }, signal);
  }

  /**
   * The keys in the service's acquisition order (`POST sort`, docs/issues/096), each once with its
   * rank, and the keys that cannot be claimed. Claims nothing. The order is the service's: the client
   * never compares keys itself.
   */
  sortKeys(keys: string[], signal?: AbortSignal): Promise<KeyOrder> {
    return this.request<KeyOrder>("POST", "sort", { keys }, signal);
  }

  /**
   * Refreshes every live lease this agent holds and returns them. `etaMs`: how much longer you expect to need, for all
   * of them. Without it, what you said before stands. So it does if the service cannot use it: the leases are refreshed all
   * the same, and `etaIgnored` on each says why.
   */
  heartbeat(etaMs?: number, signal?: AbortSignal): Promise<RefreshedLease[]> {
    return this.request<RefreshedLease[]>("POST", "heartbeat", etaMs === undefined ? {} : { etaMs }, signal);
  }

  /** Returns false if the lease was not held by this agent (already released, expired, or someone else's). */
  async release(leaseId: string, signal?: AbortSignal): Promise<boolean> {
    return (await this.request<{ released: boolean }>("POST", "release", { leaseId }, signal)).released;
  }

  /**
   * Says that this agent is done for now (`POST sign-off`, docs/issues/148): it stops waiting, and is not shown as gone
   * dark. Its next call brings it back. `holding` if it holds a lease that `releaseLeaseIds` does not name: then nothing
   * changed, and `leases` lists what it holds. Repeating the call is safe.
   */
  signOff(options: { releaseLeaseIds?: string[] } = {}, signal?: AbortSignal): Promise<SignOffResult> {
    return this.request<SignOffResult>("POST", "sign-off", options, signal);
  }

  takeover(options: TakeoverOptions, signal?: AbortSignal): Promise<TakeoverResult> {
    const { nonce, ...rest } = options;
    return this.request<TakeoverResult>("POST", "takeover", { ...rest, nonce: nonce ?? this.nonce() }, signal);
  }

  /**
   * One escalation attempt (`POST escalate`, docs/design.md "Escalation"): asks for the whole
   * workspace for a destructive operation. `pending`, `escalation_conflict` and `rank_violation`
   * come back as results. A pending escalation becomes active by calling this again (a new nonce)
   * once other agents' leases are gone; heartbeat meanwhile. Release its lease to end it.
   */
  escalate(reason: string, options: EscalateOptions = {}, signal?: AbortSignal): Promise<EscalationResult> {
    const { nonce, ...rest } = options;
    return this.request<EscalationResult>("POST", "escalate", { reason, ...rest, nonce: nonce ?? this.nonce() }, signal);
  }

  /**
   * Reports a write that this resource refused (`POST write-refused`, docs/design.md "Refused writes"). Give the token as
   * the writer presented it, or null if it presented none. The service sets the time and says what it found about the
   * token. It is evidence only: no lease changes. A retry with the same `nonce` is recorded once.
   */
  reportRefusedWrite(report: RefusedWriteInput & { nonce?: string }, signal?: AbortSignal): Promise<RefusedWriteReceipt> {
    const { nonce, ...rest } = report;
    return this.request<RefusedWriteReceipt>("POST", "write-refused", { ...rest, nonce: nonce ?? this.nonce() }, signal);
  }

  // ----- Reads (any valid token) -----

  /** Reports of refused writes, newest first (`GET write-refused`). For older ones, pass `nextBefore` as `before`. */
  refusedWrites(options: { before?: number; limit?: number } = {}, signal?: AbortSignal): Promise<RefusedWritePage> {
    const query = Object.entries(options).filter(([, v]) => v !== undefined).map(([k, v]) => `${k}=${encodeURIComponent(String(v))}`).join("&");
    return this.request("GET", query ? `write-refused?${query}` : "write-refused", undefined, signal);
  }

  /**
   * `nextExpiryAt`: when the earliest live lease lapses, on the service clock (absent if none).
   * `escalation`: the live workspace escalation, if any (also among `leases`). `waits`: who said they are
   * waiting, oldest first, each with the leases in its way (`blockedBy`), its `place` in line and an `estimate`. `kept`: what
   * nobody holds but is kept for one of them, and whether others can share it (`KeptKey`). Absent from a service without the feature.
   * `serverTime`: the service clock, to compare the times in the reply with, such as a lease's `etaAt`.
   */
  state(signal?: AbortSignal): Promise<{ serverTime?: number; resources: ResourceSpec[]; leases: Lease[]; waits?: WaitView[]; kept?: KeptKey[]; nextExpiryAt?: number; escalation?: Lease }> {
    return this.request("GET", "state", undefined, signal);
  }

  /**
   * Which agents are active, quiet, dark, unseen or signed off (`GET reachability`, docs/design.md
   * "Reachability"), with each one's last contact and live leases. `agentId` narrows it to one
   * agent. Information only: a dark agent keeps its leases until release, expiry or takeover.
   */
  reachability(agentId?: string, signal?: AbortSignal): Promise<ReachabilityView> {
    return this.request("GET", agentId === undefined ? "reachability" : `reachability?agentId=${encodeURIComponent(agentId)}`, undefined, signal);
  }

  /**
   * The pilot metrics (`GET metrics`, docs/pilot/metrics.md): counts per week and in total for the
   * last `days` UTC days (default 7, at most 90). Needs an admin token, not an agent's.
   */
  metrics(days?: number, signal?: AbortSignal): Promise<MetricsReport> {
    return this.request("GET", days === undefined ? "metrics" : `metrics?days=${encodeURIComponent(String(days))}`, undefined, signal);
  }

  /** Up to 500 events after `sinceSeq`. */
  ledger(sinceSeq = 0, signal?: AbortSignal): Promise<LedgerEvent[]> {
    return this.request("GET", `ledger?since=${encodeURIComponent(String(sinceSeq))}`, undefined, signal);
  }

  /**
   * May a write to `key` go ahead under `fencingToken`? (`POST fence`, docs/design.md "Fencing
   * writes"). The service decides: `valid`, or a refusal with `problem` (`superseded`, `not_held`,
   * `not_covering`), `currentToken` and the matched `lease`. A refusal is a result, not an
   * exception. Read-only, so it sends no nonce; a retry resends the same body.
   */
  fence(key: string, fencingToken: number, signal?: AbortSignal): Promise<FenceValidation> {
    return this.request<FenceValidation>("POST", "fence", { key, fencingToken }, signal);
  }

  /**
   * Records what a gate run (tests and lint) reported for one exact commit (`POST gates`,
   * docs/design.md "Merge check"). Replaces this agent's earlier result for that commit. A
   * workspace with `mergeGate` set to `required` passes the merge check only on a `passed`
   * result for the pull request's head commit. Recording the same result again is harmless.
   */
  recordGate(sha: string, status: GateStatus, detail?: string, signal?: AbortSignal): Promise<GateRecord> {
    return this.request<GateRecord>("POST", "gates", { sha, status, detail }, signal);
  }

  /**
   * A signed grant for a lease this agent holds. `epoch` is what the resource says is its current one. Asking again after a
   * heartbeat renews it. `denied` with `not_owner` means that the lease is over: stop working.
   */
  grant(input: { leaseId: string; resource: string; epoch: string }, signal?: AbortSignal): Promise<GrantResult> {
    return this.request("POST", "grant", input, signal);
  }

  // ----- Admin operations (admin token or operator secret) -----

  defineResource(spec: ResourceSpec, signal?: AbortSignal): Promise<ResourceSpec> {
    return this.request("POST", "resources", spec, signal);
  }

  /** Registers an agent. The reply carries the agent's token, shown once. */
  registerAgent(
    input: { name: string; meta?: Record<string, string>; label?: string },
    signal?: AbortSignal,
  ): Promise<{ id: string; name: string; token: string; tokenId: string }> {
    return this.request("POST", "agents", input, signal);
  }

  /**
   * Defines or replaces the probe for a prefix. The workspace's first probe also issues the probe
   * secret, returned here once as `secret`: give it to the probe endpoint, which signs its answers
   * with it. It is never shown again; `rotateProbeSecret` issues a new one.
   */
  defineProbe(probe: ProbeDefinition, signal?: AbortSignal): Promise<{ probe: ProbeInfo; secret?: string }> {
    return this.request("POST", "probes", probe, signal);
  }

  /** The configured probes (without the secret). */
  listProbes(signal?: AbortSignal): Promise<ProbeInfo[]> {
    return this.request("GET", "probes", undefined, signal);
  }

  /** Removes the probe for exactly this prefix. */
  async removeProbe(prefix: string, signal?: AbortSignal): Promise<boolean> {
    return (await this.request<{ removed: boolean }>("POST", "probes/remove", { prefix }, signal)).removed;
  }

  /** Issues a new probe secret for the workspace, returned once. Every probe endpoint must switch to it. */
  rotateProbeSecret(signal?: AbortSignal): Promise<{ secret: string }> {
    return this.request("POST", "probes/secret", {}, signal);
  }

  /**
   * Defines a resource that checks signed grants (docs/design.md "Signed grants"), or changes its keys. A new one gets a
   * signing key: `secret` is returned here once, and goes into the resource with `target.kid`.
   */
  defineGrantTarget(target: { resource: string; keys: string[]; maxLifeMs?: number }, signal?: AbortSignal): Promise<{ target: GrantTargetInfo; secret?: string }> {
    return this.request("POST", "grant-targets", target, signal);
  }

  /** The resources that check signed grants (without the secrets). */
  listGrantTargets(signal?: AbortSignal): Promise<GrantTargetInfo[]> {
    return this.request("GET", "grant-targets", undefined, signal);
  }

  /** Stops issuing grants for this resource. Those already issued stay good until they expire. */
  async removeGrantTarget(resource: string, signal?: AbortSignal): Promise<boolean> {
    return (await this.request<{ removed: boolean }>("POST", "grant-targets/remove", { resource }, signal)).removed;
  }

  /** Issues the resource's next signing key, returned once. Give it to the resource, then call `activateGrantKey`. */
  issueGrantKey(resource: string, signal?: AbortSignal): Promise<{ target: GrantTargetInfo; kid: string; secret: string }> {
    return this.request("POST", "grant-targets/key", { resource }, signal);
  }

  /** Signs with that key from now on. The resource can drop the old one after `oldGrantsEndBy`. */
  activateGrantKey(resource: string, kid: string, signal?: AbortSignal): Promise<{ target: GrantTargetInfo; oldGrantsEndBy?: number }> {
    return this.request("POST", "grant-targets/key/activate", { resource, kid }, signal);
  }

  /** Revokes one token, or an agent (all its tokens and leases). */
  revoke(target: { tokenId: string } | { agentId: string }, signal?: AbortSignal): Promise<unknown> {
    return this.request("POST", "revoke", target, signal);
  }

  // ----- withLease -----

  /**
   * Claims `key`, runs `fn` while heartbeating in the background, then releases in `finally`.
   *
   * - If the resource is held and `waitMs` is 0, rejects with `LeaseDeniedError` at once. With
   *   `waitMs`, waits as `claimAndWait` does, and rejects with it if the time is up.
   * - `fn` gets the fencing token and a signal that aborts if the lease is lost. If the lease is
   *   lost, `withLease` rejects with `LeaseLostError` even when `fn` returned normally, because
   *   what `fn` did may no longer be protected.
   * - If `fn` throws, that error is thrown (after the release). A failed release is only
   *   reported when `fn` itself succeeded.
   */
  async withLease<T>(key: string, fn: (handle: LeaseHandle) => Promise<T> | T, options: WithLeaseOptions = {}): Promise<T> {
    return this.hold(await this.acquire(key, options), fn, options);
  }

  /**
   * Escalates (see `escalate`), runs `fn` once the escalation is active, heartbeating in the
   * background, then releases it in `finally`. Hold no other lease when calling it.
   *
   * - While pending it heartbeats and asks again every `pollMs`, for up to `waitMs`. Giving up
   *   (time up, or the signal aborts) releases the pending escalation and rejects with
   *   `EscalationDeniedError` (or the abort reason).
   * - `fn` gets the escalation's fencing token, valid for writes to every key while it is active,
   *   and a signal that aborts if it is lost. Loss and errors behave as in `withLease`.
   */
  async withEscalation<T>(reason: string, fn: (handle: LeaseHandle) => Promise<T> | T, options: WithEscalationOptions = {}): Promise<T> {
    return this.hold(await this.acquireEscalation(reason, options), fn, options);
  }

  private async acquireEscalation(reason: string, options: WithEscalationOptions): Promise<Lease> {
    const { waitMs = 0, pollMs = 2000, signal, ttlMs, etaMs, nonce } = options;
    const deadline = Date.now() + waitMs;
    let pending: Lease | undefined;
    let lastBeat = Date.now();
    try {
      for (let attempt = 0; ; attempt++) {
        // A pending result is remembered under its nonce, so each later attempt needs a new one.
        const result = await this.escalate(reason, { ttlMs, etaMs, nonce: attempt === 0 ? nonce : undefined }, signal);
        if (result.status === "granted") return result.lease;
        pending = result.status === "pending" ? result.lease : undefined;
        const waitable = result.status === "pending" || result.status === "escalation_conflict";
        if (!waitable || Date.now() + pollMs > deadline) {
          if (pending) await this.release(pending.id).catch(() => false);
          pending = undefined;
          throw new EscalationDeniedError(result);
        }
        // Keep the pending escalation alive while waiting: asking again does not refresh it.
        if (pending && Date.now() - lastBeat >= Math.min(MAX_HEARTBEAT_MS, pending.ttlMs / 3)) {
          await this.heartbeat(undefined, signal);
          lastBeat = Date.now();
        }
        await this.sleepFn(pollMs, signal);
      }
    } catch (error) {
      // Aborted or failed while pending: give the workspace back rather than leave it blocked.
      if (pending) await this.release(pending.id).catch(() => false);
      throw error;
    }
  }

  private async hold<T>(lease: Lease, fn: (handle: LeaseHandle) => Promise<T> | T, options: HoldOptions): Promise<T> {
    const lost = new AbortController();
    let lostError: LeaseLostError | undefined;
    let stopped = false;
    let lastGood = Date.now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let inflight: Promise<void> = Promise.resolve();

    const markLost = (reason: string, cause?: unknown) => {
      if (lostError || stopped) return;
      lostError = new LeaseLostError(lease, reason, { cause });
      lost.abort(lostError);
    };
    const onCallerAbort = () => markLost("aborted by caller", options.signal?.reason);
    if (options.signal?.aborted) onCallerAbort();
    else options.signal?.addEventListener("abort", onCallerAbort, { once: true });

    const intervalMs = options.heartbeatIntervalMs ?? Math.max(1, Math.min(MAX_HEARTBEAT_MS, Math.floor(lease.ttlMs / 3)));
    // The service's TTL runs from its last heartbeat, which we can only bound by our own clock.
    // This is a local give-up rule for stopping work, never an authority: the service decides.
    const giveUpAfterMs = lease.ttlMs;

    const beat = async () => {
      try {
        const held = await this.heartbeat(undefined, lost.signal);
        if (stopped) return;
        if (held.some((l) => l.id === lease.id)) lastGood = Date.now();
        else markLost("the service no longer lists this lease (expired, taken over or revoked)");
      } catch (error) {
        if (stopped || lostError) return;
        options.onHeartbeatError?.(error);
        // A definite refusal (revoked token, bad request) will not fix itself. A 429 is not a refusal
        // about the lease: it only means "later", so it is judged by the TTL rule like a network error.
        if (error instanceof AlmError && !(error instanceof RateLimitedError) && error.status >= 400 && error.status < 500) markLost(`heartbeat refused: ${error.code}`, error);
        else if (Date.now() - lastGood >= giveUpAfterMs) markLost("heartbeats failed for longer than the lease TTL", error);
      }
    };
    const schedule = () => {
      timer = setTimeout(() => {
        inflight = beat().finally(() => {
          if (!stopped && !lostError) schedule();
        });
      }, intervalMs);
    };
    schedule();

    const handle: LeaseHandle = {
      lease,
      fencingToken: lease.fencingToken,
      signal: lost.signal,
      assertHeld() {
        if (lostError) throw lostError;
      },
    };

    let result: T | undefined;
    let failure: { error: unknown } | undefined;
    try {
      result = await fn(handle);
    } catch (error) {
      failure = { error };
    } finally {
      stopped = true;
      if (timer !== undefined) clearTimeout(timer);
      options.signal?.removeEventListener("abort", onCallerAbort);
    }

    // Let an in-flight heartbeat settle first, so it cannot land after the release.
    lost.abort(); // no-op if already aborted; cancels a pending heartbeat request
    await inflight;
    let releaseError: { error: unknown } | undefined;
    try {
      await this.release(lease.id);
    } catch (error) {
      releaseError = { error };
    }

    if (lostError) throw failure ? new LeaseLostError(lease, lostError.reason, { cause: failure.error }) : lostError;
    if (failure) throw failure.error;
    if (releaseError) throw releaseError.error;
    return result as T;
  }

  private async acquire(key: string, options: WithLeaseOptions): Promise<Lease> {
    const result = await this.claimAndWait(key, options);
    if (result.status === "granted") return result.lease;
    throw new LeaseDeniedError(result);
  }

  // ----- HTTP -----

  private async request<T>(method: "GET" | "POST", path: string, body: unknown, signal?: AbortSignal): Promise<T> {
    const headers: Record<string, string> = { accept: "application/json" };
    if (this.options.token) headers.authorization = `Bearer ${this.options.token}`;
    if (body !== undefined) headers["content-type"] = "application/json";
    const init: RequestInit = { method, headers, signal };
    if (body !== undefined) init.body = JSON.stringify(body);

    let lastError: unknown;
    let netAttempt = 0;
    let limitedAttempt = 0;
    for (;;) {
      if (netAttempt > 0) await this.sleepFn(this.retryDelayMs * 2 ** (netAttempt - 1), signal);
      let res: Response;
      try {
        res = await this.fetchFn(`${this.base}/${path}`, init);
      } catch (error) {
        if (signal?.aborted) throw error;
        lastError = error;
        if (++netAttempt > this.retries) break;
        continue;
      }
      if (RETRYABLE_STATUS.has(res.status) && netAttempt < this.retries) {
        lastError = new AlmError(res.status, "unavailable", `HTTP ${res.status}`);
        await res.body?.cancel();
        netAttempt++;
        continue;
      }
      if (res.ok) return this.parse<T>(res);
      const error = await this.toError(res);
      if (error instanceof RateLimitedError && limitedAttempt < this.rateLimitRetries) {
        limitedAttempt++;
        // The same init, so the same body and nonce: the service answers a repeat, never acts twice.
        await this.sleepFn(Math.min(this.maxRetryAfterMs, Math.max(0, error.retryAfterMs ?? 1000)), signal);
        continue;
      }
      throw error;
    }
    if (lastError instanceof AlmError) throw lastError;
    throw new AlmNetworkError(`Request to ${path} failed after ${this.retries + 1} attempts.`, { cause: lastError });
  }

  private async parse<T>(res: Response): Promise<T> {
    const text = await res.text();
    return (text ? safeJson(text) : undefined) as T;
  }

  /** Builds the typed error for a non-2xx reply. */
  private async toError(res: Response): Promise<AlmError> {
    const data = safeJson(await res.text());
    const err = (data && typeof data === "object" ? data : {}) as { error?: unknown; message?: unknown; field?: unknown; scope?: unknown; retryAfterMs?: unknown };
    const code = typeof err.error === "string" ? err.error : "http_error";
    const text = typeof err.message === "string" ? err.message : `HTTP ${res.status}`;
    if (res.status === 429) {
      const header = Number(res.headers.get("retry-after"));
      const retryAfterMs =
        typeof err.retryAfterMs === "number" && Number.isFinite(err.retryAfterMs) ? err.retryAfterMs : Number.isFinite(header) && res.headers.has("retry-after") ? header * 1000 : undefined;
      return new RateLimitedError(text, typeof err.scope === "string" ? err.scope : undefined, retryAfterMs);
    }
    if (res.status === 400 && code === "invalid_input") return new InvalidInputError(typeof err.field === "string" ? err.field : undefined, text);
    if (res.status === 413) return new PayloadTooLargeError(text);
    return new AlmError(res.status, code, text);
  }
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** A signal that aborts `ms` after `signal` does, for the same reason. Call `done` when nothing uses it any more. */
function abortedLater(signal: AbortSignal | undefined, ms: number): { signal: AbortSignal; done(): void } {
  const later = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const start = () => {
    timer = setTimeout(() => later.abort(signal!.reason), ms);
  };
  if (signal?.aborted) start();
  else signal?.addEventListener("abort", start, { once: true });
  return {
    signal: later.signal,
    done() {
      if (timer !== undefined) clearTimeout(timer);
      signal?.removeEventListener("abort", start);
    },
  };
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      if (timer !== undefined) clearTimeout(timer);
      reject(signal!.reason);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
