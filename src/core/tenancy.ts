// Tenants (docs/issues/049, docs/design.md "Tenants"): an isolation boundary above workspaces.
//
// A tenant owns a set of workspaces. The tenant directory (this file) is the only place that
// says which tenants and workspaces exist, who administers each tenant, and which GitHub App
// installation belongs to which tenant. Like the engine it is runtime-agnostic: it runs over a
// TenantStore, in memory in unit tests and in a Durable Object's SQLite in the service.
//
// Isolation is enforced twice, in different places, so one bug cannot cross tenants:
//   1. The Worker (src/tenancy/gateway.ts) asks the directory before it routes a request, and
//      derives the workspace's Durable Object name from the tenant and the workspace.
//   2. Each workspace's Coordinator remembers the one tenant it belongs to and refuses a
//      request stamped with any other (the engine's bindTenant, authenticate).
//
// No Cloudflare imports: unit tests run this in Node.

import { checkLabel } from "./limits";

/**
 * The tenant every workspace that existed before tenants belongs to. Its workspaces keep their
 * Durable Object names, so upgrading moves nothing. It needs no record: it always exists, is
 * administered with the deployment secret (as before tenants), and cannot be suspended.
 */
export const DEFAULT_TENANT = "default";

/** Set by the Worker on every request it forwards to a Coordinator; any value a client sends is removed first. */
export const TENANT_HEADER = "x-alm-tenant";
/** Set by the Worker when it has authenticated the tenant's administrator. Carries that tenant's id. */
export const TENANT_ADMIN_HEADER = "x-alm-tenant-admin";

export const TENANT_ID = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;
export const WORKSPACE_NAME = /^[A-Za-z0-9._-]{1,128}$/;
/** Ids that cannot name a tenant: the default tenant, and words that appear in routes. */
const RESERVED_TENANTS: ReadonlySet<string> = new Set([DEFAULT_TENANT, "operator", "tenants", "workspaces", "system", "admin"]);

/** A fixed sanity bound on one tenant's workspaces. It is not a quota: per-tenant limits are deferred (issue 049). */
export const MAX_WORKSPACES_PER_TENANT = 200;
export const MAX_INSTALLATIONS_PER_TENANT = 20;
const EVENT_READ_LIMIT = 500;

/** Events the directory writes, one transaction with the change (design invariant 7, for tenants). */
export const TENANT_EVENTS = [
  "tenant_created",
  "tenant_suspended",
  "tenant_resumed",
  "tenant_credential_rotated",
  "workspace_created",
  "installation_bound",
  "installation_unbound",
] as const;
export type TenantEventName = (typeof TENANT_EVENTS)[number];

export type TenantStatus = "active" | "suspended";

export interface TenantRecord {
  id: string;
  label?: string;
  status: TenantStatus;
  /** SHA-256 of the tenant-admin credential. The secret is shown once and never stored. */
  credentialHash: string;
  createdAt: number;
  credentialRotatedAt: number;
}

/** A tenant as listed: no credential hash. */
export interface TenantInfo {
  id: string;
  label?: string;
  status: TenantStatus;
  createdAt: number;
  credentialRotatedAt: number;
  workspaceCount: number;
  installations: number[];
}

export interface WorkspaceRecord {
  tenantId: string;
  name: string;
  createdAt: number;
}

/** Who did it, for a tenant event. Holds ids only, never a secret or hash. */
export type TenantActorRecord = { role: "operator" } | { role: "open" } | { role: "tenant_admin"; tenantId: string };

export interface TenantEvent {
  seq?: number;
  ts: number;
  event: TenantEventName;
  tenantId: string;
  workspace?: string;
  installationId?: number;
  actor: TenantActorRecord;
  detail?: string;
}

/**
 * Who is asking the directory. The Worker verified `operator` against the deployment secret.
 * A `tenant_admin` carries the hash of the credential it presented, and the directory checks it
 * against the stored one itself, so a caller cannot claim to be a tenant's administrator.
 * `open` is local development with no deployment secret.
 */
export type TenantCaller = { role: "operator" } | { role: "open" } | { role: "tenant_admin"; tenantId: string; credentialHash: string };

export type TenantErrorCode = "unauthorized" | "forbidden" | "not_found" | "conflict" | "invalid_input" | "limit";

export class TenantError extends Error {
  constructor(readonly code: TenantErrorCode, message: string) {
    super(message);
    this.name = "TenantError";
  }
}

/** What the Worker needs to route one request. See TenantDirectory.resolve. */
export interface Resolution {
  tenant: "unknown" | TenantStatus;
  /** The workspace exists in this tenant. */
  workspace: boolean;
  /** The presented credential is this tenant's administrator credential. */
  admin: boolean;
}

export interface TenantStore {
  transaction<T>(fn: () => T): T;
  getTenant(id: string): TenantRecord | undefined;
  putTenant(record: TenantRecord): void;
  listTenants(): TenantRecord[];
  getWorkspace(tenantId: string, name: string): WorkspaceRecord | undefined;
  putWorkspace(record: WorkspaceRecord): void;
  listWorkspaces(tenantId: string): WorkspaceRecord[];
  countWorkspaces(tenantId: string): number;
  getInstallation(installationId: number): string | undefined;
  putInstallation(installationId: number, tenantId: string): void;
  deleteInstallation(installationId: number): void;
  installationsOf(tenantId: string): number[];
  appendEvent(event: TenantEvent): void;
  readEvents(tenantId: string | undefined, sinceSeq: number, limit: number): TenantEvent[];
}

/** The name of a workspace's Durable Object. Never derived from a client-chosen string alone. */
export function doNameFor(tenantId: string, workspace: string): string {
  if (tenantId === DEFAULT_TENANT) return workspace; // the names that existed before tenants
  // A workspace name cannot contain ":", so no default-tenant name equals a tenant's name.
  return `${tenantId}:${workspace}`;
}

/** The tenant a Durable Object name belongs to: the inverse of doNameFor. A name with no ':' is a default-tenant workspace. */
export function tenantOfDoName(name: string): string {
  const i = name.indexOf(":");
  return i < 0 ? DEFAULT_TENANT : name.slice(0, i);
}

export function checkTenantId(value: unknown): string {
  if (typeof value !== "string" || !TENANT_ID.test(value)) {
    throw new TenantError("invalid_input", "A tenant id is 1 to 40 characters: lower-case letters, digits and hyphens, not starting or ending with a hyphen.");
  }
  if (RESERVED_TENANTS.has(value)) throw new TenantError("invalid_input", `'${value}' is reserved and cannot name a tenant.`);
  return value;
}

export function checkWorkspaceName(value: unknown): string {
  if (typeof value !== "string" || !WORKSPACE_NAME.test(value)) {
    throw new TenantError("invalid_input", "A workspace name is 1 to 128 characters from letters, digits, '.', '_' and '-'.");
  }
  return value;
}

function checkInstallation(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    throw new TenantError("invalid_input", "installationId must be a positive integer.");
  }
  return value;
}

export function equalHashes(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export class TenantDirectory {
  constructor(private readonly store: TenantStore, private readonly now: () => number = Date.now) {}

  // ----- Who may do what -----

  private isOperator(by: TenantCaller): boolean {
    return by.role === "operator" || by.role === "open";
  }

  private requireOperator(by: TenantCaller): void {
    if (!this.isOperator(by)) throw new TenantError("forbidden", "Only the operator may do this.");
  }

  /** The tenant's own administrator: the credential must match the stored one. Open mode counts, for local development. */
  private requireTenantAdmin(tenantId: string, by: TenantCaller): TenantRecord {
    const tenant = this.store.getTenant(tenantId);
    if (by.role === "operator") throw new TenantError("forbidden", "The operator secret has no access to a tenant's workspaces. The tenant's administrator does that.");
    if (by.role === "open") {
      if (!tenant) throw new TenantError("not_found", "No such tenant.");
      return tenant;
    }
    if (!tenant || by.tenantId !== tenantId || !equalHashes(by.credentialHash, tenant.credentialHash)) {
      throw new TenantError("unauthorized", "Invalid tenant credential.");
    }
    return tenant;
  }

  private actorOf(by: TenantCaller): TenantActorRecord {
    return by.role === "tenant_admin" ? { role: "tenant_admin", tenantId: by.tenantId } : { role: by.role };
  }

  private info(t: TenantRecord): TenantInfo {
    return {
      id: t.id,
      ...(t.label !== undefined ? { label: t.label } : {}),
      status: t.status,
      createdAt: t.createdAt,
      credentialRotatedAt: t.credentialRotatedAt,
      workspaceCount: this.store.countWorkspaces(t.id),
      installations: this.store.installationsOf(t.id),
    };
  }

  // ----- Tenant lifecycle: operator -----

  /** Creates a tenant with its administrator credential (already hashed by the adapter). */
  createTenant(input: { id: unknown; label?: unknown; credentialHash: string }, by: TenantCaller): TenantInfo {
    this.requireOperator(by);
    const id = checkTenantId(input.id);
    const label = checkLabel(input.label);
    return this.store.transaction(() => {
      if (this.store.getTenant(id)) throw new TenantError("conflict", "That tenant already exists.");
      const now = this.now();
      const record: TenantRecord = { id, ...(label !== undefined ? { label } : {}), status: "active", credentialHash: input.credentialHash, createdAt: now, credentialRotatedAt: now };
      this.store.putTenant(record);
      this.store.appendEvent({ ts: now, event: "tenant_created", tenantId: id, actor: this.actorOf(by) });
      return this.info(record);
    });
  }

  listTenants(by: TenantCaller): TenantInfo[] {
    this.requireOperator(by);
    return this.store.listTenants().map((t) => this.info(t));
  }

  /** Suspends or resumes a tenant. Idempotent: no change writes no event. */
  setStatus(tenantId: string, status: TenantStatus, by: TenantCaller): TenantInfo {
    this.requireOperator(by);
    return this.store.transaction(() => {
      const t = this.mustGet(tenantId);
      if (t.status !== status) {
        const next = { ...t, status };
        this.store.putTenant(next);
        this.store.appendEvent({ ts: this.now(), event: status === "suspended" ? "tenant_suspended" : "tenant_resumed", tenantId, actor: this.actorOf(by) });
        return this.info(next);
      }
      return this.info(t);
    });
  }

  /**
   * Replaces the tenant's administrator credential. Allowed to the operator (recovery) and to
   * the tenant's own administrator. The old credential stops working at once, so a rotation by
   * the operator is never silent: the tenant's administrator is locked out and the event names who did it.
   */
  rotateCredential(tenantId: string, credentialHash: string, by: TenantCaller): TenantInfo {
    if (!this.isOperator(by)) this.requireTenantAdmin(tenantId, by);
    return this.store.transaction(() => {
      const t = this.mustGet(tenantId);
      const now = this.now();
      const next = { ...t, credentialHash, credentialRotatedAt: now };
      this.store.putTenant(next);
      this.store.appendEvent({ ts: now, event: "tenant_credential_rotated", tenantId, actor: this.actorOf(by) });
      return this.info(next);
    });
  }

  /** Binds a GitHub App installation to a tenant. Operator only: an installation id is guessable, so a tenant must not claim one. */
  bindInstallation(tenantId: string, installationId: unknown, by: TenantCaller): TenantInfo {
    this.requireOperator(by);
    const id = checkInstallation(installationId);
    return this.store.transaction(() => {
      const t = this.mustGet(tenantId);
      const owner = this.store.getInstallation(id);
      if (owner !== undefined && owner !== tenantId) throw new TenantError("conflict", "That installation belongs to another tenant.");
      if (owner === undefined) {
        if (this.store.installationsOf(tenantId).length >= MAX_INSTALLATIONS_PER_TENANT) throw new TenantError("limit", "Too many installations for this tenant.");
        this.store.putInstallation(id, tenantId);
        this.store.appendEvent({ ts: this.now(), event: "installation_bound", tenantId, installationId: id, actor: this.actorOf(by) });
      }
      return this.info(t);
    });
  }

  unbindInstallation(tenantId: string, installationId: unknown, by: TenantCaller): TenantInfo {
    this.requireOperator(by);
    const id = checkInstallation(installationId);
    return this.store.transaction(() => {
      const t = this.mustGet(tenantId);
      if (this.store.getInstallation(id) === tenantId) {
        this.store.deleteInstallation(id);
        this.store.appendEvent({ ts: this.now(), event: "installation_unbound", tenantId, installationId: id, actor: this.actorOf(by) });
      }
      return this.info(t);
    });
  }

  // ----- A tenant's own administration: the tenant administrator -----

  /** The tenant's summary, for its administrator or the operator. */
  getTenant(tenantId: string, by: TenantCaller): TenantInfo {
    if (!this.isOperator(by)) this.requireTenantAdmin(tenantId, by);
    return this.info(this.mustGet(tenantId));
  }

  /** Creates a workspace owned by the tenant. A repeat is not an error: it returns the existing one. */
  createWorkspace(tenantId: string, name: unknown, by: TenantCaller): { workspace: WorkspaceRecord; created: boolean } {
    const checked = checkWorkspaceName(name);
    return this.store.transaction(() => {
      const t = this.requireTenantAdmin(tenantId, by);
      if (t.status !== "active") throw new TenantError("forbidden", "The tenant is suspended.");
      const existing = this.store.getWorkspace(tenantId, checked);
      if (existing) return { workspace: existing, created: false };
      if (this.store.countWorkspaces(tenantId) >= MAX_WORKSPACES_PER_TENANT) throw new TenantError("limit", "This tenant has the most workspaces the service allows.");
      const workspace = { tenantId, name: checked, createdAt: this.now() };
      this.store.putWorkspace(workspace);
      this.store.appendEvent({ ts: workspace.createdAt, event: "workspace_created", tenantId, workspace: checked, actor: this.actorOf(by) });
      return { workspace, created: true };
    });
  }

  listWorkspaces(tenantId: string, by: TenantCaller): WorkspaceRecord[] {
    this.requireTenantAdmin(tenantId, by);
    return this.store.listWorkspaces(tenantId);
  }

  /** The tenant's lifecycle events: its administrator and the operator may read them. */
  events(tenantId: string, sinceSeq: number, by: TenantCaller): TenantEvent[] {
    if (!this.isOperator(by)) this.requireTenantAdmin(tenantId, by);
    this.mustGet(tenantId);
    return this.store.readEvents(tenantId, Number.isFinite(sinceSeq) && sinceSeq > 0 ? sinceSeq : 0, EVENT_READ_LIMIT);
  }

  // ----- Routing: used by the Worker only -----

  /**
   * Everything the Worker needs to route one request to a tenant's workspace, in one read:
   * whether the tenant exists and is active, whether the workspace belongs to it, and whether
   * the presented credential is the tenant administrator's. It says nothing else.
   */
  resolve(tenantId: string, workspace: string, credentialHash: string): Resolution {
    const t = this.store.getTenant(tenantId);
    if (!t) return { tenant: "unknown", workspace: false, admin: false };
    return {
      tenant: t.status,
      workspace: this.store.getWorkspace(tenantId, workspace) !== undefined,
      admin: credentialHash !== "" && equalHashes(credentialHash, t.credentialHash),
    };
  }

  /** The tenant a GitHub App installation belongs to, with its status. Undefined: not bound. */
  tenantForInstallation(installationId: number): { tenantId: string; status: TenantStatus } | undefined {
    const tenantId = this.store.getInstallation(installationId);
    const t = tenantId === undefined ? undefined : this.store.getTenant(tenantId);
    return t ? { tenantId: t.id, status: t.status } : undefined;
  }

  /** Whether a workspace belongs to a tenant. For the GitHub mapping, which has no credential to present. */
  hasWorkspace(tenantId: string, workspace: string): boolean {
    return this.store.getWorkspace(tenantId, workspace) !== undefined;
  }

  /** Names of the tenant's workspaces, for suspension to tell each one. Used by the registry only. */
  workspaceNames(tenantId: string): string[] {
    return this.store.listWorkspaces(tenantId).map((w) => w.name);
  }

  private mustGet(tenantId: string): TenantRecord {
    const t = this.store.getTenant(tenantId);
    if (!t) throw new TenantError("not_found", "No such tenant.");
    return t;
  }
}

/** An in-memory TenantStore, for unit tests. */
export class MemoryTenantStore implements TenantStore {
  private tenants = new Map<string, TenantRecord>();
  private workspaces = new Map<string, WorkspaceRecord>();
  private installations = new Map<number, string>();
  private events: TenantEvent[] = [];

  transaction<T>(fn: () => T): T {
    // Snapshot and restore on a throw, so a failed change leaves nothing behind (as transactionSync does).
    const snapshot = { t: new Map(this.tenants), w: new Map(this.workspaces), i: new Map(this.installations), e: this.events.slice() };
    try {
      return fn();
    } catch (err) {
      this.tenants = snapshot.t;
      this.workspaces = snapshot.w;
      this.installations = snapshot.i;
      this.events = snapshot.e;
      throw err;
    }
  }
  getTenant(id: string) { return this.tenants.get(id); }
  putTenant(record: TenantRecord) { this.tenants.set(record.id, record); }
  listTenants() { return [...this.tenants.values()].sort((a, b) => (a.id < b.id ? -1 : 1)); }
  getWorkspace(tenantId: string, name: string) { return this.workspaces.get(`${tenantId}\u0000${name}`); }
  putWorkspace(record: WorkspaceRecord) { this.workspaces.set(`${record.tenantId}\u0000${record.name}`, record); }
  listWorkspaces(tenantId: string) { return [...this.workspaces.values()].filter((w) => w.tenantId === tenantId).sort((a, b) => (a.name < b.name ? -1 : 1)); }
  countWorkspaces(tenantId: string) { return this.listWorkspaces(tenantId).length; }
  getInstallation(installationId: number) { return this.installations.get(installationId); }
  putInstallation(installationId: number, tenantId: string) { this.installations.set(installationId, tenantId); }
  deleteInstallation(installationId: number) { this.installations.delete(installationId); }
  installationsOf(tenantId: string) { return [...this.installations].filter(([, t]) => t === tenantId).map(([i]) => i).sort((a, b) => a - b); }
  appendEvent(event: TenantEvent) { this.events.push({ ...event, seq: this.events.length + 1 }); }
  readEvents(tenantId: string | undefined, sinceSeq: number, limit: number) {
    return this.events.filter((e) => (e.seq ?? 0) > sinceSeq && (tenantId === undefined || e.tenantId === tenantId)).slice(0, limit);
  }
}
