import type { Store } from "../core/store";
import type { Agent, GateRecord, Lease, LedgerEvent, ProbeSpec, ResourceSpec, TokenRecord } from "../core/types";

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
`;

export class SqlStore implements Store {
  constructor(private readonly storage: DurableObjectStorage) {
    for (const stmt of SCHEMA.split(";").map((s) => s.trim()).filter(Boolean)) {
      this.storage.sql.exec(stmt);
    }
  }

  private rows<T = Record<string, SqlStorageValue>>(query: string, ...bindings: unknown[]): T[] {
    return this.storage.sql.exec(query, ...bindings).toArray() as T[];
  }

  transaction<T>(fn: () => T): T {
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

  getSetting(name: string) {
    return this.rows<{ value: string }>("SELECT value FROM settings WHERE name = ?", name)[0]?.value;
  }
  putSetting(name: string, value: string) {
    this.storage.sql.exec("INSERT OR REPLACE INTO settings (name, value) VALUES (?, ?)", name, value);
  }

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
  putNonceResult(agentId: string, nonce: string, result: string) {
    this.storage.sql.exec("INSERT OR REPLACE INTO nonces (agent_id, nonce, result) VALUES (?, ?, ?)", agentId, nonce, result);
  }

  appendLedger(event: LedgerEvent) {
    const { ts, event: name, ...rest } = event;
    this.storage.sql.exec("INSERT INTO ledger (ts, event, body) VALUES (?, ?, ?)", ts, name, JSON.stringify(rest));
  }
  readLedger(sinceSeq = 0, limit = 500) {
    return this.rows<{ seq: number; ts: number; event: string; body: string }>(
      "SELECT seq, ts, event, body FROM ledger WHERE seq > ? ORDER BY seq LIMIT ?", sinceSeq, limit,
    ).map((r) => ({ seq: r.seq, ts: r.ts, event: r.event, ...JSON.parse(r.body) }) as LedgerEvent);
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
}
