import type { Store } from "./store";
import {
  DEFAULT_CONFIG,
  LEDGER_EVENTS,
  type Agent,
  type ClaimResult,
  type EngineConfig,
  type Lease,
  type LeaseMode,
  type LedgerEvent,
  type ResourceSpec,
  type TakeoverResult,
  type TokenInfo,
  type TokenRecord,
  type TokenRole,
} from "./types";

export interface ClaimRequest {
  agentId: string;
  key: string;
  mode?: LeaseMode;
  ttlMs?: number;
  etaAt?: number;
  purpose?: string;
  /** Required. A retry with the same nonce returns the original result. */
  nonce: string;
}

export interface TakeoverRequest {
  agentId: string;
  leaseId: string;
  nonce: string;
  /** Result of an independent check that the resource is actually free. */
  probeConfirmedFree: boolean;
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
 *  - operator: the deployment secret (API_TOKEN). Manages any workspace; cannot act as an agent.
 *  - admin:    a workspace admin token. Manages resources, agents and tokens in its workspace.
 *  - agent:    a token bound to one agent. Claims, heartbeats, releases and takes over as that agent.
 */
export type Principal =
  | { role: "open" }
  | { role: "operator" }
  | { role: "admin"; tokenId: string }
  | { role: "agent"; tokenId: string; agentId: string };

/** What a request asks to do. Adapters map their routes onto these. */
export type Operation =
  | "read"
  | "define_resource"
  | "register_agent"
  | "manage_tokens"
  | "claim"
  | "heartbeat"
  | "release"
  | "takeover";

const AGENT_OPERATIONS: ReadonlySet<Operation> = new Set(["claim", "heartbeat", "release", "takeover"]);

/** A bearer credential, reduced to what can be checked synchronously inside a transaction. */
export type Credential =
  | { kind: "open" }
  | { kind: "missing" }
  | { kind: "operator" }
  | { kind: "token"; hash: string };

export type AccessErrorCode = "unauthorized" | "forbidden" | "agent_mismatch";

/** Thrown when a caller is not authenticated or not allowed. Adapters map it to 401 / 403. */
export class AccessError extends Error {
  constructor(readonly code: AccessErrorCode, message: string) {
    super(message);
    this.name = "AccessError";
  }
}

const TOKEN_PREFIX = "alm_";

/** Hex SHA-256 of a bearer secret. Only this hash is ever stored. */
export async function hashToken(token: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** A fresh bearer secret (256 random bits) and its hash. Return the secret to the caller once; store the hash. */
export async function mintToken(): Promise<{ token: string; hash: string }> {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const token = TOKEN_PREFIX + btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  return { token, hash: await hashToken(token) };
}

function equalHashes(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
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
  if (operatorToken && equalHashes(hash, await hashToken(operatorToken))) return { kind: "operator" };
  return { kind: "token", hash };
}

function tokenInfo({ hash: _hash, ...info }: TokenRecord): TokenInfo {
  return info;
}

/** Total acquisition order: by rank, then by key. */
export function compareOrder(a: { rank: number; key: string }, b: { rank: number; key: string }): number {
  if (a.rank !== b.rank) return a.rank - b.rank;
  return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
}

function modesConflict(a: LeaseMode, b: LeaseMode): boolean {
  return a === "exclusive" || b === "exclusive";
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

  constructor(
    private readonly store: Store,
    private readonly now: () => number = Date.now,
    private readonly newId: () => string = () => crypto.randomUUID(),
    config: Partial<EngineConfig> = {},
  ) {
    this.config = { ...DEFAULT_CONFIG, ...config };
  }

  private log(event: Omit<LedgerEvent, "ts">): void {
    if (!(LEDGER_EVENTS as readonly string[]).includes(event.event)) {
      throw new Error(`Unknown ledger event '${event.event}'`);
    }
    this.store.appendLedger({ ...event, ts: this.now() });
  }

  defineResource(spec: ResourceSpec): ResourceSpec {
    if (!spec.key || !Number.isFinite(spec.rank)) throw new Error("A resource needs a key and a numeric rank.");
    return this.store.transaction(() => {
      const stored: ResourceSpec = { modes: ["exclusive", "shared"], ...spec };
      this.store.putResource(stored);
      this.log({ event: "resource_defined", key: spec.key, detail: `rank=${spec.rank}` });
      return stored;
    });
  }

  registerAgent(name: string, meta?: Record<string, string>): Agent {
    return this.store.transaction(() => {
      const agent: Agent = { id: this.newId(), name, meta, registeredAt: this.now() };
      this.store.putAgent(agent);
      this.log({ event: "agent_registered", agentId: agent.id, detail: name });
      return agent;
    });
  }

  /** Registers an agent and issues its first agent token, in one transaction. */
  enrollAgent(name: string, meta: Record<string, string> | undefined, tokenHash: string, label?: string): { agent: Agent; token: TokenInfo } {
    return this.store.transaction(() => {
      const agent: Agent = { id: this.newId(), name, meta, registeredAt: this.now() };
      this.store.putAgent(agent);
      this.log({ event: "agent_registered", agentId: agent.id, detail: name });
      const token = this.putToken("agent", tokenHash, agent.id, label);
      return { agent, token };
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
        return { role: "operator" };
      case "missing":
        throw new AccessError("unauthorized", "A bearer token is required.");
      case "token": {
        const token = credential.hash ? this.store.getTokenByHash(credential.hash) : undefined;
        if (!token || token.revokedAt !== undefined) throw new AccessError("unauthorized", "Invalid or revoked token.");
        if (token.role === "admin") return { role: "admin", tokenId: token.id };
        if (!token.agentId || !this.isActiveAgent(token.agentId)) {
          throw new AccessError("unauthorized", "Invalid or revoked token.");
        }
        return { role: "agent", tokenId: token.id, agentId: token.agentId };
      }
    }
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
      case "operator":
      case "admin":
        if (agentOp) throw new AccessError("forbidden", `'${op}' needs an agent token.`);
        return {};
      case "agent":
        if (!agentOp && op !== "read") throw new AccessError("forbidden", `An agent token cannot '${op}'.`);
        if (agentOp && claimed !== undefined && claimed !== principal.agentId) {
          throw new AccessError("agent_mismatch", "agentId does not match the token's agent.");
        }
        return agentOp ? { agentId: principal.agentId } : {};
    }
  }

  /** Issues a token. Admin tokens manage the workspace; agent tokens are bound to an existing, active agent. */
  issueToken(req: { role: TokenRole; tokenHash: string; agentId?: string; label?: string }): TokenInfo {
    if (req.role !== "admin" && req.role !== "agent") throw new Error("role must be 'admin' or 'agent'.");
    if (req.role === "admin" && req.agentId !== undefined) throw new Error("An admin token is not bound to an agent.");
    return this.store.transaction(() => {
      if (req.role === "agent" && (!req.agentId || !this.isActiveAgent(req.agentId))) {
        throw new Error("An agent token needs the id of an active agent.");
      }
      return this.putToken(req.role, req.tokenHash, req.agentId, req.label);
    });
  }

  listTokens(): TokenInfo[] {
    return this.store.listTokens().map(tokenInfo);
  }

  /**
   * Revokes one token. If it was the last active token of its agent, that agent's leases are
   * released too: nobody is left who could heartbeat them. Revoking a revoked token is a no-op.
   */
  revokeToken(tokenId: string): { token: TokenInfo; released: Lease[] } | undefined {
    return this.store.transaction(() => {
      const token = this.store.getToken(tokenId);
      if (!token) return undefined;
      if (token.revokedAt !== undefined) return { token: tokenInfo(token), released: [] };
      this.markRevoked(token);
      const orphaned =
        token.role === "agent" &&
        token.agentId !== undefined &&
        !this.store.tokensForAgent(token.agentId).some((t) => t.revokedAt === undefined);
      const released = orphaned ? this.releaseAllFor(token.agentId!) : [];
      return { token: tokenInfo(token), released };
    });
  }

  /** Revokes an agent: all its tokens, all its leases, and any future claim or takeover. */
  revokeAgent(agentId: string): { agent: Agent; tokens: TokenInfo[]; released: Lease[] } | undefined {
    return this.store.transaction(() => {
      const agent = this.store.getAgent(agentId);
      if (!agent) return undefined;
      const tokens = this.store.tokensForAgent(agentId).filter((t) => t.revokedAt === undefined);
      for (const t of tokens) this.markRevoked(t);
      if (agent.revokedAt === undefined) {
        agent.revokedAt = this.now();
        this.store.putAgent(agent);
        this.log({ event: "agent_revoked", agentId });
      }
      const released = this.releaseAllFor(agentId);
      return { agent, tokens: tokens.map(tokenInfo), released };
    });
  }

  private putToken(role: TokenRole, hash: string, agentId: string | undefined, label: string | undefined): TokenInfo {
    if (!/^[0-9a-f]{64}$/.test(hash)) throw new Error("tokenHash must be a hex SHA-256.");
    if (this.store.getTokenByHash(hash)) throw new Error("Token already exists.");
    const record: TokenRecord = { id: this.newId(), hash, role, agentId, label, createdAt: this.now() };
    this.store.putToken(record);
    this.log({ event: "token_issued", agentId, detail: `${record.id} role=${role}${label ? ` label=${label}` : ""}` });
    return tokenInfo(record);
  }

  private markRevoked(token: TokenRecord): void {
    token.revokedAt = this.now();
    this.store.putToken(token);
    this.log({ event: "token_revoked", agentId: token.agentId, detail: `${token.id} role=${token.role}` });
  }

  /** Releases every lease an agent holds, live or lapsed. */
  private releaseAllFor(agentId: string): Lease[] {
    const leases = this.store.leasesForAgent(agentId);
    for (const l of leases) {
      this.store.deleteLease(l.id);
      this.log({ event: "release", agentId, key: l.key, leaseId: l.id, fencingToken: l.fencingToken, detail: "revoked" });
    }
    return leases;
  }

  private isActiveAgent(agentId: string): boolean {
    const agent = this.store.getAgent(agentId);
    return agent !== undefined && agent.revokedAt === undefined;
  }

  // ----- Coordination -----

  claim(req: ClaimRequest): ClaimResult {
    return this.store.transaction(() => {
      const prior = this.store.getNonceResult(req.agentId, req.nonce);
      if (prior) return JSON.parse(prior) as ClaimResult;

      const result = this.decideClaim(req);
      this.store.putNonceResult(req.agentId, req.nonce, JSON.stringify(result));
      return result;
    });
  }

  private decideClaim(req: ClaimRequest): ClaimResult {
    const mode = req.mode ?? "exclusive";
    if (!this.isActiveAgent(req.agentId)) return { status: "unknown_agent", agentId: req.agentId };

    const resource = this.store.getResource(req.key);
    if (!resource) {
      this.log({ event: "claim_denied", agentId: req.agentId, key: req.key, detail: "unknown_resource" });
      return { status: "unknown_resource", key: req.key };
    }
    if (resource.modes && !resource.modes.includes(mode)) {
      this.log({ event: "claim_denied", agentId: req.agentId, key: req.key, detail: `mode_not_allowed:${mode}` });
      return { status: "mode_not_allowed", key: req.key, mode };
    }

    // Ranked acquisition: the requested resource must come strictly after everything held.
    const held = this.liveLeases(this.store.leasesForAgent(req.agentId)).filter((l) => l.key !== req.key);
    const highest = held.reduce<Lease | undefined>((max, l) => (!max || compareOrder(l, max) > 0 ? l : max), undefined);
    if (highest && compareOrder({ rank: resource.rank, key: resource.key }, highest) <= 0) {
      this.log({
        event: "claim_denied",
        agentId: req.agentId,
        key: req.key,
        detail: `rank_violation: holds ${highest.key}@${highest.rank}`,
      });
      return {
        status: "rank_violation",
        requested: { key: resource.key, rank: resource.rank },
        highestHeld: { key: highest.key, rank: highest.rank },
      };
    }

    const others = this.liveLeases(this.store.leasesForKey(req.key)).filter((l) => l.agentId !== req.agentId);
    const blocking = others.filter((l) => modesConflict(l.mode, mode));
    if (blocking.length > 0) {
      this.log({ event: "claim_denied", agentId: req.agentId, key: req.key, detail: "conflict" });
      return {
        status: "conflict",
        holders: blocking.map(({ agentId, mode: m, etaAt, heartbeatAt }) => ({ agentId, mode: m, etaAt, heartbeatAt })),
      };
    }

    // Re-claiming a resource the agent already holds refreshes that lease instead of duplicating it.
    const existing = this.store.leasesForKey(req.key).find((l) => l.agentId === req.agentId);
    const t = this.now();
    const lease: Lease = {
      id: existing?.id ?? this.newId(),
      key: req.key,
      agentId: req.agentId,
      mode,
      rank: resource.rank,
      fencingToken: this.store.nextFencingToken(),
      grantedAt: t,
      heartbeatAt: t,
      ttlMs: req.ttlMs ?? this.config.defaultTtlMs,
      etaAt: req.etaAt,
      purpose: req.purpose,
    };
    this.store.putLease(lease);
    this.log({ event: "claim_granted", agentId: req.agentId, key: req.key, leaseId: lease.id, fencingToken: lease.fencingToken, detail: req.purpose });
    return { status: "granted", lease };
  }

  /** Refreshes every lease the agent holds. Heartbeats are state writes, never messages. */
  heartbeat(agentId: string, etaAt?: number): Lease[] {
    return this.store.transaction(() => {
      const t = this.now();
      const leases = this.liveLeases(this.store.leasesForAgent(agentId));
      for (const l of leases) {
        l.heartbeatAt = t;
        if (etaAt !== undefined) l.etaAt = etaAt;
        this.store.putLease(l);
      }
      if (leases.length) this.log({ event: "heartbeat", agentId, detail: `${leases.length} lease(s)` });
      return leases;
    });
  }

  release(agentId: string, leaseId: string): boolean {
    return this.store.transaction(() => {
      const lease = this.store.getLease(leaseId);
      if (!lease || lease.agentId !== agentId) return false;
      this.store.deleteLease(leaseId);
      this.log({ event: "release", agentId, key: lease.key, leaseId, fencingToken: lease.fencingToken });
      return true;
    });
  }

  /**
   * Takes over a lease from a holder that appears dead. Both conditions are required:
   * the heartbeat is stale beyond staleFactor x interval, AND an independent probe
   * confirms the resource is free. Either alone is not evidence.
   */
  takeover(req: TakeoverRequest): TakeoverResult {
    return this.store.transaction(() => {
      const prior = this.store.getNonceResult(req.agentId, req.nonce);
      if (prior) return JSON.parse(prior) as TakeoverResult;

      const result = this.decideTakeover(req);
      this.store.putNonceResult(req.agentId, req.nonce, JSON.stringify(result));
      return result;
    });
  }

  private decideTakeover(req: TakeoverRequest): TakeoverResult {
    if (!this.isActiveAgent(req.agentId)) return { status: "denied", reason: "unknown_agent" };
    const lease = this.store.getLease(req.leaseId);
    if (!lease) return { status: "denied", reason: "no_such_lease" };

    const staleAfter = this.config.heartbeatIntervalMs * this.config.staleFactor;
    if (this.now() - lease.heartbeatAt <= staleAfter) {
      this.log({ event: "takeover_denied", agentId: req.agentId, key: lease.key, leaseId: lease.id, detail: "heartbeat_fresh" });
      return { status: "denied", reason: "heartbeat_fresh" };
    }
    if (!req.probeConfirmedFree) {
      this.log({ event: "takeover_denied", agentId: req.agentId, key: lease.key, leaseId: lease.id, detail: "probe_not_confirmed" });
      return { status: "denied", reason: "probe_not_confirmed" };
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
    this.log({ event: "takeover", agentId: req.agentId, key: lease.key, leaseId: next.id, fencingToken: next.fencingToken, detail: `from ${lease.agentId}` });
    return { status: "granted", lease: next, previousHolder: lease.agentId };
  }

  /** Reclaims leases whose heartbeat is older than their TTL. Returns the next expiry time, if any. */
  expireStale(): { expired: Lease[]; nextExpiryAt?: number } {
    return this.store.transaction(() => {
      const t = this.now();
      const expired: Lease[] = [];
      let nextExpiryAt: number | undefined;
      for (const l of this.store.allLeases()) {
        const due = l.heartbeatAt + l.ttlMs;
        if (due <= t) {
          this.store.deleteLease(l.id);
          this.log({ event: "expire", agentId: l.agentId, key: l.key, leaseId: l.id, fencingToken: l.fencingToken });
          expired.push(l);
        } else if (nextExpiryAt === undefined || due < nextExpiryAt) {
          nextExpiryAt = due;
        }
      }
      return { expired, nextExpiryAt };
    });
  }

  /** True only if the token belongs to the current holder of the key. Use it to reject stale writers. */
  validateFence(key: string, fencingToken: number): boolean {
    return this.liveLeases(this.store.leasesForKey(key)).some((l) => l.fencingToken === fencingToken);
  }

  state() {
    return { resources: this.store.listResources(), leases: this.liveLeases(this.store.allLeases()) };
  }

  ledger(sinceSeq?: number, limit?: number) {
    return this.store.readLedger(sinceSeq, limit);
  }

  private liveLeases(leases: Lease[]): Lease[] {
    const t = this.now();
    return leases.filter((l) => l.heartbeatAt + l.ttlMs > t);
  }
}
