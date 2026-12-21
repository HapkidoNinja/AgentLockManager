import type { Agent, GateRecord, Lease, LedgerEvent, ProbeSpec, ResourceSpec, TokenRecord } from "./types";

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

  /** Gate results (issue 018): one per (sha, agentId), replaced by a newer one. */
  putGate(gate: GateRecord): void;
  /** Every result for one commit, oldest first. */
  gatesForSha(sha: string): GateRecord[];
  /** The most recent result an agent recorded, for any commit. */
  latestGateBy(agentId: string): GateRecord | undefined;
  /** Deletes the oldest results until at most `keep` are left. */
  pruneGates(keep: number): void;

  /** Idempotency: the stored result for a (agentId, nonce) pair, if any. */
  getNonceResult(agentId: string, nonce: string): string | undefined;
  putNonceResult(agentId: string, nonce: string, result: string): void;

  appendLedger(event: LedgerEvent): void;
  readLedger(sinceSeq?: number, limit?: number): LedgerEvent[];

  /** Server-side probes (docs/issues/016), by prefix. */
  listProbes(): ProbeSpec[];
  putProbe(spec: ProbeSpec): void;
  deleteProbe(prefix: string): void;
  /** The workspace's probe signing secret. Stored as is: the service needs it to sign. Never listed or logged. */
  getProbeSecret(): string | undefined;
  putProbeSecret(secret: string): void;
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
  private probes = new Map<string, ProbeSpec>();
  private probeSecret: string | undefined;
  private gates = new Map<string, GateRecord>();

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
      probes: new Map(this.probes),
      probeSecret: this.probeSecret,
      gates: new Map(this.gates),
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
    this.probes = s.probes;
    this.probeSecret = s.probeSecret;
    this.gates = s.gates;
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

  putGate(gate: GateRecord) {
    const id = `${gate.sha}\u0000${gate.agentId}`;
    this.gates.delete(id); // re-insert, so Map order stays oldest first
    this.gates.set(id, { ...gate });
  }
  gatesForSha(sha: string) { return [...this.gates.values()].filter((g) => g.sha === sha).map((g) => ({ ...g })); }
  latestGateBy(agentId: string) {
    const mine = [...this.gates.values()].filter((g) => g.agentId === agentId);
    return mine.length ? { ...mine[mine.length - 1] } : undefined;
  }
  pruneGates(keep: number) {
    for (const id of [...this.gates.keys()].slice(0, Math.max(0, this.gates.size - keep))) this.gates.delete(id);
  }

  getNonceResult(agentId: string, nonce: string) { return this.nonces.get(`${agentId}\u0000${nonce}`); }
  putNonceResult(agentId: string, nonce: string, result: string) { this.nonces.set(`${agentId}\u0000${nonce}`, result); }

  appendLedger(event: LedgerEvent) { this.ledger.push({ ...event, seq: this.ledger.length + 1 }); }
  readLedger(sinceSeq = 0, limit = 500) { return this.ledger.filter((e) => (e.seq ?? 0) > sinceSeq).slice(0, limit); }

  listProbes() { return [...this.probes.values()].map((p) => ({ ...p })).sort((a, b) => (a.prefix < b.prefix ? -1 : a.prefix > b.prefix ? 1 : 0)); }
  putProbe(spec: ProbeSpec) { this.probes.set(spec.prefix, { ...spec }); }
  deleteProbe(prefix: string) { this.probes.delete(prefix); }
  getProbeSecret() { return this.probeSecret; }
  putProbeSecret(secret: string) { this.probeSecret = secret; }
}
