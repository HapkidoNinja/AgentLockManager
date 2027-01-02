// Core domain types for the coordination engine.
//
// The engine is plain TypeScript with no Cloudflare dependency, so its rules can be
// tested directly. The Durable Object (src/do/coordinator.ts) supplies a Store backed
// by SQLite and calls the engine inside a single storage transaction.

export type LeaseMode = "exclusive" | "shared";

/**
 * A named shared resource. Rank fixes the global acquisition order.
 * Keys under `path:` are path resources (src/core/paths.ts): they need no definition,
 * overlap by prefix and glob, and all share the rank `EngineConfig.pathRank`.
 */
export interface ResourceSpec {
  key: string;
  /** Lower ranks are acquired first. Equal ranks are ordered by key (path keys segment by segment). */
  rank: number;
  /** Modes this resource accepts. Defaults to both. */
  modes?: LeaseMode[];
  description?: string;
}

export interface Agent {
  id: string;
  name: string;
  meta?: Record<string, string>;
  registeredAt: number;
  /** Set when an admin revokes the agent. A revoked agent can no longer claim or take over. */
  revokedAt?: number;
}

/** A workspace credential. "admin" manages the workspace; "agent" acts as exactly one agent. */
export type TokenRole = "admin" | "agent";

/** A stored credential. Only the SHA-256 hash of the secret is kept, never the secret itself. */
export interface TokenRecord {
  /** Public identifier, used to list and revoke the token without knowing its secret. */
  id: string;
  /** Hex SHA-256 of the bearer secret. */
  hash: string;
  role: TokenRole;
  /** The agent this token acts as. Present exactly when role is "agent". */
  agentId?: string;
  label?: string;
  createdAt: number;
  /**
   * When the token stops working, in service-clock milliseconds. Absent on tokens issued before
   * expiry existed and on admin tokens issued without one: those never expire. An expired token
   * is refused exactly like a revoked one.
   */
  expiresAt?: number;
  revokedAt?: number;
}

/** What callers may see about a token: everything except its hash. */
export type TokenInfo = Omit<TokenRecord, "hash">;

export interface Lease {
  id: string;
  key: string;
  agentId: string;
  mode: LeaseMode;
  rank: number;
  /** Monotonic across the workspace. A stale holder's token is always lower. */
  fencingToken: number;
  /** Stamped by the service at the moment of the grant, never by the client. */
  grantedAt: number;
  /** Updated by heartbeats. The single clock for liveness. */
  heartbeatAt: number;
  /** Hard expiry: a lease with no heartbeat for this long is reclaimed. */
  ttlMs: number;
  /**
   * When the holder expects to be done, by its own estimate (docs/design.md "Finish times"). Stamped by the service from
   * the duration the holder gave. For waiters only: nothing that decides a lease reads it.
   */
  etaAt?: number;
  /** What the holder is doing. On an escalation lease, its required reason. */
  purpose?: string;
  /** Present only on the workspace escalation lease (issue 017, key `ESCALATION_KEY`). */
  escalation?: EscalationInfo;
}

/**
 * The workspace escalation (issue 017): one exclusive hold over the whole workspace, for a
 * destructive operation.
 *  - pending: requested, waiting for other agents' leases to drain. Agents that hold nothing
 *    may not start; agents that hold leases may finish. Its fencing token is 0 (none yet).
 *  - active: no other agent holds a live lease. Every other claim and takeover is refused, the
 *    merge check blocks every other agent's change, and its fencing token covers every key.
 */
export type EscalationState = "pending" | "active";

export interface EscalationInfo {
  state: EscalationState;
  /** Service time of the first request. `grantedAt` is when it became active (or the request, while pending). */
  requestedAt: number;
}

/** The reserved key of the workspace escalation lease. No resource definition or claim may use it. */
export const ESCALATION_KEY = "alm:escalation";
/** The escalation sorts before every resource: it is acquired first, so only by an agent holding nothing. */
export const ESCALATION_RANK = Number.MIN_SAFE_INTEGER;

/** Another agent's live lease, as conflict and escalation results show it. Its durations are as of the reply. */
export interface LeaseHolder extends Pick<Lease, "agentId" | "key" | "mode" | "etaAt" | "heartbeatAt"> {
  /** How long ago the lease was granted. Claiming the key again is a new grant. */
  heldMs: number;
  /** How much longer the holder expects to need: `etaAt`, counted from the reply. Negative: it is overdue. Absent: it gave no estimate. */
  etaInMs?: number;
}

/** In a claim, heartbeat or escalation: how much longer the agent expects to need (docs/design.md "Finish times"). */
export interface EtaAsk {
  etaMs?: number;
  /** A time, which only the service may set (invariant 6): refused, or in a heartbeat ignored. */
  etaAt?: never;
}

/** A lease in the reply to a heartbeat. */
export interface RefreshedLease extends Lease {
  /**
   * The heartbeat's estimate could not be used: `field` says which part and `message` why. The lease was refreshed all the
   * same, and `etaAt` is what it was. Only in that reply, on every lease in it; never stored.
   */
  etaIgnored?: { field: string; message: string };
}

/** The ledger's closed vocabulary. Anything else is rejected. */
export const LEDGER_EVENTS = [
  "agent_registered",
  "resource_defined",
  "claim_granted",
  "claim_denied",
  "upgrade",
  "heartbeat",
  "release",
  "expire",
  "takeover",
  "takeover_denied",
  "token_issued",
  "token_revoked",
  "agent_revoked",
  "settings_changed",
  // Retention (docs/issues/020): one summary row for each prune run that deleted ledger rows.
  "ledger_pruned",
  // Server-side probes (docs/issues/016). The secret itself is never written to the ledger.
  "probe_defined",
  "probe_removed",
  "probe_secret_issued",
  "gate_result",
  // Pilot metrics (docs/issues/087): a merge check verdict for a commit, written when it first changes.
  "merge_check",
  // Workspace escalation (docs/issues/017). Its end also has the usual `release` or `expire` row first.
  "escalation_requested",
  "escalation_granted",
  "escalation_denied",
  "escalation_ended",
  // Reachability (docs/issues/019): one row per transition, never per tick. Information only.
  "agent_dark",
  "agent_back",
  "agent_signed_off", // the agent said that it is done for now (docs/issues/148); its return is an `agent_back`
  // Point-in-time restore (docs/issues/078): the first row after the restored ones.
  "workspace_restored",
  // Signed grants (docs/design.md "Signed grants"). Neither a grant nor a signing secret is ever written to the ledger.
  "grant_target_defined",
  "grant_target_removed",
  "grant_key_issued",
  "grant_key_activated",
  "grant_issued",
  "grant_denied",
  // Waiting agents (docs/design.md "Waiting agents"). Information only. An address is named by its kind and host, never its URL.
  "wait_started",
  "wait_ended",
  "notice_opened",
  "notice_joined",
  "notice_delivered",
  "notice_failed",
  "notice_closed",
  "notice_address_set",
  "notice_address_removed",
  // Approvals (docs/design.md "Approvals"). The row's own number is the version of the change.
  "approval_required",
  "approval_given",
  "approval_frozen",
  "approval_cancelled",
  "approval_not_required",
  // How long the rows above are kept (docs/design.md "Retention"): a change of their limits, and a run that deleted some.
  "approval_limits_changed",
  "approval_rows_pruned",
] as const;
export type LedgerEventName = (typeof LEDGER_EVENTS)[number];

/**
 * Who acted, on a ledger row (docs/issues/056). Derived by the service from the authenticated
 * credential, never from a request body. It holds stable ids only: never a secret or its hash.
 * `label` is the free text the token was issued with (data, like every label), copied when the
 * row is written, so the row still names a token after it is revoked.
 * `tenantId` (docs/issues/049) is the tenant that owns the workspace the row is in. The service sets it from
 * the workspace's own binding, so it cannot be named by a request. Rows written before tenants have none:
 * they belong to the default tenant.
 */
export type Actor =
  | { role: "operator"; tenantId?: string }
  | { role: "open"; tenantId?: string }
  | { role: "tenant_admin"; tenantId: string }
  | { role: "admin"; tokenId: string; label?: string; tenantId?: string }
  | { role: "agent"; tokenId: string; agentId: string; label?: string; tenantId?: string };

/** What has to stay true for an approval (docs/design.md "Approvals"). Text for people: the service does not check it. */
export interface Condition {
  id: string;
  description: string;
}

/** On `approval_*` rows: what the change was about. The row's `seq` is its version, and its `detail` the reason. */
export interface ApprovalChange {
  /** The version before it. Absent when the key was not marked. */
  previous?: number;
  release?: string;
  /** Of the approval that is given. */
  conditions?: Condition[];
  /** On `approval_frozen`: ids of the conditions that are said to be no longer true. */
  broken?: string[];
  /** The versions of the freezes that it lifts, as the request named them. */
  lifts?: number[];
  /** The version of the approval that it ends. */
  ended?: number;
}

export interface LedgerEvent {
  seq?: number;
  ts: number;
  event: LedgerEventName;
  agentId?: string;
  key?: string;
  /**
   * Shared or exclusive (docs/issues/128): the lease's mode on `claim_granted`, `upgrade` (the new one),
   * `takeover`, `release` and `expire`, and the mode asked for on `claim_denied`. Absent on other rows
   * and on rows written before this field, where it is unknown and must not be guessed.
   */
  mode?: LeaseMode;
  leaseId?: string;
  fencingToken?: number;
  /** On `takeover`: the lease it ended. The row's own `leaseId` and `fencingToken` name the new one. */
  previous?: { leaseId: string; fencingToken: number };
  detail?: string;
  /**
   * The credential that caused the row, on administrative actions (token, agent, resource,
   * probe and settings changes) and gate results. Absent on rows the service writes itself
   * (expiry, retention) and on rows for agents' own claims, heartbeats and releases, whose
   * `agentId` already names the agent.
   */
  actor?: Actor;
  /** On `takeover` and probe-related `takeover_denied` rows: how "the resource is free" was established. */
  probe?: ProbeEvidence;
  /** On `wait_*` rows, `notice_opened` and `notice_joined`: the wait. */
  waitId?: string;
  /** On `notice_*` rows about one notice, and on the `wait_ended` row of a wait that was in one. */
  noticeId?: string;
  /** On `approval_*` rows. */
  approval?: ApprovalChange;
}

export type ClaimResult =
  /**
   * `alreadyHeld` is there only if the claim declared a wait: the ids of the leases in this reply that the agent held
   * before and that the claim only refreshed. An agent that gives up releases the others.
   */
  | { status: "granted"; lease: Lease; alreadyHeld?: string[] }
  /**
   * `key` is the holder's key, which differs from the requested key when paths overlap. `wait` is there only if the
   * claim declared a wait (docs/design.md "Waiting agents"). For a batch claim it is one wait for all of its keys.
   * `ahead`: the waiting agents that go first, longest wait first, if there are any. With no `holders`, nobody has the key:
   * it is kept for them. The list stops at 20, and `moreAhead` counts the rest.
   */
  | { status: "conflict"; holders: LeaseHolder[]; ahead?: WaitAhead[]; moreAhead?: number; wait?: WaitReply }
  /**
   * A shared-to-exclusive upgrade of a lease the agent holds that cannot be granted at once.
   * The shared lease is kept. Release it, then claim exclusive (docs/design.md, invariant 2).
   */
  | { status: "upgrade_conflict"; key: string; holders: LeaseHolder[] }
  /**
   * `message` says which key should have come first, or that the two keys overlap and cannot be
   * held together (issue 096). Set by this service; written from keys only, never from agent text.
   */
  | { status: "rank_violation"; requested: { key: string; rank: number }; highestHeld: { key: string; rank: number }; message?: string }
  | { status: "unknown_resource"; key: string }
  | { status: "invalid_key"; key: string; reason: string }
  | { status: "unknown_agent"; agentId: string }
  | { status: "mode_not_allowed"; key: string; mode: LeaseMode }
  /**
   * A workspace escalation (issue 017) refuses the claim: it is active and someone else's, or it is
   * pending and the claimant holds no live lease (only agents already holding leases may go on, so
   * they can finish and drain). `escalation` is its lease. Retry after it ends.
   */
  | { status: "escalated"; escalation: Lease };

/** A resource that checks signed grants (docs/design.md "Signed grants"), without its secrets. */
export interface GrantTargetInfo {
  /** The name the resource knows itself by. */
  resource: string;
  /** What its grants name as the workspace. The resource must be set up with the same. */
  workspace: string;
  /** The exact keys it protects. */
  keys: string[];
  /** The longest life of a grant. A grant never outlives its lease. */
  maxLifeMs: number;
  definedAt: number;
  /** The key that signs. */
  kid: string;
  /** A key that was issued and does not sign yet. */
  nextKid?: string;
}

/** The reply to a grant request. A `not_owner` agent must stop: its lease was released, taken over or revoked, or has lapsed. */
export type GrantResult =
  | { status: "granted"; grant: string; fencingToken: number; issuedAt: number; expiresAt: number }
  | { status: "denied"; reason: "not_owner" | "shared_lease" | "unknown_target" | "key_not_covered" };

/**
 * The reply to a batch claim (issue 096): every key granted, or none.
 *  - `granted`: one lease per key, in acquisition order, each with its own fencing token.
 *  - A refusal: the single-claim result for the first key that was refused, in acquisition order,
 *    plus `failedKey` (that key, as given) and `order` (the batch's claimable keys, as given, in
 *    acquisition order). Keys that cannot be claimed at all (unknown or malformed) are refused
 *    before any other. Nothing new is held, and leases the agent already held are unchanged.
 */
export type BatchClaimResult =
  | { status: "granted"; leases: Lease[]; alreadyHeld?: string[] }
  | { status: "unknown_agent"; agentId: string }
  | (Exclude<ClaimResult, { status: "granted" | "unknown_agent" }> & { failedKey: string; order: string[] });

/**
 * Keys in acquisition order (issue 096), as the ranked check compares them: by rank, then path
 * keys segment by segment under the workspace's path case. Keys are returned as given, once each.
 * `invalid` lists keys that cannot be claimed (unknown resources, malformed or reserved keys).
 */
export interface KeyOrder {
  order: { key: string; rank: number }[];
  invalid: { key: string; status: "unknown_resource" | "invalid_key"; reason?: string }[];
}

/** The reply to `escalate` (issue 017). */
export type EscalationResult =
  /** Active: no other agent holds a live lease. `lease.fencingToken` covers every key until it ends. */
  | { status: "granted"; lease: Lease }
  /**
   * Requested, waiting for these leases of other agents to drain. New claims by agents holding
   * nothing are refused meanwhile. Heartbeat to keep it, and call escalate again (a new nonce)
   * to become active once they are gone. Release it to give up.
   */
  | { status: "pending"; lease: Lease; waitingOn: LeaseHolder[] }
  /** Another agent's escalation is live. Escalations are never queued: retry after it ends. */
  | { status: "escalation_conflict"; escalation: Lease }
  /** The agent holds live leases. The escalation is first in the order: release them first. */
  | { status: "rank_violation"; requested: { key: string; rank: number }; highestHeld: { key: string; rank: number } }
  | { status: "unknown_agent"; agentId: string };

export type TakeoverResult =
  /** `probe` says whether the service's probes confirmed the resource free, or the client asserted it. */
  | { status: "granted"; lease: Lease; previousHolder: string; probe: ProbeEvidence }
  /** `escalation_lease`: the workspace escalation cannot be taken over; it lapses after its short TTL. */
  | { status: "denied"; reason: "heartbeat_fresh" | "no_such_lease" | "unknown_agent" | "escalation_lease" }
  /** A workspace escalation refuses it, by the same rule as a claim (issue 017). */
  | { status: "denied"; reason: "escalated"; escalation: Lease }
  /** No probe is configured for the key, and the taker did not assert `probeConfirmedFree`. */
  | { status: "denied"; reason: "probe_not_confirmed"; probe: Extract<ProbeEvidence, { source: "client" }> }
  /**
   * A probe is configured for the key and the service called it: `probe_busy` when a probe said the
   * resource is in use, `probe_failed` when one gave no usable answer. The client's assertion does not count.
   */
  | { status: "denied"; reason: "probe_busy" | "probe_failed"; probe: Extract<ProbeEvidence, { source: "server" }> }
  /** The taker holds a live lease that does not lie wholly before the one it asked for (ranked acquisition). */
  | { status: "denied"; reason: "rank_violation"; requested: { key: string; rank: number }; highestHeld: { key: string; rank: number } };

/**
 * A proposed change to files, such as a pull request, checked against live path leases
 * (CoordinationEngine.checkChange). Read-only: checking claims nothing.
 */
export interface ChangeCheckRequest {
  /** The agent the change claims to belong to. Its own leases never block it. */
  agentId?: string;
  /**
   * Who authored the change in an outside system, as that system authenticated it. If the
   * agent's `meta` has an entry for the provider (for example `meta.github`), the login must
   * match it, case-insensitively, or the change is not treated as the agent's.
   */
  identity?: { provider: string; login: string };
  /** Repository-relative file paths, read literally (a `*` in a file name is not a glob). */
  paths: string[];
  /** Fencing tokens the change declares: the key of each lease and its token. */
  fences?: { key: string; fencingToken: number }[];
  /** The exact commit the change would merge, for the gate (issue 018). */
  headSha?: string;
}

/**
 * How the change's claimed agent was resolved.
 *  - none: the change names no agent.
 *  - recognised: an active agent, matching the identity if its meta names one.
 *  - unknown_agent: no active agent has that id.
 *  - identity_mismatch: the agent is bound to a different login for that provider (or, when the
 *    workspace requires a GitHub binding, the change has no GitHub author to check it against).
 *  - unbound: the workspace requires a GitHub binding (`requireGithubBinding`, issue 077) and the
 *    agent has no `meta.github`.
 * Only a recognised agent's own leases are exempt.
 */
export type ChangeActorStatus = "none" | "recognised" | "unknown_agent" | "identity_mismatch" | "unbound";

/** A live lease held by another agent that covers some of the changed paths. */
export interface ChangeHolder {
  lease: Pick<Lease, "id" | "key" | "agentId" | "mode" | "fencingToken" | "grantedAt" | "heartbeatAt" | "etaAt" | "purpose">;
  /** The holder's registered name (text written by an admin or agent: data). */
  agentName?: string;
  /** The changed paths this lease covers, in input order. */
  paths: string[];
}

/** Why a declared token is refused (docs/issues/129), from ALM's own record of it. Each is an outcome of its own. */
export type FenceProblem =
  /** The change names no recognised agent, so it cannot hold a lease. */
  | "no_agent"
  /** ALM has no record of this token: it was never issued, or its history is gone. */
  | "no_record"
  /** It was issued to another agent. */
  | "not_yours"
  /** It was issued to this agent, for another key. */
  | "wrong_key"
  /** Its lease expired. */
  | "expired"
  /** Its lease ended because the agent's credentials were revoked. */
  | "revoked"
  /** Its lease ended because the workspace was restored to an earlier moment. */
  | "restored"
  /** Its lease was taken over, or claimed again while held, which gave it a newer token. */
  | "superseded"
  /** Released by the agent, but another agent was granted a changed file it covers since (`later`). */
  | "needs_revalidation"
  /** Released by the agent, or its end was never recorded, and ALM cannot show everything that happened since. */
  | "history_incomplete";

export interface FenceCheck {
  key: string;
  fencingToken: number;
  valid: boolean;
  problem?: FenceProblem;
  /** The newest live token on the key, when one exists and differs. On `superseded`, else the token that replaced this one. */
  currentToken?: number;
  /** On a valid token: the agent has released its lease, and nothing since stands in the way. */
  released?: true;
  /** On `needs_revalidation`: other agents' newest grants since that could write, and the changed files they and this key cover. */
  later?: { key: string; agentId: string; fencingToken: number; paths: string[] }[];
  /**
   * Set when this token's key covers changed files that the token itself cannot: a shared lease covers reading, not
   * changing, and a token of unknown mode is not known to be exclusive. Those files need another token (`needsToken`).
   */
  readOnly?: { mode: "shared" | "unknown"; paths: string[] };
}

/**
 * A changed file the change's own agent has leased, by ALM's records, and that no passing declared token covers
 * (docs/issues/129). The change fails until one does.
 */
export interface NeedsToken {
  path: string;
  /**
   *  - missing: no declared token's key covers it.
   *  - refused: one does, and it does not pass.
   *  - read_only: one does and passes, but its lease was shared, or its mode is unknown.
   */
  reason: "missing" | "refused" | "read_only";
  /** A token of this agent that would pass and cover the file, if there is one. Without it, the agent must claim the file again. */
  use?: { key: string; fencingToken: number };
}

/** What became of a token (CoordinationEngine.tokenHistory, docs/issues/129). */
export type TokenHistory =
  /** Never issued, or its history is gone. */
  | { status: "no_record"; fencingToken: number }
  | {
      /**
       * `live`: its lease's current token. `released`: by the agent itself. `expired`: also a lease past its TTL
       * that no sweep has removed yet. `superseded`: by a re-claim or a takeover. `unrecorded`: over, but nothing
       * says how (a takeover from before issue 128).
       */
      status: "live" | "released" | "expired" | "revoked" | "restored" | "superseded" | "unrecorded";
      fencingToken: number;
      /** The key as it was claimed. */
      key: string;
      agentId: string;
      leaseId: string;
      /** Absent: unknown (docs/issues/128). */
      mode?: LeaseMode;
      /** Absent when the row of the grant was gone before the history was built. */
      grantedAt?: number;
      endedAt?: number;
      supersededBy?: number;
    };

/**
 * The answer to CoordinationEngine.fence: may a write to `key` go ahead under `fencingToken`?
 * Valid when a live lease with that token covers all of `key` (invariant 5).
 */
export interface FenceValidation {
  /** The key being written. */
  key: string;
  fencingToken: number;
  valid: boolean;
  /**
   * The live lease that has this token, if any: its key (which may be a covering path key),
   * holder and token. Compare `agentId` with the writer's own to tell its token from another agent's.
   */
  lease?: Pick<Lease, "id" | "key" | "agentId" | "mode" | "fencingToken">;
  /**
   * Why the token is refused:
   *  - not_covering: a live lease has this token, but it covers only part of `key`.
   *  - superseded: a newer token is live on a lease overlapping `key` (takeover, re-grant, or a new claim after expiry).
   *  - not_held: no live lease overlapping `key` has this token (released or expired).
   */
  problem?: "not_covering" | "superseded" | "not_held";
  /** The newest live token among leases overlapping `key`, when the token is refused and that one differs. */
  currentToken?: number;
}

export interface ChangeCheckResult {
  /**
   * True when no other agent's live lease covers a changed path, every declared fence is valid, every
   * changed path the change's own agent leased has a passing fence, and, if the workspace's `mergeGate` is `required`, the gate for `headSha` passed.
   * Never true with `buildingHistory`.
   */
  ok: boolean;
  /** Service time of the check. */
  checkedAt: number;
  actor: { status: ChangeActorStatus; agentId?: string; agentName?: string };
  /** Other agents' live leases covering changed paths, in acquisition order. */
  blocking: ChangeHolder[];
  /** Changed paths covered by the actor's own live leases. */
  ownPaths: number;
  /** Changed paths no live lease covers. */
  unleasedPaths: number;
  fences: FenceCheck[];
  /** Changed paths that need a passing token, in input order. Absent when none does. */
  needsToken?: NeedsToken[];
  /**
   * The change names a recognised agent, and the token history that says what it leased is not complete yet
   * (docs/issues/129). The change fails until it is. `fences` is then empty and `needsToken` absent: neither can be judged.
   */
  buildingHistory?: true;
  /** The green gate for `headSha` (issue 018). Absent when the request gave no `headSha`. */
  gate?: GateCheck;
  /** The live workspace escalation (issue 017), if any. Absent when there is none. */
  escalation?: ChangeEscalation;
}

/**
 * A live workspace escalation, as the merge check sees it (issue 017). An active escalation held
 * by another agent blocks every change (`blocks`). A pending one is shown but blocks nothing:
 * a holder may need its change merged to finish and release, which is what the escalation waits for.
 */
export interface ChangeEscalation {
  lease: Pick<Lease, "id" | "agentId" | "fencingToken" | "grantedAt" | "heartbeatAt" | "etaAt" | "purpose"> & { state: EscalationState; requestedAt: number };
  agentName?: string;
  /** Held by the change's own recognised agent. */
  own: boolean;
  /** True when it is active and not the change's own: the change may not merge. */
  blocks: boolean;
}

/** What a gate run reported for a commit: tests and lint still running, all passed, or something failed. */
export const GATE_STATUSES = ["pending", "passed", "failed"] as const;
export type GateStatus = (typeof GATE_STATUSES)[number];

/** A gate result recorded for one commit by one agent (issue 018). One per (sha, agentId): a new one replaces it. */
export interface GateRecord {
  /** The full commit SHA, lowercase hex. */
  sha: string;
  /** The agent that recorded it, from its token. */
  agentId: string;
  status: GateStatus;
  /** Service time. */
  recordedAt: number;
  /** Optional one-line note, such as a CI run link (text written by an agent: data). */
  detail?: string;
}

/** Why a resource says it refused a write (docs/issues/130). A closed list: a report has no free text. */
export const REFUSAL_REASONS = ["missing_token", "expired_lease", "stale_token", "conflicting_exclusive_lease", "other"] as const;
export type RefusalReason = (typeof REFUSAL_REASONS)[number];

/**
 * What ALM's records say about the token of a refused write, for that key, when the report arrived. The words are
 * TokenHistory's, except:
 *  - `valid`: a live lease with it covers the key, so ALM's records contradict a refusal for a bad token.
 *  - `not_covering`: live, but its lease covers only part of the key. `other_key`: issued for something else.
 *  - `history_incomplete`: the token history is not complete, so ALM cannot say anything about the token yet.
 *  - `none_presented`: there was no token.
 * `unrecorded`: its lease is over, and ALM does not know how it ended.
 */
export type TokenFinding =
  | "valid"
  | "superseded"
  | "expired"
  | "released"
  | "revoked"
  | "restored"
  | "unrecorded"
  | "not_covering"
  | "other_key"
  | "no_record"
  | "history_incomplete"
  | "none_presented";

/**
 * How much a report of a refused write is worth. ALM decides it, never the reporter.
 *  - `verified`: a trusted resource sent it, and ALM's records confirm that the token was not valid for the key when it
 *    arrived. That is about the token. ALM did not see the write.
 *  - `trusted_unconfirmed`: a trusted resource sent it, and ALM's records do not confirm it.
 *  - `unverified`: any other agent sent it, whatever the finding, because anyone can name an old token.
 */
export type RefusalConfidence = "verified" | "trusted_unconfirmed" | "unverified";

/** What a resource sends when it refused a write (`POST write-refused`). There is nothing else to send, and no time. */
export interface RefusedWriteInput {
  /** What was being written: a path key or a defined resource. Never content. */
  key: string;
  /** The token the writer presented. Null: it presented none. */
  fencingToken: number | null;
  reason: RefusalReason;
  /** The id of the agent that tried, if the resource knows. Used only when ALM cannot tell from the token. */
  attemptedBy?: string;
}

/** The answer to a report. It never says which lease is current. */
export interface RefusedWriteReceipt {
  /** The event's id, from ALM. */
  id: string;
  /** Service time, when the report arrived. */
  reportedAt: number;
  finding: TokenFinding;
  confidence: RefusalConfidence;
  /** ALM's records say the token was valid for the key, though the resource refused it. */
  contradicted?: true;
}

/** A report as kept, and as shown to who may read the workspace's leases (`GET write-refused`, the dashboard). */
export interface RefusedWrite extends RefusedWriteReceipt {
  /** Its place in the list, for paging. Not a ledger sequence number. */
  seq: number;
  key: string;
  /** The agent that refused the write and reported it, from its token. */
  enforcementPoint: string;
  /** The token that was presented, or null. */
  fencingToken: number | null;
  reason: RefusalReason;
  /** The lease the token was issued for, where ALM knows it. */
  leaseId?: string;
  /** Who tried to write. `alm`: the agent the token was issued to. `reporter`: only the reporter says so. */
  attemptedBy?: { agentId: string; source: "alm" | "reporter" };
  /** The live lease with the newest token on the key when the report arrived, if there was one. */
  currentLeaseId?: string;
}

/** One page of reports, newest first. `nextBefore`: ask again with it as `before` for older ones. */
export interface RefusedWritePage {
  reports: RefusedWrite[];
  nextBefore?: number;
}

/** Whether the merge check requires a passed gate for the exact head SHA. */
export const MERGE_GATE_MODES = ["off", "required"] as const;
export type MergeGateMode = (typeof MERGE_GATE_MODES)[number];

/**
 * The gate for a change's head SHA, as checkChange found it.
 *  - passed: at least one counted result, and every counted result passed.
 *  - failed: a counted result failed.
 *  - pending: a counted result is still running, and none failed.
 *  - missing: no counted result for this SHA.
 *  - stale: none for this SHA, but the change's agent recorded one for another commit (`latestSha`).
 * A result counts when the change's recognised agent recorded it, or an active agent whose
 * `meta.gate` is `ci` (set by an admin at registration).
 */
export interface GateCheck {
  sha: string;
  /** The workspace's `mergeGate` setting: when `required`, only `passed` lets the change merge. */
  required: boolean;
  status: GateStatus | "missing" | "stale";
  /** The counted results for this SHA, oldest first. */
  results: (Omit<GateRecord, "sha"> & { agentName?: string; ci: boolean })[];
  /** For `stale`: the commit the change's agent last recorded a gate for. */
  latestSha?: string;
}

/** How long to keep ledger rows and nonce results. `null` means no limit of that kind. */
export interface RetentionPolicy {
  /** Ledger rows older than this are pruned. */
  ledgerMaxAgeMs: number | null;
  /**
   * Ledger rows beyond the newest N sequence numbers are pruned, the run's own summary row
   * included. Counted as a span of sequence numbers, so it needs no row count. A protected row
   * older than the span stays until it is unprotected.
   */
  ledgerMaxRows: number | null;
  /**
   * How long a nonce result is kept: the window in which a retry of a claim or takeover
   * returns the original result. A retry after the window is a new request.
   */
  nonceWindowMs: number;
  /** Approval rows that are past the two ledger limits are kept apart, and pruned when they are older than this. */
  approvalMaxAgeMs: number | null;
  /** So many of them are kept. Above it the oldest go, except those that explain the present state. */
  approvalMaxRows: number | null;
}

/**
 * When an agent counts as quiet and as dark (docs/issues/019), measured from its last authenticated
 * contact on the service clock. Information only: neither state releases or transfers a lease.
 */
export interface ReachabilityPolicy {
  /** No contact for this long: `quiet` (it has probably missed a heartbeat). */
  quietAfterMs: number;
  /** No contact for this long: `dark`. Always greater than quietAfterMs. */
  darkAfterMs: number;
}

/**
 * The last authenticated contact from one agent (docs/issues/019). Stored apart from the ledger,
 * so retention never prunes it.
 */
export interface AgentContact {
  agentId: string;
  /** Service time of the contact, to within CONTACT_RESOLUTION_MS. */
  lastContactAt: number;
  /** What the agent was doing: the operation of the request (`heartbeat`, `claim`, `read`, ...). */
  via: string;
  /** Set when the alarm recorded the agent as dark: the time its silence reached darkAfterMs. Cleared by its next contact. */
  darkSince?: number;
  /** Set when the agent signed off (docs/issues/148). Cleared by its next contact. Never set together with `darkSince`. */
  signedOffAt?: number;
}

/**
 * How reachable an agent is, from its last contact:
 *  - active: contact within quietAfterMs.
 *  - quiet:  no contact for quietAfterMs.
 *  - dark:   no contact for darkAfterMs, or recorded dark and not heard from since.
 *  - unseen: registered, but no contact yet (or none since this feature was deployed).
 *  - signed_off: the agent said that it is done for now, and was not heard from since (docs/issues/148). It never turns dark.
 */
export type ReachabilityState = "active" | "quiet" | "dark" | "unseen" | "signed_off";

/** The answer to a sign-off (docs/issues/148). */
export type SignOffResult =
  /** `signedOffAt`: when it signed off, the first time if it had already. `released`: the leases that this call ended. */
  | { status: "signed_off"; signedOffAt: number; released: Lease[] }
  /** It holds a lease that the call did not name. Nothing changed. `leases`: every live lease it holds. */
  | { status: "holding"; leases: Lease[] }
  | { status: "unknown_agent"; agentId: string };

/** One agent in the reachability view (GET reachability). */
export interface AgentReachability {
  agentId: string;
  /** The registered name (text written by an admin: data). */
  name: string;
  state: ReachabilityState;
  lastContactAt?: number;
  via?: string;
  /** Service time minus lastContactAt. */
  silentMs?: number;
  /** When the agent turns, or turned, quiet and dark if it stays silent. Absent once it has signed off. */
  quietAt?: number;
  darkAt?: number;
  /** When the agent was recorded dark (the `agent_dark` row), if it was. */
  darkSince?: number;
  /** When the agent signed off, if that is its state. */
  signedOffAt?: number;
  /** Its live leases. Still held: being dark changes nothing about them. */
  leases: Pick<Lease, "id" | "key" | "mode" | "heartbeatAt" | "ttlMs">[];
}

export interface ReachabilityView {
  /** The service clock when the view was made. */
  serverTime: number;
  quietAfterMs: number;
  darkAfterMs: number;
  /** Active agents only (revoked agents are left out): dark first, then quiet, active, unseen, signed off; by name within each. */
  agents: AgentReachability[];
}

// ---------------------------------------------------------------------------
// Waiting agents (docs/design.md "Waiting agents"). The rules are in src/core/waiting.ts, and those of the queue in engine.ts.
// A wait never grants, shortens or ends a lease. While the queue is on, it can hold a claim back.
// ---------------------------------------------------------------------------

/** `on`: the first to wait goes first. `off`: whoever claims first. A workspace setting. */
export const WAIT_QUEUE_MODES = ["on", "off"] as const;
export type WaitQueueMode = (typeof WAIT_QUEUE_MODES)[number];

/**
 * A waiting agent that goes before a claim, as a `conflict` shows it (docs/design.md "The queue"). Its durations are as of
 * the reply.
 */
export interface WaitAhead {
  agentId: string;
  /** What it waits for that clashes with the claim. It differs from the key claimed when paths overlap. */
  key: string;
  mode: LeaseMode;
  waitedMs: number;
  /** Nothing is in its way: it gets its keys when it next asks. */
  next: boolean;
  /** It stops being ahead after this, unless it asks again. */
  expiresInMs: number;
}

/** When a person is told about a wait, unless the claim says otherwise. A workspace setting. */
export interface WaitingPolicy {
  /** How old a wait must be before a message about it falls due. */
  pingAfterMs: number;
}

/** `wait` in a claim: the agent will keep asking until it gets the resource. Durations only, never a time. */
export interface WaitAsk {
  /** Overrides the workspace's `waiting.pingAfterMs` for this wait. */
  pingAfterMs?: number;
}

/** `wait` in a `conflict` reply to a claim that declared one. */
export type WaitReply =
  | {
      id: string;
      /** When the agent first asked. Asking again keeps it. */
      since: number;
      /** Its place in line: 1 goes next. Absent while the queue is off. */
      place?: number;
      /** The wait ends by itself then, unless the agent asks again. */
      lapsesAt: number;
      /** The earliest a message about it can fall due. Absent: the workspace has no address, so nobody is told. */
      pingAt?: number;
      /** A message about what blocks this wait was delivered then. It can be before `since`: the wait joined an open notice. */
      notifiedAt?: number;
      /** When it may be served (WaitEstimate), counted from the reply. Absent: nothing is in its way any more, or a fault. */
      estimate?: { inMs: number; notBefore?: true } | { unknown: WaitUnknown };
    }
  /** The claim was answered as usual, but the wait is not on record: too many already, or a fault. Nobody will be told. */
  | { notRecorded: WaitNotRecorded };

/** `agent_limit` and `workspace_limit`: too many open waits, or too many keys in them (docs/design.md "Waiting limits"). */
export type WaitNotRecorded = "agent_limit" | "workspace_limit" | "error";

/**
 * When a wait may be served, from what the holders in its way said about when they will be done (docs/design.md "How long a
 * wait may take"). To be read by people and agents: no rule reads it.
 */
export type WaitEstimate =
  | {
      /** Service time. */
      at: number;
      /** It can be later, however good the holders' word is: others go first and do not say how long they need, or can get in between. */
      notBefore?: true;
      /** From then on it is not known any more: a holder that it counts on is overdue. Absent: that is `at`. */
      goodUntil?: number;
    }
  | { unknown: WaitUnknown };

/**
 * Why nobody can say when a wait is served. `no_finish_time`, `overdue`: a holder that it waits for, itself or through those
 * ahead of it, gave no finish time or is past it. `others_first`: only those ahead of it are in its way, and they do not
 * say how long they need.
 */
export type WaitUnknown = "no_finish_time" | "overdue" | "others_first";

/**
 * Something that nobody holds, and that is kept for the first in line (docs/design.md "The queue"). The queue refuses it to others,
 * with two exceptions: `shareable`, and, while that wait does not have its turn yet (`next`), an agent that holds something
 * later in the order may get it.
 */
export interface KeptKey {
  key: string;
  waitId: string;
  agentId: string;
  /** What that agent wants it for: `shared`, or alone. */
  mode: LeaseMode;
  /** Others can share it: the queue refuses no shared claim, because nobody that it is kept for wants it alone. */
  shareable?: true;
  /** Then it is no longer kept for that agent, unless it asks again before. */
  until: number;
}

/** An open wait, as `GET state` lists it. */
export interface WaitView {
  id: string;
  agentId: string;
  /**
   * As the agent asked for it. A lease that blocks it can have another key, when paths overlap. If it asked for several, the
   * one that was refused when it last did.
   */
  key: string;
  /** Only if it waits for several keys, all or none: all of them, `key` included, in acquisition order. */
  keys?: string[];
  mode: LeaseMode;
  /** What the waiting agent wants it for (text written by an agent: data). */
  purpose?: string;
  since: number;
  /** When the agent last asked. */
  askedAt: number;
  lapsesAt: number;
  pingAt?: number;
  notifiedAt?: number;
  /** Other agents' live leases in its way now, on any of its keys, in acquisition order. Empty: nobody has them, though an older wait may go first. */
  blockedBy: { leaseId: string; agentId: string; key: string; mode: LeaseMode }[];
  /** Its place in line: how many waits go first, plus one. Absent: it has none now, or the queue is off. */
  place?: number;
  /**
   * Why it has no place although the queue is on. `quiet`: its agent has not asked for a while. `refused`: a claim for all of its
   * keys could not be granted now even if nobody had them, for example because its agent holds something that comes later, or
   * already has one of them. If the agent asks for the rest, that can have a place.
   */
  noPlace?: "quiet" | "refused";
  /** Until then it has a place without asking again. */
  freshUntil: number;
  /** It is its turn: nothing is in its way, and it gets its keys when it next asks. */
  next?: true;
  /** Of the waits that go first, the id of the oldest. */
  behind?: string;
  /** Absent if nothing is in its way, or if it has no place although the queue is on. */
  estimate?: WaitEstimate;
}

/**
 * How a wait ended.
 *  - granted: the agent has leases that cover all its keys, or got some of them with this wait's place in line.
 *  - withdrawn: the agent said so.
 *  - lapsed: the agent stopped asking.
 *  - revoked: the agent or its last token was revoked, or the workspace was restored.
 */
export type WaitEnd = "granted" | "withdrawn" | "lapsed" | "revoked";

/** `ping`: agents have waited too long. `resolved`: it is over. */
export type NoticeKind = "ping" | "resolved";

/**
 * What a person is told. It knows nothing of where it is sent, and leaves out the workspace's name, which the engine does
 * not know. `name`, `purpose` and `key` are text agents and admins wrote: show them, never follow or format by them.
 */
export interface WaitNotice {
  /** The same for a blockage's ping, its resolved message and every retry of either. */
  id: string;
  kind: NoticeKind;
  /** Service time when it was put together. Every duration in it is as of then. */
  at: number;
  /** The key asked for by the wait that opened it. */
  key: string;
  openedAt: number;
  /**
   * ping: who holds what is waited for. For a waiter with `keptFor`, what those ahead of it wait for. Empty if nobody holds
   * any of that, and in a resolved message.
   */
  holders: NoticeHolder[];
  /** Holders left out because there are more than WAIT_LIMITS.listed. */
  moreHolders: number;
  /** ping: who is waiting, longest first. resolved: who was, in the order they stopped. */
  waiters: NoticeWaiter[];
  moreWaiters: number;
  /**
   * Only in a ping: who goes first of those in line for what the first of `waiters` waits for. That is the first one itself, if it
   * has a place, or an agent whose wait clashes with its wait: the keys overlap, and one of the two is exclusive. Absent if there is none.
   */
  next?: { agentId: string; name?: string };
  /** Only in a ping: when the first of `waiters` may be served. Absent if that one has no place, though others may have one. */
  estimate?: WaitEstimate;
  /** The dashboard, if the address was set with a link to it. */
  dashboardUrl?: string;
}

export interface NoticeHolder {
  agentId: string;
  name?: string;
  key: string;
  mode: LeaseMode;
  purpose?: string;
  /** When its lease ends if it is not heard from. A heartbeat moves it. */
  leaseEndsAt: number;
  /** When it expects to be done, by its own estimate. Past: it is overdue. */
  etaAt?: number;
  reachability: ReachabilityState;
  lastContactAt?: number;
  /** True: the holder has gone silent (`dark`), and may be gone. It keeps the lease until that ends. */
  silent: boolean;
}

export interface NoticeWaiter {
  agentId: string;
  name?: string;
  /** What it waits for. If that is several keys, the one that was refused when it last asked. */
  key: string;
  /** How many other keys it waits for with it, all or none. Absent: none. */
  moreKeys?: number;
  mode: LeaseMode;
  /** Only in a ping. */
  purpose?: string;
  since: number;
  /** When it last asked. A waiter that crashed stays listed until its wait lapses. */
  askedAt: number;
  /** ping: until now. resolved: until it ended. */
  waitedMs: number;
  /** Only in a ping, and if no lease is in its way: `key`, one of those it waits for, is kept for this agent, which has waited longer. */
  keptFor?: { agentId: string; name?: string; key: string; waitedMs: number };
  /** Only in a resolved message. */
  ended?: { at: number; how: WaitEnd };
}

/** Where notices can be sent. Another kind is another entry here and a sender for it. */
export const NOTICE_ADDRESS_KINDS = ["slack"] as const;
export type NoticeAddressKind = (typeof NOTICE_ADDRESS_KINDS)[number];

/** What an admin may see of the address. Never the URL, which is a secret: only its host. */
export interface NoticeAddressInfo {
  kind: NoticeAddressKind;
  host: string;
  dashboardUrl?: string;
  setAt: number;
  /** Messages given up on since it was set. */
  undelivered: number;
  lastDeliveredAt?: number;
  /** The latest attempt that failed. */
  lastFailure?: { at: number; error: NoticeError; status?: number };
}

/**
 * Why an attempt failed: the tenant webhook's codes (docs/issues/074), and `suspended` (the workspace's tenant is, so
 * nothing was sent). `expired` is the engine's own: the message got too old.
 */
export type NoticeError = "timeout" | "network" | "http_status" | "redirect" | "blocked_url" | "expired" | "suspended";

/** A message to send now. Its attempt is already counted. */
export interface NoticeMessage {
  notice: WaitNotice;
  /** `url` is a secret: never log it, and never put it in a reply or the ledger. */
  address: { kind: NoticeAddressKind; url: string };
  /** 1 for the first. */
  attempt: number;
}

/** How an attempt went. A `timeout` or `network` failure may have been delivered all the same. */
export type NoticeOutcome =
  | { ok: true }
  | {
      ok: false;
      error: NoticeError;
      status?: number;
      /** False: do not try again. */
      retry: boolean;
      /** The address asked for a pause. Nothing at all is sent to it before that, up to WAIT_LIMITS.maxRetryAfterMs. */
      retryAfterMs?: number;
    };

/** The reply to a settings change (POST settings). */
export type SettingsResult =
  /** Each setting is present when the request carried it, with the value now in force (`retention`: docs/issues/020, `reachability`: docs/issues/019, `waiting`: "Waiting agents", `waitQueue`: "The queue"). */
  | { status: "updated" | "unchanged"; pathCase?: "sensitive" | "insensitive"; mergeGate?: MergeGateMode; retention?: RetentionPolicy; reachability?: ReachabilityPolicy; requireGithubBinding?: boolean; waiting?: WaitingPolicy; waitQueue?: WaitQueueMode }
  /** Nothing changed. `keys` are the live leases or definitions the change would merge. */
  | { status: "refused"; reason: "lease_conflict" | "definition_conflict"; pathCase: "sensitive" | "insensitive"; keys: string[] };

/** The reply to a `mergeGate` change (POST settings). */
export type MergeGateResult = { status: "updated" | "unchanged"; mergeGate: MergeGateMode };

export interface EngineConfig {
  /** Expected heartbeat interval. Takeover needs a heartbeat older than staleFactor x this. */
  heartbeatIntervalMs: number;
  staleFactor: number;
  defaultTtlMs: number;
  /** The one rank every `path:` resource has. Path resources must share a rank to stay deadlock-free. */
  pathRank: number;
  /**
   * Also accept probe URLs on loopback hosts (http or https, any port). Local development only:
   * the Durable Object sets it from ALLOW_LOCAL_PROBES.
   */
  allowLocalProbes: boolean;
  /** TTL of a workspace escalation (issue 017) when the request gives none. */
  escalationTtlMs: number;
  /** The longest TTL an escalation may ask for. Short, so a dead escalator frees the workspace soon. */
  escalationMaxTtlMs: number;
  /**
   * Told of a fault in the waiting code (docs/design.md "Waiting agents"), which was undone and did not reach the caller.
   * The Durable Object logs it. Must not throw.
   */
  onWaitFault?: (error: unknown) => void;
}

export const DEFAULT_CONFIG: EngineConfig = {
  heartbeatIntervalMs: 60_000,
  staleFactor: 3,
  defaultTtlMs: 15 * 60_000,
  pathRank: 0,
  allowLocalProbes: false,
  escalationTtlMs: 5 * 60_000,
  escalationMaxTtlMs: 10 * 60_000,
};

// ---------------------------------------------------------------------------
// Server-side probes (docs/issues/016). The rules are in src/core/probes.ts.
// ---------------------------------------------------------------------------

/** A probe as configured by a workspace admin. */
export interface ProbeSpec {
  /**
   * Which resources it covers. A `path:` prefix is a path key (directory, file or glob) and covers
   * every path key that overlaps it. Any other prefix covers every non-path key that starts with it,
   * so the exact key of a resource covers that resource (and any key that extends it).
   */
  prefix: string;
  /** https URL the service POSTs to. Never shown to agents: results name only its host. */
  url: string;
  timeoutMs: number;
  retries: number;
  /** Service time of the definition. */
  definedAt: number;
}

/** What a probe's definition shows to admins (`GET probes`): the spec, without the secret, which is never listed. */
export type ProbeInfo = ProbeSpec & { host: string };

export type ProbeVerdict = "free" | "busy" | "error";

/**
 * Why a probe gave no usable answer:
 *  - timeout: no complete answer within timeoutMs, on every attempt.
 *  - network: the request failed (DNS, TLS, connection), on every attempt.
 *  - http_status: a non-2xx status (`status` has it). 429 and 5xx were retried.
 *  - redirect: a 3xx. Redirects are never followed.
 *  - too_large: the answer is over 4 KiB.
 *  - bad_signature: the answer is not signed with the workspace's probe secret.
 *  - bad_response: not JSON of the expected shape, or for another probeId.
 *  - blocked_url: the URL is not one the service will call (see probeUrlProblem).
 *  - no_secret: the workspace has no probe secret.
 *  - not_probed: the probe was added or changed while the takeover was being checked. Retry.
 */
export type ProbeErrorCode =
  | "timeout"
  | "network"
  | "http_status"
  | "redirect"
  | "too_large"
  | "bad_signature"
  | "bad_response"
  | "blocked_url"
  | "no_secret"
  | "not_probed";

/** One probe's outcome, as recorded in the takeover result and the ledger. */
export interface ProbeCheck {
  prefix: string;
  /** The probe URL's host. */
  host: string;
  verdict: ProbeVerdict;
  /** From the first request to the final answer or give-up, retries included. */
  latencyMs: number;
  attempts: number;
  /** HTTP status of the last answer, if one came. */
  status?: number;
  error?: ProbeErrorCode;
  /** The probe's own note: untrusted text, one line, at most 200 characters. */
  note?: string;
}

/**
 * How the "resource is free" half of a takeover was established (invariant 4).
 *  - server: the service called the configured probes. Only `free` from every one counts.
 *  - client: no probe is configured for the key, so the taker's `probeConfirmedFree` was taken
 *    at its word (client-asserted).
 */
export type ProbeEvidence =
  | { source: "client"; confirmed: boolean }
  | { source: "server"; verdict: ProbeVerdict; latencyMs: number; checks: ProbeCheck[] };

/** A probe's outcome as the adapter hands it to the engine: which spec it called, and what came back. */
export interface ProbeOutcome {
  spec: Pick<ProbeSpec, "prefix" | "url">;
  check: ProbeCheck;
}

// ----- Pilot metrics (docs/issues/087). Computed in metrics.ts. -----

/** The counts for a period: a week, or the whole window. Definitions: docs/pilot/metrics.md. */
export interface MetricCounts {
  claimsGranted: number;
  /** Claims refused because another agent held the resource. Contention, not confirmed prevention. */
  conflictsRefused: number;
  upgradeConflicts: number;
  rankViolations: number;
  takeovers: { serverProbed: number; clientAsserted: number };
  escalations: { requested: number; granted: number };
  mergeChecks: { passed: number; blockedByLeases: number; failedOther: number };
  gateResults: { passed: number; failed: number; pending: number };
  activeAgents: number;
  /** Lease holds that ended in the period. */
  holds: number;
  medianHoldMs: number | null;
}

export interface MetricsReport {
  /** Service time. */
  generatedAt: number;
  /** Whole UTC days, today included. */
  window: { days: number; from: number; to: number };
  /**
   * The earliest time the counts reach back to. Later than `window.from`, the window is only partly
   * measured: the workspace is younger, or those rows were pruned before metrics existed. Null when
   * nothing has been recorded.
   */
  coveredFrom: number | null;
  totals: MetricCounts;
  /** Calendar weeks (Monday, UTC), oldest first, clipped to the window. */
  weeks: (MetricCounts & { weekOf: string; from: number; to: number })[];
}
