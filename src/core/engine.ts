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
    if (!this.store.getAgent(req.agentId)) return { status: "unknown_agent", agentId: req.agentId };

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
    if (!this.store.getAgent(req.agentId)) return { status: "denied", reason: "unknown_agent" };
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
