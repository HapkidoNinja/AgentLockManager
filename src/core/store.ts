import type { Agent, Lease, LedgerEvent, ResourceSpec } from "./types";

/**
 * Persistence used by the engine. Every engine operation runs inside transaction(),
 * so a state change and its ledger entry commit together or not at all.
 */
export interface Store {
  transaction<T>(fn: () => T): T;

  getResource(key: string): ResourceSpec | undefined;
  putResource(spec: ResourceSpec): void;
  listResources(): ResourceSpec[];

  getAgent(id: string): Agent | undefined;
  putAgent(agent: Agent): void;

  getLease(id: string): Lease | undefined;
  leasesForKey(key: string): Lease[];
  leasesForAgent(agentId: string): Lease[];
  allLeases(): Lease[];
  putLease(lease: Lease): void;
  deleteLease(id: string): void;

  nextFencingToken(): number;

  /** Idempotency: the stored result for a (agentId, nonce) pair, if any. */
  getNonceResult(agentId: string, nonce: string): string | undefined;
  putNonceResult(agentId: string, nonce: string, result: string): void;

  appendLedger(event: LedgerEvent): void;
  readLedger(sinceSeq?: number, limit?: number): LedgerEvent[];
}

/** In-memory Store for tests and local reasoning. transaction() rolls back on throw. */
export class MemoryStore implements Store {
  private resources = new Map<string, ResourceSpec>();
  private agents = new Map<string, Agent>();
  private leases = new Map<string, Lease>();
  private nonces = new Map<string, string>();
  private ledger: LedgerEvent[] = [];
  private fence = 0;

  transaction<T>(fn: () => T): T {
    const snapshot = this.snapshot();
    try {
      return fn();
    } catch (err) {
      this.restore(snapshot);
      throw err;
    }
  }

  private snapshot() {
    return {
      resources: new Map(this.resources),
      agents: new Map(this.agents),
      leases: new Map([...this.leases].map(([k, v]) => [k, { ...v }])),
      nonces: new Map(this.nonces),
      ledger: [...this.ledger],
      fence: this.fence,
    };
  }

  private restore(s: ReturnType<MemoryStore["snapshot"]>) {
    this.resources = s.resources;
    this.agents = s.agents;
    this.leases = s.leases;
    this.nonces = s.nonces;
    this.ledger = s.ledger;
    this.fence = s.fence;
  }

  getResource(key: string) { return this.resources.get(key); }
  putResource(spec: ResourceSpec) { this.resources.set(spec.key, spec); }
  listResources() { return [...this.resources.values()]; }

  getAgent(id: string) { return this.agents.get(id); }
  putAgent(agent: Agent) { this.agents.set(agent.id, agent); }

  getLease(id: string) { return this.leases.get(id); }
  leasesForKey(key: string) { return [...this.leases.values()].filter((l) => l.key === key); }
  leasesForAgent(agentId: string) { return [...this.leases.values()].filter((l) => l.agentId === agentId); }
  allLeases() { return [...this.leases.values()]; }
  putLease(lease: Lease) { this.leases.set(lease.id, lease); }
  deleteLease(id: string) { this.leases.delete(id); }

  nextFencingToken() { return ++this.fence; }

  getNonceResult(agentId: string, nonce: string) { return this.nonces.get(`${agentId}\u0000${nonce}`); }
  putNonceResult(agentId: string, nonce: string, result: string) { this.nonces.set(`${agentId}\u0000${nonce}`, result); }

  appendLedger(event: LedgerEvent) { this.ledger.push({ ...event, seq: this.ledger.length + 1 }); }
  readLedger(sinceSeq = 0, limit = 500) { return this.ledger.filter((e) => (e.seq ?? 0) > sinceSeq).slice(0, limit); }
}
