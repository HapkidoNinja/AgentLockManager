import { readApproval, readFreeze, type ApprovalRecord, type ApprovalStore, type Freeze, type FreezeEntry } from "../core/approvals";
import type { GrantTarget } from "../core/grants";
import { isTrustedReport } from "../core/refusals";
import type { Store } from "../core/store";
import { spanPrefix, type FenceRecord, type GrantSpan } from "../core/token-history";
import type { Agent, AgentContact, GateRecord, Lease, LedgerEvent, ProbeSpec, RefusedWrite, ResourceSpec, TokenRecord } from "../core/types";
import type { NoticeAddressRecord, NoticeRecord, WaitRecord } from "../core/waiting";

// Store backed by a Durable Object's SQLite storage. transaction() uses
// transactionSync, so the engine's state change and its ledger line commit together.
//
// Covered in the Workers runtime by tests/runtime (docs/issues/001).

const SCHEMA = `
CREATE TABLE IF NOT EXISTS resources (key TEXT PRIMARY KEY, spec TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS agents (id TEXT PRIMARY KEY, agent TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS tokens (id TEXT PRIMARY KEY, hash TEXT NOT NULL UNIQUE, agent_id TEXT, token TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS tokens_agent ON tokens(agent_id);
CREATE TABLE IF NOT EXISTS leases (
  id TEXT PRIMARY KEY,
  key TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  lease TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS leases_key ON leases(key);
CREATE INDEX IF NOT EXISTS leases_agent ON leases(agent_id);
CREATE TABLE IF NOT EXISTS nonces (agent_id TEXT NOT NULL, nonce TEXT NOT NULL, result TEXT NOT NULL, PRIMARY KEY (agent_id, nonce));
CREATE TABLE IF NOT EXISTS counters (name TEXT PRIMARY KEY, value INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS settings (name TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS gates (seq INTEGER PRIMARY KEY AUTOINCREMENT, sha TEXT NOT NULL, agent_id TEXT NOT NULL, gate TEXT NOT NULL, UNIQUE (sha, agent_id));
CREATE INDEX IF NOT EXISTS gates_agent ON gates(agent_id, seq);
CREATE TABLE IF NOT EXISTS ledger (seq INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, event TEXT NOT NULL, body TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS probes (prefix TEXT PRIMARY KEY, spec TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS secrets (name TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS grant_targets (resource TEXT PRIMARY KEY, target TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS contacts (agent_id TEXT PRIMARY KEY, last_at INTEGER NOT NULL, via TEXT NOT NULL, dark_since INTEGER);
CREATE TABLE IF NOT EXISTS token_history (token INTEGER PRIMARY KEY, lease_id TEXT NOT NULL, ended TEXT, seq INTEGER NOT NULL, record TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS token_history_open ON token_history(lease_id) WHERE ended IS NULL;
CREATE INDEX IF NOT EXISTS token_history_seq ON token_history(seq, token);
CREATE TABLE IF NOT EXISTS lease_spans (prefix TEXT NOT NULL, key TEXT NOT NULL, agent_id TEXT NOT NULL, seq INTEGER NOT NULL, span TEXT NOT NULL, PRIMARY KEY (prefix, key, agent_id)) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS lease_spans_seq ON lease_spans(seq, key, agent_id);
CREATE TABLE IF NOT EXISTS write_refusals (seq INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, reporter TEXT NOT NULL, nonce TEXT NOT NULL, trusted INTEGER NOT NULL, report TEXT NOT NULL, UNIQUE (reporter, nonce));
CREATE INDEX IF NOT EXISTS write_refusals_ts ON write_refusals(ts);
CREATE INDEX IF NOT EXISTS write_refusals_kept ON write_refusals(trusted, seq);
CREATE TABLE IF NOT EXISTS waits (id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, wait TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS waits_agent ON waits(agent_id);
CREATE TABLE IF NOT EXISTS wait_notices (id TEXT PRIMARY KEY, notice TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS approvals (key TEXT PRIMARY KEY, version INTEGER NOT NULL, record TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS approval_freezes (key TEXT NOT NULL, version INTEGER NOT NULL, entry INTEGER NOT NULL, freeze TEXT NOT NULL, PRIMARY KEY (key, version)) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS approval_freezes_version ON approval_freezes(version, key);
CREATE TABLE IF NOT EXISTS approval_rows (seq INTEGER PRIMARY KEY, ts INTEGER NOT NULL, event TEXT NOT NULL, body TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS ledger_restores ON ledger(seq) WHERE event = 'workspace_restored';
CREATE INDEX IF NOT EXISTS approval_rows_restores ON approval_rows(seq) WHERE event = 'workspace_restored';
`;

/** Counter: how many rows `approval_rows` has. Absent: nobody has counted them yet. */
const APPROVAL_ROW_COUNT = "approval_rows";

/** A change was refused because the workspace is stopped for a restore (docs/issues/078). The API answers 503. */
export class WorkspaceFrozenError extends Error {
  constructor() {
    super("The workspace is being restored.");
    this.name = "WorkspaceFrozenError";
  }
}

/** Approvals and their open freezes. Apart from SqlStore, because a restore reads them before there is an engine (src/do/restore.ts). */
export class SqlApprovals implements ApprovalStore {
  constructor(private readonly sql: SqlStorage) {}

  private records(query: string, ...bindings: unknown[]): ApprovalRecord[] {
    return (this.sql.exec(query, ...bindings).toArray() as { key: string; version: unknown; record: string }[]).map((r) => readApproval(r.key, r.version, r.record, () => this.freezesOf(r.key)));
  }
  getApproval(key: string): ApprovalRecord | undefined { return this.records("SELECT key, version, record FROM approvals WHERE key = ?", key)[0]; }
  listApprovals() { return this.records("SELECT key, version, record FROM approvals ORDER BY key"); }
  putApproval(r: ApprovalRecord) { this.sql.exec("INSERT OR REPLACE INTO approvals (key, version, record) VALUES (?, ?, ?)", r.key, r.version, JSON.stringify(r)); }
  deleteApproval(key: string) { this.sql.exec("DELETE FROM approvals WHERE key = ?", key); }

  private freezes(query: string, ...bindings: unknown[]): Freeze[] {
    return (this.sql.exec(query, ...bindings).toArray() as { version: unknown; key: string; entry: unknown; freeze: string }[]).flatMap((r) => readFreeze(r.key, r.version, r.entry, r.freeze));
  }
  addFreeze({ key, version, entry, ...rest }: Freeze) {
    this.sql.exec("INSERT INTO approval_freezes (version, key, entry, freeze) VALUES (?, ?, ?, ?)", version, key, entry, JSON.stringify(rest));
  }
  listFreezes(key: string, { first, version }: FreezeEntry, before: number, limit: number) {
    return this.freezes("SELECT version, key, entry, freeze FROM approval_freezes WHERE key = ? AND version BETWEEN ? AND ? ORDER BY version DESC LIMIT ?", key, first, Math.min(version, before - 1), limit);
  }
  countFreezes(key: string, { first, version }: FreezeEntry, before: number) {
    return Number(this.sql.exec("SELECT COUNT(*) AS n FROM approval_freezes WHERE key = ? AND version BETWEEN ? AND ?", key, first, Math.min(version, before - 1)).toArray()[0].n);
  }
  freezesOf(key: string) { return this.freezes("SELECT version, key, entry, freeze FROM approval_freezes WHERE key = ? ORDER BY version", key); }
  deleteFreezes(key: string) { this.sql.exec("DELETE FROM approval_freezes WHERE key = ?", key); }
  /** Of all keys, newest first, after the place `before`, `key` (`carryReasons`). */
  newestFreezes(before: number, key: string, limit: number) {
    return this.freezes("SELECT version, key, entry, freeze FROM approval_freezes WHERE (version, key) < (?, ?) ORDER BY version DESC, key DESC LIMIT ?", before, key, limit);
  }
}

export class SqlStore implements Store {
  /**
   * While true no transaction runs, so the engine can change nothing and hand out no fencing token, whichever way
   * it is called. Set for the length of a restore (src/do/restore.ts).
   */
  frozen = false;
  private readonly approvals: SqlApprovals;

  constructor(private readonly storage: DurableObjectStorage) {
    this.approvals = new SqlApprovals(storage.sql);
    for (const stmt of SCHEMA.split(";").map((s) => s.trim()).filter(Boolean)) {
      this.storage.sql.exec(stmt);
    }
    this.migrateNonceStamps();
    this.migrateSignOff();
  }

  /** Contacts gained the time of a sign-off (docs/issues/148). The index that plans the alarm leaves those agents out. */
  private migrateSignOff() {
    const has = this.rows("SELECT 1 FROM pragma_table_info('contacts') WHERE name = 'signed_off_at'").length > 0;
    if (!has) this.storage.sql.exec("ALTER TABLE contacts ADD COLUMN signed_off_at INTEGER");
    this.storage.sql.exec("DROP INDEX IF EXISTS contacts_reachable");
    this.storage.sql.exec("CREATE INDEX IF NOT EXISTS contacts_awake ON contacts(last_at) WHERE dark_since IS NULL AND signed_off_at IS NULL");
  }

  /**
   * Nonce results gained a time stamp (docs/issues/020). Results stored before that are
   * stamped now, so each gets a full window from the upgrade instead of being dropped at once.
   */
  private migrateNonceStamps() {
    const has = this.rows("SELECT 1 FROM pragma_table_info('nonces') WHERE name = 'ts'").length > 0;
    if (!has) {
      this.storage.sql.exec("ALTER TABLE nonces ADD COLUMN ts INTEGER");
      this.storage.sql.exec("UPDATE nonces SET ts = ?", Date.now());
    }
    this.storage.sql.exec("CREATE INDEX IF NOT EXISTS nonces_ts ON nonces(ts)");
  }

  private rows<T = Record<string, SqlStorageValue>>(query: string, ...bindings: unknown[]): T[] {
    return this.storage.sql.exec(query, ...bindings).toArray() as T[];
  }

  transaction<T>(fn: () => T): T {
    if (this.frozen) throw new WorkspaceFrozenError();
    return this.storage.transactionSync(fn);
  }

  getResource(key: string) {
    const r = this.rows<{ spec: string }>("SELECT spec FROM resources WHERE key = ?", key)[0];
    return r ? (JSON.parse(r.spec) as ResourceSpec) : undefined;
  }
  putResource(spec: ResourceSpec) {
    this.storage.sql.exec("INSERT OR REPLACE INTO resources (key, spec) VALUES (?, ?)", spec.key, JSON.stringify(spec));
  }
  listResources() {
    return this.rows<{ spec: string }>("SELECT spec FROM resources ORDER BY key").map((r) => JSON.parse(r.spec) as ResourceSpec);
  }

  getAgent(id: string) {
    const r = this.rows<{ agent: string }>("SELECT agent FROM agents WHERE id = ?", id)[0];
    return r ? (JSON.parse(r.agent) as Agent) : undefined;
  }
  putAgent(agent: Agent) {
    this.storage.sql.exec("INSERT OR REPLACE INTO agents (id, agent) VALUES (?, ?)", agent.id, JSON.stringify(agent));
  }
  listAgents() {
    return this.rows<{ agent: string }>("SELECT agent FROM agents ORDER BY id").map((r) => JSON.parse(r.agent) as Agent);
  }

  // Reachability (docs/issues/019): one row per agent, rewritten on contact at most every few seconds.
  private contacts(query: string, ...bindings: unknown[]): AgentContact[] {
    return this.rows<{ agent_id: string; last_at: number; via: string; dark_since: number | null; signed_off_at: number | null }>(query, ...bindings).map((r) => ({
      agentId: r.agent_id,
      lastContactAt: Number(r.last_at),
      via: r.via,
      ...(r.dark_since === null ? {} : { darkSince: Number(r.dark_since) }),
      ...(r.signed_off_at === null ? {} : { signedOffAt: Number(r.signed_off_at) }),
    }));
  }
  getContact(agentId: string) {
    return this.contacts("SELECT agent_id, last_at, via, dark_since, signed_off_at FROM contacts WHERE agent_id = ?", agentId)[0];
  }
  putContact(c: AgentContact) {
    this.storage.sql.exec(
      "INSERT OR REPLACE INTO contacts (agent_id, last_at, via, dark_since, signed_off_at) VALUES (?, ?, ?, ?, ?)",
      c.agentId, c.lastContactAt, c.via, c.darkSince ?? null, c.signedOffAt ?? null,
    );
  }
  deleteContact(agentId: string) { this.storage.sql.exec("DELETE FROM contacts WHERE agent_id = ?", agentId); }
  listContacts() { return this.contacts("SELECT agent_id, last_at, via, dark_since, signed_off_at FROM contacts ORDER BY agent_id"); }
  earliestReachableContact() {
    const v = this.rows<{ t: number | null }>("SELECT MIN(last_at) AS t FROM contacts WHERE dark_since IS NULL AND signed_off_at IS NULL")[0]?.t;
    return v === null || v === undefined ? undefined : Number(v);
  }

  private tokens(query: string, ...bindings: unknown[]): TokenRecord[] {
    return this.rows<{ token: string }>(query, ...bindings).map((r) => JSON.parse(r.token) as TokenRecord);
  }
  getTokenByHash(hash: string) { return this.tokens("SELECT token FROM tokens WHERE hash = ?", hash)[0]; }
  getToken(id: string) { return this.tokens("SELECT token FROM tokens WHERE id = ?", id)[0]; }
  tokensForAgent(agentId: string) { return this.tokens("SELECT token FROM tokens WHERE agent_id = ?", agentId); }
  listTokens() { return this.tokens("SELECT token FROM tokens ORDER BY id"); }
  putToken(token: TokenRecord) {
    this.storage.sql.exec(
      "INSERT OR REPLACE INTO tokens (id, hash, agent_id, token) VALUES (?, ?, ?, ?)",
      token.id, token.hash, token.agentId ?? null, JSON.stringify(token),
    );
  }

  private leases(query: string, ...bindings: unknown[]): Lease[] {
    return this.rows<{ lease: string }>(query, ...bindings).map((r) => JSON.parse(r.lease) as Lease);
  }
  getLease(id: string) { return this.leases("SELECT lease FROM leases WHERE id = ?", id)[0]; }
  leasesForKey(key: string) { return this.leases("SELECT lease FROM leases WHERE key = ?", key); }
  leasesForAgent(agentId: string) { return this.leases("SELECT lease FROM leases WHERE agent_id = ?", agentId); }
  allLeases() { return this.leases("SELECT lease FROM leases"); }
  putLease(lease: Lease) {
    this.storage.sql.exec(
      "INSERT OR REPLACE INTO leases (id, key, agent_id, lease) VALUES (?, ?, ?, ?)",
      lease.id, lease.key, lease.agentId, JSON.stringify(lease),
    );
  }
  deleteLease(id: string) { this.storage.sql.exec("DELETE FROM leases WHERE id = ?", id); }

  nextFencingToken() {
    this.storage.sql.exec(
      "INSERT INTO counters (name, value) VALUES ('fence', 1) ON CONFLICT(name) DO UPDATE SET value = value + 1",
    );
    return Number(this.rows<{ value: number }>("SELECT value FROM counters WHERE name = 'fence'")[0].value);
  }
  lastFencingToken() { return this.getMeta("fence") ?? 0; }
  raiseFencingFloor(floor: number) {
    this.storage.sql.exec("INSERT INTO counters (name, value) VALUES ('fence', ?) ON CONFLICT(name) DO UPDATE SET value = MAX(value, excluded.value)", floor);
  }

  getSetting(name: string) {
    return this.rows<{ value: string }>("SELECT value FROM settings WHERE name = ?", name)[0]?.value;
  }
  putSetting(name: string, value: string) {
    this.storage.sql.exec("INSERT OR REPLACE INTO settings (name, value) VALUES (?, ?)", name, value);
  }
  deleteSetting(name: string) { this.storage.sql.exec("DELETE FROM settings WHERE name = ?", name); }

  // seq orders results by when they were last written: a replaced result moves to the end.
  putGate(gate: GateRecord) {
    this.storage.sql.exec("DELETE FROM gates WHERE sha = ? AND agent_id = ?", gate.sha, gate.agentId);
    this.storage.sql.exec("INSERT INTO gates (sha, agent_id, gate) VALUES (?, ?, ?)", gate.sha, gate.agentId, JSON.stringify(gate));
  }
  gatesForSha(sha: string) {
    return this.rows<{ gate: string }>("SELECT gate FROM gates WHERE sha = ? ORDER BY seq", sha).map((r) => JSON.parse(r.gate) as GateRecord);
  }
  latestGateBy(agentId: string) {
    const r = this.rows<{ gate: string }>("SELECT gate FROM gates WHERE agent_id = ? ORDER BY seq DESC LIMIT 1", agentId)[0];
    return r ? (JSON.parse(r.gate) as GateRecord) : undefined;
  }
  pruneGates(keep: number) {
    this.storage.sql.exec("DELETE FROM gates WHERE seq NOT IN (SELECT seq FROM gates ORDER BY seq DESC LIMIT ?)", keep);
  }

  getNonceResult(agentId: string, nonce: string) {
    return this.rows<{ result: string }>("SELECT result FROM nonces WHERE agent_id = ? AND nonce = ?", agentId, nonce)[0]?.result;
  }
  putNonceResult(agentId: string, nonce: string, result: string, ts: number) {
    this.storage.sql.exec("INSERT OR REPLACE INTO nonces (agent_id, nonce, result, ts) VALUES (?, ?, ?, ?)", agentId, nonce, result, ts);
  }
  deleteNoncesBefore(ts: number, limit: number) {
    return this.rows(
      "DELETE FROM nonces WHERE rowid IN (SELECT rowid FROM nonces WHERE ts < ? ORDER BY ts LIMIT ?) RETURNING 1", ts, limit,
    ).length;
  }
  oldestNonceAt() {
    const v = this.rows<{ ts: number | null }>("SELECT MIN(ts) AS ts FROM nonces")[0]?.ts;
    return v === null || v === undefined ? undefined : Number(v);
  }

  appendLedger(event: LedgerEvent) {
    const { ts, event: name, ...rest } = event;
    return Number(this.rows<{ seq: number }>("INSERT INTO ledger (ts, event, body) VALUES (?, ?, ?) RETURNING seq", ts, name, JSON.stringify(rest))[0].seq);
  }

  // Token history (docs/issues/129).
  private fenceRecords(query: string, ...bindings: unknown[]): FenceRecord[] {
    return this.rows<{ record: string }>(query, ...bindings).map((r) => JSON.parse(r.record) as FenceRecord);
  }
  getFenceRecord(token: number) { return this.fenceRecords("SELECT record FROM token_history WHERE token = ?", token)[0]; }
  putFenceRecord(r: FenceRecord) {
    this.storage.sql.exec(
      "INSERT OR REPLACE INTO token_history (token, lease_id, ended, seq, record) VALUES (?, ?, ?, ?, ?)",
      r.token, r.leaseId, r.ended ?? null, r.seq, JSON.stringify(r),
    );
  }
  openFenceRecord(leaseId: string) {
    return this.fenceRecords("SELECT record FROM token_history WHERE lease_id = ? AND ended IS NULL", leaseId)[0];
  }
  deleteFenceRecords(tokens: number[]) {
    for (const t of tokens) this.storage.sql.exec("DELETE FROM token_history WHERE token = ?", t);
  }
  listFenceRecords(after: FenceRecord | undefined, limit: number) {
    return this.fenceRecords("SELECT record FROM token_history WHERE (seq, token) > (?, ?) ORDER BY seq, token LIMIT ?", after?.seq ?? -1, after?.token ?? 0, limit);
  }

  private grantSpans(query: string, ...bindings: unknown[]): GrantSpan[] {
    return this.rows<{ span: string }>(query, ...bindings).map((r) => JSON.parse(r.span) as GrantSpan);
  }
  getGrantSpan(key: string, agentId: string) {
    return this.grantSpans("SELECT span FROM lease_spans WHERE prefix = ? AND key = ? AND agent_id = ?", spanPrefix(key), key, agentId)[0];
  }
  putGrantSpan(s: GrantSpan) {
    this.storage.sql.exec(
      "INSERT OR REPLACE INTO lease_spans (prefix, key, agent_id, seq, span) VALUES (?, ?, ?, ?, ?)",
      s.prefix, s.key, s.agentId, s.seq, JSON.stringify(s),
    );
  }
  deleteGrantSpans(spans: GrantSpan[]) {
    for (const s of spans) this.storage.sql.exec("DELETE FROM lease_spans WHERE prefix = ? AND key = ? AND agent_id = ?", s.prefix, s.key, s.agentId);
  }
  listGrantSpans(after: GrantSpan | undefined, limit: number) {
    return this.grantSpans(
      "SELECT span FROM lease_spans WHERE (seq, key, agent_id) > (?, ?, ?) ORDER BY seq, key, agent_id LIMIT ?",
      after?.seq ?? -1, after?.key ?? "", after?.agentId ?? "", limit,
    );
  }
  grantSpansAt(prefixes: string[]) {
    const out: GrantSpan[] = [];
    for (let i = 0; i < prefixes.length; i += 50) {
      const chunk = prefixes.slice(i, i + 50);
      out.push(...this.grantSpans(`SELECT span FROM lease_spans WHERE prefix IN (${chunk.map(() => "?").join(",")})`, ...chunk));
    }
    return out;
  }

  // Refused writes (docs/issues/130).
  private refusals(query: string, ...bindings: unknown[]): RefusedWrite[] {
    return this.rows<{ seq: number; report: string }>(query, ...bindings).map((r) => ({ seq: Number(r.seq), ...JSON.parse(r.report) }) as RefusedWrite);
  }
  refusalByNonce(reporter: string, nonce: string) {
    return this.refusals("SELECT seq, report FROM write_refusals WHERE reporter = ? AND nonce = ?", reporter, nonce)[0];
  }
  addRefusal(report: Omit<RefusedWrite, "seq">, nonce: string): RefusedWrite {
    const { seq } = this.rows<{ seq: number }>(
      "INSERT INTO write_refusals (ts, reporter, nonce, trusted, report) VALUES (?, ?, ?, ?, ?) RETURNING seq",
      report.reportedAt, report.enforcementPoint, nonce, isTrustedReport(report) ? 1 : 0, JSON.stringify(report),
    )[0];
    return { seq: Number(seq), ...report };
  }
  listRefusals(since: number, limit: number, before: number = Number.MAX_SAFE_INTEGER) {
    return this.refusals("SELECT seq, report FROM write_refusals WHERE seq < ? AND ts > ? ORDER BY seq DESC LIMIT ?", before, since, limit);
  }
  capRefusals(trusted: boolean, keep: number) {
    const kind = trusted ? 1 : 0;
    this.storage.sql.exec(
      "DELETE FROM write_refusals WHERE trusted = ? AND seq <= (SELECT seq FROM write_refusals WHERE trusted = ? ORDER BY seq DESC LIMIT 1 OFFSET ?)", kind, kind, keep,
    );
  }
  deleteRefusalsUpTo(line: number) {
    return this.rows("DELETE FROM write_refusals WHERE ts <= ? RETURNING 1", line).length;
  }
  oldestRefusalAt() {
    const v = this.rows<{ ts: number | null }>("SELECT MIN(ts) AS ts FROM write_refusals")[0]?.ts;
    return v === null || v === undefined ? undefined : Number(v);
  }

  // Waiting agents (docs/design.md "Waiting agents"). The address holds a secret URL, so it is kept with the secrets.
  private waits(query: string, ...bindings: unknown[]): WaitRecord[] {
    return this.rows<{ wait: string }>(query, ...bindings).map((r) => JSON.parse(r.wait) as WaitRecord);
  }
  getWait(id: string) { return this.waits("SELECT wait FROM waits WHERE id = ?", id)[0]; }
  waitsForAgent(agentId: string) { return this.waits("SELECT wait FROM waits WHERE agent_id = ?", agentId); }
  listWaits() { return this.waits("SELECT wait FROM waits"); }
  putWait(w: WaitRecord) {
    this.storage.sql.exec("INSERT OR REPLACE INTO waits (id, agent_id, wait) VALUES (?, ?, ?)", w.id, w.agentId, JSON.stringify(w));
  }
  deleteWait(id: string) { this.storage.sql.exec("DELETE FROM waits WHERE id = ?", id); }
  private notices(query: string, ...bindings: unknown[]): NoticeRecord[] {
    return this.rows<{ notice: string }>(query, ...bindings).map((r) => JSON.parse(r.notice) as NoticeRecord);
  }
  getNotice(id: string) { return this.notices("SELECT notice FROM wait_notices WHERE id = ?", id)[0]; }
  listNotices() { return this.notices("SELECT notice FROM wait_notices"); }
  putNotice(n: NoticeRecord) {
    this.storage.sql.exec("INSERT OR REPLACE INTO wait_notices (id, notice) VALUES (?, ?)", n.id, JSON.stringify(n));
  }
  deleteNotice(id: string) { this.storage.sql.exec("DELETE FROM wait_notices WHERE id = ?", id); }
  getNoticeAddress() {
    const row = this.rows<{ value: string }>("SELECT value FROM secrets WHERE name = 'notice_address'")[0];
    return row && (JSON.parse(row.value) as NoticeAddressRecord);
  }
  putNoticeAddress(address: NoticeAddressRecord) {
    this.storage.sql.exec("INSERT OR REPLACE INTO secrets (name, value) VALUES ('notice_address', ?)", JSON.stringify(address));
  }
  deleteNoticeAddress() { this.storage.sql.exec("DELETE FROM secrets WHERE name = 'notice_address'"); }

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

  raiseLedgerFloor(floor: number) {
    if (floor <= (this.ledgerBounds()?.maxSeq ?? 0)) return;
    // AUTOINCREMENT remembers the highest number ever used, even by a row that is gone.
    this.storage.sql.exec("INSERT INTO ledger (seq, ts, event, body) VALUES (?, 0, 'floor', '{}')", floor);
    this.storage.sql.exec("DELETE FROM ledger WHERE seq = ?", floor);
  }
  private events(query: string, ...bindings: unknown[]): LedgerEvent[] {
    return this.rows<{ seq: number; ts: number; event: string; body: string }>(query, ...bindings)
      .map((r) => ({ seq: r.seq, ts: r.ts, event: r.event, ...JSON.parse(r.body) }) as LedgerEvent);
  }
  readLedger(sinceSeq = 0, limit = 500) {
    // SQLite merges the two by their primary keys, so it reads no more of either than it needs.
    return this.events(
      "SELECT seq, ts, event, body FROM ledger WHERE seq > ? UNION ALL SELECT seq, ts, event, body FROM approval_rows WHERE seq > ? ORDER BY seq LIMIT ?",
      sinceSeq, sinceSeq, limit,
    );
  }
  readLedgerTable(sinceSeq: number, limit: number) {
    return this.events("SELECT seq, ts, event, body FROM ledger WHERE seq > ? ORDER BY seq LIMIT ?", sinceSeq, limit);
  }
  ledgerRowsAt(seqs: number[]) {
    return this.inChunks(seqs, (marks, chunk) => this.events(
      `SELECT seq, ts, event, body FROM ledger WHERE seq IN (${marks}) UNION ALL SELECT seq, ts, event, body FROM approval_rows WHERE seq IN (${marks})`, ...chunk, ...chunk,
    ));
  }

  // Approval rows past the ledger's own limits (docs/design.md "Retention").
  moveToApprovalRows(seqs: number[]) {
    const before = this.approvalRowCount();
    const moved = this.inChunks(seqs, (marks, chunk) => this.rows(
      `INSERT OR IGNORE INTO approval_rows (seq, ts, event, body) SELECT seq, ts, event, body FROM ledger WHERE seq IN (${marks}) RETURNING 1`, ...chunk,
    ));
    this.deleteLedgerRows(seqs);
    this.putMeta(APPROVAL_ROW_COUNT, before + moved.length);
  }
  readApprovalRows(sinceSeq: number, limit: number) {
    return this.events("SELECT seq, ts, event, body FROM approval_rows WHERE seq > ? ORDER BY seq LIMIT ?", sinceSeq, limit);
  }
  approvalRowCount() {
    return this.getMeta(APPROVAL_ROW_COUNT) ?? Number(this.rows<{ n: number }>("SELECT COUNT(*) AS n FROM approval_rows")[0].n);
  }
  deleteApprovalRows(seqs: number[]) {
    if (seqs.length === 0) return;
    const before = this.approvalRowCount();
    const gone = this.inChunks(seqs, (marks, chunk) => this.rows(`DELETE FROM approval_rows WHERE seq IN (${marks}) RETURNING 1`, ...chunk));
    this.putMeta(APPROVAL_ROW_COUNT, before - gone.length);
  }
  newestRestoreSeq() {
    const v = this.rows<{ v: number | null }>(
      "SELECT MAX(seq) AS v FROM (SELECT MAX(seq) AS seq FROM ledger WHERE event = 'workspace_restored' UNION ALL SELECT MAX(seq) FROM approval_rows WHERE event = 'workspace_restored')",
    )[0]?.v;
    return v === null || v === undefined ? undefined : Number(v);
  }

  listProbes() {
    return this.rows<{ spec: string }>("SELECT spec FROM probes ORDER BY prefix").map((r) => JSON.parse(r.spec) as ProbeSpec);
  }
  putProbe(spec: ProbeSpec) {
    this.storage.sql.exec("INSERT OR REPLACE INTO probes (prefix, spec) VALUES (?, ?)", spec.prefix, JSON.stringify(spec));
  }
  deleteProbe(prefix: string) { this.storage.sql.exec("DELETE FROM probes WHERE prefix = ?", prefix); }
  getProbeSecret() {
    return this.rows<{ value: string }>("SELECT value FROM secrets WHERE name = 'probe'")[0]?.value;
  }
  putProbeSecret(secret: string) {
    this.storage.sql.exec("INSERT OR REPLACE INTO secrets (name, value) VALUES ('probe', ?)", secret);
  }
  getGrantTarget(resource: string) {
    const row = this.rows<{ target: string }>("SELECT target FROM grant_targets WHERE resource = ?", resource)[0];
    return row && (JSON.parse(row.target) as GrantTarget);
  }
  listGrantTargets() {
    return this.rows<{ target: string }>("SELECT target FROM grant_targets ORDER BY resource").map((r) => JSON.parse(r.target) as GrantTarget);
  }
  putGrantTarget(target: GrantTarget) {
    this.storage.sql.exec("INSERT OR REPLACE INTO grant_targets (resource, target) VALUES (?, ?)", target.resource, JSON.stringify(target));
  }
  deleteGrantTarget(resource: string) { this.storage.sql.exec("DELETE FROM grant_targets WHERE resource = ?", resource); }
  ledgerBounds() {
    // Asked for together in one SELECT, SQLite reads every row to find them.
    const r = this.rows<{ lo: number | null; hi: number | null }>("SELECT (SELECT MIN(seq) FROM ledger) AS lo, (SELECT MAX(seq) FROM ledger) AS hi")[0];
    return r && r.lo !== null && r.hi !== null ? { minSeq: Number(r.lo), maxSeq: Number(r.hi) } : undefined;
  }
  highestLedgerRow() {
    return Number(this.rows<{ v: number | null }>("SELECT MAX(seq) AS v FROM (SELECT MAX(seq) AS seq FROM ledger UNION ALL SELECT MAX(seq) FROM approval_rows)")[0].v ?? 0);
  }
  deleteLedgerRows(seqs: number[]) {
    this.inChunks(seqs, (marks, chunk) => (this.storage.sql.exec(`DELETE FROM ledger WHERE seq IN (${marks})`, ...chunk), []));
  }
  /** Bound parameters are capped per statement, so long lists go in chunks. `marks`: as many question marks as the chunk has numbers. */
  private inChunks<T>(seqs: number[], run: (marks: string, chunk: number[]) => T[]): T[] {
    const out: T[] = [];
    for (let i = 0; i < seqs.length; i += 50) {
      const chunk = seqs.slice(i, i + 50);
      out.push(...run(chunk.map(() => "?").join(","), chunk));
    }
    return out;
  }

  getMeta(name: string) {
    const r = this.rows<{ value: number }>("SELECT value FROM counters WHERE name = ?", name)[0];
    return r ? Number(r.value) : undefined;
  }
  putMeta(name: string, value: number) {
    this.storage.sql.exec("INSERT OR REPLACE INTO counters (name, value) VALUES (?, ?)", name, value);
  }
}
