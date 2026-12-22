import type { RestoreRecord } from "../core/restore";
import type { WebhookDelivery, WebhookRecord } from "../core/tenant-webhook";
import type { PendingInstallation, TenantEvent, TenantEventName, TenantRecord, TenantStore, WorkspaceRecord } from "../core/tenancy";

// TenantStore backed by the registry Durable Object's SQLite storage (docs/issues/049).
// transaction() uses transactionSync, so a tenant change and its event commit together.

const SCHEMA = `
CREATE TABLE IF NOT EXISTS tenants (id TEXT PRIMARY KEY, record TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS workspaces (tenant_id TEXT NOT NULL, name TEXT NOT NULL, record TEXT NOT NULL, PRIMARY KEY (tenant_id, name));
CREATE TABLE IF NOT EXISTS installations (installation_id INTEGER PRIMARY KEY, tenant_id TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS installations_tenant ON installations(tenant_id);
CREATE TABLE IF NOT EXISTS events (seq INTEGER PRIMARY KEY AUTOINCREMENT, tenant_id TEXT NOT NULL, event TEXT NOT NULL, body TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS events_tenant ON events(tenant_id, seq);
CREATE TABLE IF NOT EXISTS pending_installations (installation_id INTEGER PRIMARY KEY, record TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS restores (tenant_id TEXT NOT NULL, workspace TEXT NOT NULL, object_id TEXT NOT NULL UNIQUE, record TEXT NOT NULL, PRIMARY KEY (tenant_id, workspace));
CREATE TABLE IF NOT EXISTS webhooks (tenant_id TEXT PRIMARY KEY, record TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS webhook_queue (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, next_at INTEGER NOT NULL, record TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS webhook_queue_tenant ON webhook_queue(tenant_id);
CREATE INDEX IF NOT EXISTS webhook_queue_due ON webhook_queue(next_at);
`;

export class TenantSqlStore implements TenantStore {
  constructor(private readonly storage: DurableObjectStorage) {
    for (const stmt of SCHEMA.split(";").map((s) => s.trim()).filter(Boolean)) this.storage.sql.exec(stmt);
  }

  private rows<T = Record<string, SqlStorageValue>>(query: string, ...bindings: unknown[]): T[] {
    return this.storage.sql.exec(query, ...bindings).toArray() as T[];
  }

  /** A notice was queued in the transaction now running (docs/issues/074). */
  private noticeQueued = false;

  transaction<T>(fn: () => T): T {
    this.noticeQueued = false;
    const result = this.storage.transactionSync(fn);
    // No await since the commit, so the platform writes the alarm together with the notice: neither is stored alone.
    if (this.noticeQueued) void this.storage.setAlarm(Date.now());
    return result;
  }

  getTenant(id: string) {
    const r = this.rows<{ record: string }>("SELECT record FROM tenants WHERE id = ?", id)[0];
    return r ? (JSON.parse(r.record) as TenantRecord) : undefined;
  }
  putTenant(record: TenantRecord) {
    this.storage.sql.exec("INSERT OR REPLACE INTO tenants (id, record) VALUES (?, ?)", record.id, JSON.stringify(record));
  }
  listTenants() {
    return this.rows<{ record: string }>("SELECT record FROM tenants ORDER BY id").map((r) => JSON.parse(r.record) as TenantRecord);
  }

  getWorkspace(tenantId: string, name: string) {
    const r = this.rows<{ record: string }>("SELECT record FROM workspaces WHERE tenant_id = ? AND name = ?", tenantId, name)[0];
    return r ? (JSON.parse(r.record) as WorkspaceRecord) : undefined;
  }
  putWorkspace(record: WorkspaceRecord) {
    this.storage.sql.exec("INSERT OR REPLACE INTO workspaces (tenant_id, name, record) VALUES (?, ?, ?)", record.tenantId, record.name, JSON.stringify(record));
  }
  listWorkspaces(tenantId: string) {
    return this.rows<{ record: string }>("SELECT record FROM workspaces WHERE tenant_id = ? ORDER BY name", tenantId).map((r) => JSON.parse(r.record) as WorkspaceRecord);
  }
  countWorkspaces(tenantId: string) {
    return Number(this.rows<{ n: number }>("SELECT COUNT(*) AS n FROM workspaces WHERE tenant_id = ?", tenantId)[0]?.n ?? 0);
  }

  getInstallation(installationId: number) {
    return this.rows<{ tenant_id: string }>("SELECT tenant_id FROM installations WHERE installation_id = ?", installationId)[0]?.tenant_id;
  }
  putInstallation(installationId: number, tenantId: string) {
    this.storage.sql.exec("INSERT OR REPLACE INTO installations (installation_id, tenant_id) VALUES (?, ?)", installationId, tenantId);
  }
  deleteInstallation(installationId: number) {
    this.storage.sql.exec("DELETE FROM installations WHERE installation_id = ?", installationId);
  }
  installationsOf(tenantId: string) {
    return this.rows<{ installation_id: number }>("SELECT installation_id FROM installations WHERE tenant_id = ? ORDER BY installation_id", tenantId).map((r) => Number(r.installation_id));
  }

  appendEvent(event: TenantEvent) {
    return Number(this.rows<{ seq: number }>("INSERT INTO events (tenant_id, event, body) VALUES (?, ?, ?) RETURNING seq", event.tenantId, event.event, JSON.stringify(event))[0].seq);
  }
  readEvents(tenantId: string | undefined, sinceSeq: number, limit: number) {
    const rows =
      tenantId === undefined
        ? this.rows<{ seq: number; body: string }>("SELECT seq, body FROM events WHERE seq > ? ORDER BY seq LIMIT ?", sinceSeq, limit)
        : this.rows<{ seq: number; body: string }>("SELECT seq, body FROM events WHERE tenant_id = ? AND seq > ? ORDER BY seq LIMIT ?", tenantId, sinceSeq, limit);
    return rows.map((r) => ({ ...(JSON.parse(r.body) as TenantEvent), seq: Number(r.seq) }));
  }

  // Deletion (docs/issues/071).
  deleteTenant(id: string) {
    this.storage.sql.exec("DELETE FROM tenants WHERE id = ?", id);
  }
  deleteWorkspace(tenantId: string, name: string) {
    this.storage.sql.exec("DELETE FROM workspaces WHERE tenant_id = ? AND name = ?", tenantId, name);
  }
  deleteEventsExcept(tenantId: string, keep: TenantEventName) {
    this.storage.sql.exec("DELETE FROM events WHERE tenant_id = ? AND event <> ?", tenantId, keep);
  }
  latestEventSeq(tenantId: string, event: TenantEventName) {
    const v = this.rows<{ seq: number | null }>("SELECT MAX(seq) AS seq FROM events WHERE tenant_id = ? AND event = ?", tenantId, event)[0]?.seq;
    return v === null || v === undefined ? undefined : Number(v);
  }

  // The latest restore of each workspace (docs/issues/078).
  private restore(query: string, ...bindings: unknown[]) {
    const r = this.rows<{ record: string }>(query, ...bindings)[0];
    return r ? (JSON.parse(r.record) as RestoreRecord) : undefined;
  }
  getRestore(tenantId: string, workspace: string) { return this.restore("SELECT record FROM restores WHERE tenant_id = ? AND workspace = ?", tenantId, workspace); }
  getRestoreByObject(objectId: string) { return this.restore("SELECT record FROM restores WHERE object_id = ?", objectId); }
  putRestore(r: RestoreRecord) {
    this.storage.sql.exec("INSERT OR REPLACE INTO restores (tenant_id, workspace, object_id, record) VALUES (?, ?, ?, ?)", r.tenantId, r.workspace, r.objectId, JSON.stringify(r));
  }
  deleteRestore(tenantId: string, workspace: string) {
    this.storage.sql.exec("DELETE FROM restores WHERE tenant_id = ? AND workspace = ?", tenantId, workspace);
  }

  // Security webhooks and their queue (docs/issues/074).
  getWebhook(tenantId: string) {
    const r = this.rows<{ record: string }>("SELECT record FROM webhooks WHERE tenant_id = ?", tenantId)[0];
    return r ? (JSON.parse(r.record) as WebhookRecord) : undefined;
  }
  putWebhook(record: WebhookRecord) {
    this.storage.sql.exec("INSERT OR REPLACE INTO webhooks (tenant_id, record) VALUES (?, ?)", record.tenantId, JSON.stringify(record));
  }
  deleteWebhook(tenantId: string) {
    this.storage.sql.exec("DELETE FROM webhooks WHERE tenant_id = ?", tenantId);
  }
  private deliveries(query: string, ...bindings: unknown[]) {
    return this.rows<{ record: string }>(query, ...bindings).map((r) => JSON.parse(r.record) as WebhookDelivery);
  }
  getDelivery(id: string) { return this.deliveries("SELECT record FROM webhook_queue WHERE id = ?", id)[0]; }
  putDelivery(d: WebhookDelivery) {
    this.storage.sql.exec("INSERT OR REPLACE INTO webhook_queue (id, tenant_id, next_at, record) VALUES (?, ?, ?, ?)", d.body.id, d.body.tenantId, d.nextAt, JSON.stringify(d));
    if (d.attempts === 0) this.noticeQueued = true;
  }
  deleteDelivery(id: string) {
    this.storage.sql.exec("DELETE FROM webhook_queue WHERE id = ?", id);
  }
  deliveriesOf(tenantId: string) { return this.deliveries("SELECT record FROM webhook_queue WHERE tenant_id = ?", tenantId); }
  dueDeliveries(now: number) { return this.deliveries("SELECT record FROM webhook_queue WHERE next_at <= ?", now); }
  nextDeliveryAt() {
    const at = this.rows<{ at: number | null }>("SELECT MIN(next_at) AS at FROM webhook_queue")[0]?.at;
    return at === null || at === undefined ? undefined : Number(at);
  }

  // GitHub installations no tenant owns yet (docs/issues/071, for the installation lifecycle of docs/issues/076).
  getPendingInstallation(installationId: number) {
    const r = this.rows<{ record: string }>("SELECT record FROM pending_installations WHERE installation_id = ?", installationId)[0];
    return r ? (JSON.parse(r.record) as PendingInstallation) : undefined;
  }
  putPendingInstallation(record: PendingInstallation) {
    this.storage.sql.exec("INSERT OR REPLACE INTO pending_installations (installation_id, record) VALUES (?, ?)", record.installationId, JSON.stringify(record));
  }
  deletePendingInstallation(installationId: number) {
    this.storage.sql.exec("DELETE FROM pending_installations WHERE installation_id = ?", installationId);
  }
  listPendingInstallations() {
    return this.rows<{ record: string }>("SELECT record FROM pending_installations ORDER BY installation_id").map((r) => JSON.parse(r.record) as PendingInstallation);
  }
}
