import type { Agent, Lease, LedgerEvent, ResourceSpec, TokenRecord } from "./types";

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

  /** Looks a credential up by the hash of its secret. */
  getTokenByHash(hash: string): TokenRecord | undefined;
  getToken(id: string): TokenRecord | undefined;
  tokensForAgent(agentId: string): TokenRecord[];
  listTokens(): TokenRecord[];
  putToken(token: TokenRecord): void;

  getLease(id: string): Lease | undefined;
  leasesForKey(key: string): Lease[];
  leasesForAgent(agentId: string): Lease[];
  allLeases(): Lease[];
  putLease(lease: Lease): void;
  deleteLease(id: string): void;

  nextFencingToken(): number;

  /** Workspace settings, such as `pathCase`. */
  getSetting(name: string): string | undefined;
  putSetting(name: string, value: string): void;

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
  private tokens = new Map<string, TokenRecord>();
  private leases = new Map<string, Lease>();
  private nonces = new Map<string, string>();
  private ledger: LedgerEvent[] = [];
  private fence = 0;
  private settings = new Map<string, string>();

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
      agents: new Map([...this.agents].map(([k, v]) => [k, { ...v }])),
      tokens: new Map([...this.tokens].map(([k, v]) => [k, { ...v }])),
      leases: new Map([...this.leases].map(([k, v]) => [k, { ...v }])),
      nonces: new Map(this.nonces),
      ledger: [...this.ledger],
      fence: this.fence,
      settings: new Map(this.settings),
    };
  }

  private restore(s: ReturnType<MemoryStore["snapshot"]>) {
    this.resources = s.resources;
    this.agents = s.agents;
    this.tokens = s.tokens;
    this.leases = s.leases;
    this.nonces = s.nonces;
    this.ledger = s.ledger;
    this.fence = s.fence;
    this.settings = s.settings;
  }

  getResource(key: string) { return this.resources.get(key); }
  putResource(spec: ResourceSpec) { this.resources.set(spec.key, spec); }
  listResources() { return [...this.resources.values()]; }

  getAgent(id: string) { return this.agents.get(id); }
  putAgent(agent: Agent) { this.agents.set(agent.id, { ...agent }); }

  getTokenByHash(hash: string) { return [...this.tokens.values()].find((t) => t.hash === hash); }
  getToken(id: string) { return this.tokens.get(id); }
  tokensForAgent(agentId: string) { return [...this.tokens.values()].filter((t) => t.agentId === agentId); }
  listTokens() { return [...this.tokens.values()]; }
  putToken(token: TokenRecord) { this.tokens.set(token.id, { ...token }); }

  getLease(id: string) { return this.leases.get(id); }
  leasesForKey(key: string) { return [...this.leases.values()].filter((l) => l.key === key); }
  leasesForAgent(agentId: string) { return [...this.leases.values()].filter((l) => l.agentId === agentId); }
  allLeases() { return [...this.leases.values()]; }
  putLease(lease: Lease) { this.leases.set(lease.id, lease); }
  deleteLease(id: string) { this.leases.delete(id); }

  nextFencingToken() { return ++this.fence; }

  getSetting(name: string) { return this.settings.get(name); }
  putSetting(name: string, value: string) { this.settings.set(name, value); }

  getNonceResult(agentId: string, nonce: string) { return this.nonces.get(`${agentId}\u0000${nonce}`); }
  putNonceResult(agentId: string, nonce: string, result: string) { this.nonces.set(`${agentId}\u0000${nonce}`, result); }

  appendLedger(event: LedgerEvent) { this.ledger.push({ ...event, seq: this.ledger.length + 1 }); }
  readLedger(sinceSeq = 0, limit = 500) { return this.ledger.filter((e) => (e.seq ?? 0) > sinceSeq).slice(0, limit); }
}
