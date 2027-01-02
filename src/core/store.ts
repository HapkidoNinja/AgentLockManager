import { MemoryApprovals, type ApprovalRecord, type ApprovalStore, type Freeze, type FreezeEntry } from "./approvals";
import type { GrantTarget } from "./grants";
import { MemoryRefusals, type RefusalStore } from "./refusals";
import type { ApprovalRowStore } from "./retention";
import { MemoryHistory, type FenceRecord, type GrantSpan, type HistoryStore } from "./token-history";
import type { Agent, AgentContact, GateRecord, Lease, LedgerEvent, ProbeSpec, RefusedWrite, ResourceSpec, TokenRecord } from "./types";
import { MemoryWaits, type NoticeAddressRecord, type NoticeRecord, type WaitRecord, type WaitStore } from "./waiting";

/**
 * Persistence used by the engine. Every engine operation runs inside transaction(),
 * so a state change and its ledger entry commit together or not at all.
 */
export interface Store extends HistoryStore, RefusalStore, WaitStore, ApprovalStore, ApprovalRowStore {
  transaction<T>(fn: () => T): T;

  getResource(key: string): ResourceSpec | undefined;
  putResource(spec: ResourceSpec): void;
  listResources(): ResourceSpec[];

  getAgent(id: string): Agent | undefined;
  putAgent(agent: Agent): void;
  /** Every agent, revoked ones included. */
  listAgents(): Agent[];

  /** Last contact per agent (reachability, docs/issues/019). Kept apart from the ledger, so retention never prunes it. */
  getContact(agentId: string): AgentContact | undefined;
  putContact(contact: AgentContact): void;
  deleteContact(agentId: string): void;
  listContacts(): AgentContact[];
  /** The oldest lastContactAt among agents that can still go dark (not recorded dark, not signed off), if any. One indexed read: it plans the alarm. */
  earliestReachableContact(): number | undefined;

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
  /** The highest token issued so far, 0 if none. */
  lastFencingToken(): number;
  /** Makes every later fencing token higher than `floor` (docs/issues/078). Never lowers the counter. */
  raiseFencingFloor(floor: number): void;

  /** Workspace settings, such as `pathCase`. */
  getSetting(name: string): string | undefined;
  putSetting(name: string, value: string): void;
  deleteSetting(name: string): void;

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
  /** `ts` is the service time of the request, so results can be expired (docs/issues/020). */
  putNonceResult(agentId: string, nonce: string, result: string, ts: number): void;
  /** Deletes up to `limit` nonce results stamped before `ts`, oldest first. Returns how many. */
  deleteNoncesBefore(ts: number, limit: number): number;
  /** The stamp of the oldest nonce result, if there are any. */
  oldestNonceAt(): number | undefined;

  /** Returns the row's sequence number. */
  appendLedger(event: LedgerEvent): number;
  /** What readers see: the ledger's own table and the approval rows that were moved out of it, as one, in order. */
  readLedger(sinceSeq?: number, limit?: number): LedgerEvent[];
  /** The ledger's own table only. Pruning reads this: through `readLedger` it would meet the moved rows again at every run. */
  readLedgerTable(sinceSeq: number, limit: number): LedgerEvent[];
  /** The rows with these numbers, in either table. */
  ledgerRowsAt(seqs: number[]): LedgerEvent[];
  /** Makes every later ledger row's sequence number higher than `floor` (docs/issues/078). Never lowers it. */
  raiseLedgerFloor(floor: number): void;

  /** Server-side probes (docs/issues/016), by prefix. */
  listProbes(): ProbeSpec[];
  putProbe(spec: ProbeSpec): void;
  deleteProbe(prefix: string): void;
  /** The workspace's probe signing secret. Stored as is: the service needs it to sign. Never listed or logged. */
  getProbeSecret(): string | undefined;
  putProbeSecret(secret: string): void;

  /** Resources that check signed grants, by name, with their signing secrets. Never listed or logged as they are. */
  getGrantTarget(resource: string): GrantTarget | undefined;
  listGrantTargets(): GrantTarget[];
  putGrantTarget(target: GrantTarget): void;
  deleteGrantTarget(resource: string): void;

  /** Lowest and highest sequence number in the ledger's own table, or undefined if it is empty. */
  ledgerBounds(): { minSeq: number; maxSeq: number } | undefined;
  /** The highest number that a stored row has, in either table, or 0. Retention may have deleted higher ones. */
  highestLedgerRow(): number;
  /** Deletes rows of the ledger's own table by sequence number (retention). Sequence numbers are never reused. */
  deleteLedgerRows(seqs: number[]): void;

  /** Named numbers kept for the adapter's scheduling, such as when pruning may next run. */
  getMeta(name: string): number | undefined;
  putMeta(name: string, value: number): void;
}

/** In-memory Store for tests and local reasoning. transaction() rolls back on throw. */
export class MemoryStore implements Store {
  private resources = new Map<string, ResourceSpec>();
  private agents = new Map<string, Agent>();
  private tokens = new Map<string, TokenRecord>();
  private leases = new Map<string, Lease>();
  private nonces = new Map<string, { result: string; ts: number }>();
  private ledger: LedgerEvent[] = [];
  private approvalRows: LedgerEvent[] = [];
  private lastSeq = 0;
  private meta = new Map<string, number>();
  private fence = 0;
  private settings = new Map<string, string>();
  private probes = new Map<string, ProbeSpec>();
  private probeSecret: string | undefined;
  private grantTargets = new Map<string, GrantTarget>();
  private gates = new Map<string, GateRecord>();
  private contacts = new Map<string, AgentContact>();
  private history = new MemoryHistory();
  private refusals = new MemoryRefusals();
  private waiting = new MemoryWaits();
  private approvals = new MemoryApprovals();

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
      approvalRows: [...this.approvalRows],
      lastSeq: this.lastSeq,
      meta: new Map(this.meta),
      fence: this.fence,
      settings: new Map(this.settings),
      probes: new Map(this.probes),
      probeSecret: this.probeSecret,
      grantTargets: new Map(this.grantTargets),
      gates: new Map(this.gates),
      contacts: new Map(this.contacts),
      history: this.history.clone(),
      refusals: this.refusals.clone(),
      waiting: this.waiting.clone(),
      approvals: this.approvals.clone(),
    };
  }

  private restore(s: ReturnType<MemoryStore["snapshot"]>) {
    this.resources = s.resources;
    this.agents = s.agents;
    this.tokens = s.tokens;
    this.leases = s.leases;
    this.nonces = s.nonces;
    this.ledger = s.ledger;
    this.approvalRows = s.approvalRows;
    this.lastSeq = s.lastSeq;
    this.meta = s.meta;
    this.fence = s.fence;
    this.settings = s.settings;
    this.probes = s.probes;
    this.probeSecret = s.probeSecret;
    this.grantTargets = s.grantTargets;
    this.gates = s.gates;
    this.contacts = s.contacts;
    this.history = s.history;
    this.refusals = s.refusals;
    this.waiting = s.waiting;
    this.approvals = s.approvals;
  }

  getResource(key: string) { return this.resources.get(key); }
  putResource(spec: ResourceSpec) { this.resources.set(spec.key, spec); }
  listResources() { return [...this.resources.values()]; }

  getAgent(id: string) { return this.agents.get(id); }
  putAgent(agent: Agent) { this.agents.set(agent.id, { ...agent }); }
  listAgents() { return [...this.agents.values()].map((a) => ({ ...a })); }

  getContact(agentId: string) { const c = this.contacts.get(agentId); return c ? { ...c } : undefined; }
  putContact(contact: AgentContact) { this.contacts.set(contact.agentId, { ...contact }); }
  deleteContact(agentId: string) { this.contacts.delete(agentId); }
  listContacts() { return [...this.contacts.values()].map((c) => ({ ...c })); }
  earliestReachableContact() {
    let oldest: number | undefined;
    for (const c of this.contacts.values()) if (c.darkSince === undefined && c.signedOffAt === undefined && (oldest === undefined || c.lastContactAt < oldest)) oldest = c.lastContactAt;
    return oldest;
  }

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
  lastFencingToken() { return this.fence; }
  raiseFencingFloor(floor: number) { this.fence = Math.max(this.fence, floor); }

  getSetting(name: string) { return this.settings.get(name); }
  putSetting(name: string, value: string) { this.settings.set(name, value); }
  deleteSetting(name: string) { this.settings.delete(name); }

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

  getNonceResult(agentId: string, nonce: string) { return this.nonces.get(`${agentId}\u0000${nonce}`)?.result; }
  putNonceResult(agentId: string, nonce: string, result: string, ts: number) { this.nonces.set(`${agentId}\u0000${nonce}`, { result, ts }); }
  deleteNoncesBefore(ts: number, limit: number) {
    const old = [...this.nonces].filter(([, v]) => v.ts < ts).sort((a, b) => a[1].ts - b[1].ts).slice(0, limit);
    for (const [k] of old) this.nonces.delete(k);
    return old.length;
  }
  oldestNonceAt() {
    let oldest: number | undefined;
    for (const v of this.nonces.values()) if (oldest === undefined || v.ts < oldest) oldest = v.ts;
    return oldest;
  }

  // Token history (docs/issues/129).
  getFenceRecord(token: number) { return this.history.getFenceRecord(token); }
  putFenceRecord(record: FenceRecord) { this.history.putFenceRecord(record); }
  openFenceRecord(leaseId: string) { return this.history.openFenceRecord(leaseId); }
  deleteFenceRecords(tokens: number[]) { this.history.deleteFenceRecords(tokens); }
  listFenceRecords(after: FenceRecord | undefined, limit: number) { return this.history.listFenceRecords(after, limit); }
  getGrantSpan(key: string, agentId: string) { return this.history.getGrantSpan(key, agentId); }
  putGrantSpan(span: GrantSpan) { this.history.putGrantSpan(span); }
  deleteGrantSpans(spans: GrantSpan[]) { this.history.deleteGrantSpans(spans); }
  listGrantSpans(after: GrantSpan | undefined, limit: number) { return this.history.listGrantSpans(after, limit); }
  grantSpansAt(prefixes: string[]) { return this.history.grantSpansAt(prefixes); }

  // Refused writes (docs/issues/130).
  refusalByNonce(reporter: string, nonce: string) { return this.refusals.refusalByNonce(reporter, nonce); }
  addRefusal(report: Omit<RefusedWrite, "seq">, nonce: string) { return this.refusals.addRefusal(report, nonce); }
  listRefusals(since: number, limit: number, before?: number) { return this.refusals.listRefusals(since, limit, before); }
  capRefusals(trusted: boolean, keep: number) { this.refusals.capRefusals(trusted, keep); }
  deleteRefusalsUpTo(line: number) { return this.refusals.deleteRefusalsUpTo(line); }
  oldestRefusalAt() { return this.refusals.oldestRefusalAt(); }

  // Waiting agents (docs/design.md "Waiting agents").
  getWait(id: string) { return this.waiting.getWait(id); }
  waitsForAgent(agentId: string) { return this.waiting.waitsForAgent(agentId); }
  listWaits() { return this.waiting.listWaits(); }
  putWait(wait: WaitRecord) { this.waiting.putWait(wait); }
  deleteWait(id: string) { this.waiting.deleteWait(id); }
  getNotice(id: string) { return this.waiting.getNotice(id); }
  listNotices() { return this.waiting.listNotices(); }
  putNotice(notice: NoticeRecord) { this.waiting.putNotice(notice); }
  deleteNotice(id: string) { this.waiting.deleteNotice(id); }
  getNoticeAddress() { return this.waiting.getNoticeAddress(); }
  putNoticeAddress(address: NoticeAddressRecord) { this.waiting.putNoticeAddress(address); }
  deleteNoticeAddress() { this.waiting.deleteNoticeAddress(); }

  // Approvals (docs/design.md "Approvals").
  getApproval(key: string) { return this.approvals.getApproval(key); }
  listApprovals() { return this.approvals.listApprovals(); }
  putApproval(record: ApprovalRecord) { this.approvals.putApproval(record); }
  deleteApproval(key: string) { this.approvals.deleteApproval(key); }
  addFreeze(freeze: Freeze) { this.approvals.addFreeze(freeze); }
  listFreezes(key: string, entry: FreezeEntry, before: number, limit: number) { return this.approvals.listFreezes(key, entry, before, limit); }
  countFreezes(key: string, entry: FreezeEntry, before: number) { return this.approvals.countFreezes(key, entry, before); }
  freezesOf(key: string) { return this.approvals.freezesOf(key); }
  deleteFreezes(key: string) { this.approvals.deleteFreezes(key); }

  appendLedger(event: LedgerEvent) {
    this.ledger.push({ ...event, seq: ++this.lastSeq });
    return this.lastSeq;
  }
  raiseLedgerFloor(floor: number) { this.lastSeq = Math.max(this.lastSeq, floor); }
  readLedger(sinceSeq = 0, limit = 500) {
    const moved = this.readApprovalRows(sinceSeq, limit);
    const own = this.readLedgerTable(sinceSeq, limit);
    return moved.length === 0 ? own : [...moved, ...own].sort((a, b) => a.seq! - b.seq!).slice(0, limit);
  }
  readLedgerTable(sinceSeq: number, limit: number) { return this.ledger.filter((e) => e.seq! > sinceSeq).slice(0, limit); }
  ledgerRowsAt(seqs: number[]) {
    const wanted = new Set(seqs);
    return [...this.approvalRows, ...this.ledger].filter((e) => wanted.has(e.seq!));
  }
  moveToApprovalRows(seqs: number[]) {
    const wanted = new Set(seqs);
    this.approvalRows = [...this.approvalRows, ...this.ledger.filter((e) => wanted.has(e.seq!))].sort((a, b) => a.seq! - b.seq!);
    this.deleteLedgerRows(seqs);
  }
  readApprovalRows(sinceSeq: number, limit: number) { return this.approvalRows.filter((e) => e.seq! > sinceSeq).slice(0, limit); }
  approvalRowCount() { return this.approvalRows.length; }
  deleteApprovalRows(seqs: number[]) {
    const gone = new Set(seqs);
    this.approvalRows = this.approvalRows.filter((e) => !gone.has(e.seq!));
  }
  newestRestoreSeq() { return [...this.approvalRows, ...this.ledger].filter((e) => e.event === "workspace_restored").map((e) => e.seq!).sort((a, b) => b - a)[0]; }

  listProbes() { return [...this.probes.values()].map((p) => ({ ...p })).sort((a, b) => (a.prefix < b.prefix ? -1 : a.prefix > b.prefix ? 1 : 0)); }
  putProbe(spec: ProbeSpec) { this.probes.set(spec.prefix, { ...spec }); }
  deleteProbe(prefix: string) { this.probes.delete(prefix); }
  getProbeSecret() { return this.probeSecret; }
  putProbeSecret(secret: string) { this.probeSecret = secret; }
  getGrantTarget(resource: string) { const t = this.grantTargets.get(resource); return t && structuredClone(t); }
  listGrantTargets() { return [...this.grantTargets.values()].map((t) => structuredClone(t)).sort((a, b) => (a.resource < b.resource ? -1 : 1)); }
  putGrantTarget(target: GrantTarget) { this.grantTargets.set(target.resource, structuredClone(target)); }
  deleteGrantTarget(resource: string) { this.grantTargets.delete(resource); }
  ledgerBounds() {
    return this.ledger.length === 0 ? undefined : { minSeq: this.ledger[0].seq!, maxSeq: this.ledger[this.ledger.length - 1].seq! };
  }
  highestLedgerRow() { return Math.max(this.ledger.at(-1)?.seq ?? 0, this.approvalRows.at(-1)?.seq ?? 0); }
  deleteLedgerRows(seqs: number[]) {
    const gone = new Set(seqs);
    this.ledger = this.ledger.filter((e) => !gone.has(e.seq!));
  }

  getMeta(name: string) { return this.meta.get(name); }
  putMeta(name: string, value: number) { this.meta.set(name, value); }
}
