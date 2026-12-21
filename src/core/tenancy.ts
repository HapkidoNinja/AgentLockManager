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

/** How long an enrollment code can be redeemed after it is issued (docs/issues/070). */
export const ENROLLMENT_TTL_MS = 24 * 60 * 60 * 1000;
/** How long the credential a tenant replaced keeps working after the tenant rotates (docs/issues/070). */
export const ROTATION_GRACE_MS = 24 * 60 * 60 * 1000;
/** Prefixes of the one-time secrets a tenant is given. The administrator credential is TENANT_TOKEN_PREFIX (engine.ts). */
export const ENROLLMENT_CODE_PREFIX = "almenroll_";
export const RECOVERY_CODE_PREFIX = "almrecover_";

/** Events the directory writes, one transaction with the change (design invariant 7, for tenants). */
export const TENANT_EVENTS = [
  "tenant_created",
  "tenant_suspended",
  "tenant_resumed",
  "tenant_credential_rotated",
  "workspace_created",
  "installation_bound",
  "installation_unbound",
  // Issue 070: enrollment and recovery.
  "tenant_enrollment_issued",
  "tenant_enrolled",
  "tenant_enrollment_refused",
  "tenant_recovery_code_issued",
  "tenant_credential_recovered",
] as const;
export type TenantEventName = (typeof TENANT_EVENTS)[number];

export type TenantStatus = "active" | "suspended";

/** A one-time enrollment code, by hash. Kept after use, so a second redemption is recognized and recorded. */
export interface EnrollmentRecord {
  /** A random id, not secret, shown with the code. Tenant events name it. */
  id: string;
  hash: string;
  expiresAt: number;
  usedAt?: number;
}

export interface TenantRecord {
  id: string;
  label?: string;
  status: TenantStatus;
  /**
   * SHA-256 of the tenant-admin credential. The secret is shown once and never stored. Empty until the
   * tenant redeems its enrollment code (issue 070): an empty hash matches no credential.
   */
  credentialHash: string;
  createdAt: number;
  credentialRotatedAt: number;
  /** After the tenant rotated: the credential it replaced, which works until previousCredentialExpiresAt. */
  previousCredentialHash?: string;
  previousCredentialExpiresAt?: number;
  /** SHA-256 of the recovery code. Absent on a tenant created before issue 070 until its administrator asks for one. */
  recoveryHash?: string;
  /** The enrollment code. Absent on a tenant created before issue 070. */
  enrollment?: EnrollmentRecord;
  enrolledAt?: number;
}

/** A tenant as listed: no credential, code or hash. */
export interface TenantInfo {
  id: string;
  label?: string;
  status: TenantStatus;
  createdAt: number;
  credentialRotatedAt: number;
  /** The tenant holds an administrator credential. False until it redeems its enrollment code. */
  enrolled: boolean;
  /** While not enrolled: the enrollment code's id and when it stops working. */
  enrollment?: { id: string; expiresAt: number };
  /** The tenant has a recovery code. */
  recoveryCode: boolean;
  /** While the credential the tenant replaced still works: until when. */
  previousCredentialExpiresAt?: number;
  workspaceCount: number;
  installations: number[];
}

export interface WorkspaceRecord {
  tenantId: string;
  name: string;
  createdAt: number;
}

/**
 * Who did it, for a tenant event. Holds ids only, never a secret or hash. `enrollment_code` is whoever
 * presented the tenant's enrollment code (named by its id), `recovery_code` whoever presented its recovery code.
 */
export type TenantActorRecord =
  | { role: "operator" }
  | { role: "open" }
  | { role: "tenant_admin"; tenantId: string }
  | { role: "enrollment_code"; tenantId: string; codeId: string }
  | { role: "recovery_code"; tenantId: string };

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

  /**
   * Which of the tenant's credentials a hash is: its current one, the one it replaced while that is still
   * in its grace period, or neither. An empty hash (no credential, or a tenant not yet enrolled) is neither.
   */
  private credentialKind(t: TenantRecord, hash: string): "current" | "previous" | undefined {
    if (hash === "") return undefined;
    if (t.credentialHash !== "" && equalHashes(hash, t.credentialHash)) return "current";
    if (t.previousCredentialHash && t.previousCredentialExpiresAt !== undefined && this.now() < t.previousCredentialExpiresAt && equalHashes(hash, t.previousCredentialHash)) {
      return "previous";
    }
    return undefined;
  }

  /**
   * The tenant's own administrator: the credential must be the tenant's. Open mode counts, for local development.
   * `current`: only the current credential will do, not one in its grace period after a rotation (rotating,
   * issuing the first recovery code), so a replaced credential cannot take the tenant back.
   */
  private requireTenantAdmin(tenantId: string, by: TenantCaller, current = false): TenantRecord {
    const tenant = this.store.getTenant(tenantId);
    if (by.role === "operator") throw new TenantError("forbidden", "The operator secret has no access to a tenant's workspaces. The tenant's administrator does that.");
    if (by.role === "open") {
      if (!tenant) throw new TenantError("not_found", "No such tenant.");
      return tenant;
    }
    const kind = tenant && by.tenantId === tenantId ? this.credentialKind(tenant, by.credentialHash) : undefined;
    if (!tenant || kind === undefined || (current && kind !== "current")) {
      throw new TenantError("unauthorized", "Invalid tenant credential.");
    }
    return tenant;
  }

  private actorOf(by: TenantCaller): TenantActorRecord {
    return by.role === "tenant_admin" ? { role: "tenant_admin", tenantId: by.tenantId } : { role: by.role };
  }

  private info(t: TenantRecord): TenantInfo {
    const enrolled = t.credentialHash !== "";
    const grace = t.previousCredentialHash && t.previousCredentialExpiresAt !== undefined && this.now() < t.previousCredentialExpiresAt ? t.previousCredentialExpiresAt : undefined;
    return {
      id: t.id,
      ...(t.label !== undefined ? { label: t.label } : {}),
      status: t.status,
      createdAt: t.createdAt,
      credentialRotatedAt: t.credentialRotatedAt,
      enrolled,
      ...(!enrolled && t.enrollment ? { enrollment: { id: t.enrollment.id, expiresAt: t.enrollment.expiresAt } } : {}),
      recoveryCode: t.recoveryHash !== undefined,
      ...(grace !== undefined ? { previousCredentialExpiresAt: grace } : {}),
      workspaceCount: this.store.countWorkspaces(t.id),
      installations: this.store.installationsOf(t.id),
    };
  }

  // ----- Tenant lifecycle: operator -----

  /**
   * Creates a tenant with a one-time enrollment code (issue 070), already hashed by the adapter. The tenant has
   * no credential until it redeems the code, so the operator, who hands the code over, never holds one.
   */
  createTenant(input: { id: unknown; label?: unknown; enrollment: { id: string; hash: string } }, by: TenantCaller): TenantInfo {
    this.requireOperator(by);
    const id = checkTenantId(input.id);
    const label = checkLabel(input.label);
    return this.store.transaction(() => {
      if (this.store.getTenant(id)) throw new TenantError("conflict", "That tenant already exists.");
      const now = this.now();
      const record: TenantRecord = {
        id,
        ...(label !== undefined ? { label } : {}),
        status: "active",
        credentialHash: "",
        createdAt: now,
        credentialRotatedAt: now,
        enrollment: { id: input.enrollment.id, hash: input.enrollment.hash, expiresAt: now + ENROLLMENT_TTL_MS },
      };
      this.store.putTenant(record);
      this.store.appendEvent({ ts: now, event: "tenant_created", tenantId: id, actor: this.actorOf(by) });
      return this.info(record);
    });
  }

  /**
   * A new enrollment code for a tenant that has not enrolled, when the first expired unused. Operator. Refused
   * (409) once the tenant holds a credential: the operator can never replace or reset a tenant's credential.
   */
  reissueEnrollment(tenantId: string, enrollment: { id: string; hash: string }, by: TenantCaller): TenantInfo {
    this.requireOperator(by);
    return this.store.transaction(() => {
      const t = this.mustGet(tenantId);
      if (t.credentialHash !== "") throw new TenantError("conflict", "The tenant has enrolled. Its credential is its own: the operator cannot replace it.");
      if (t.enrollment?.usedAt !== undefined) throw new TenantError("conflict", "The tenant's enrollment code was used.");
      const now = this.now();
      const next: TenantRecord = { ...t, enrollment: { id: enrollment.id, hash: enrollment.hash, expiresAt: now + ENROLLMENT_TTL_MS } };
      this.store.putTenant(next);
      this.store.appendEvent({ ts: now, event: "tenant_enrollment_issued", tenantId, actor: this.actorOf(by), detail: enrollment.id });
      return this.info(next);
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

  // ----- Enrollment and recovery: whoever holds the code (issue 070) -----

  /**
   * Redeems the tenant's enrollment code for its administrator credential and its recovery code (both already
   * hashed by the adapter). Once only, within ENROLLMENT_TTL_MS. Every refusal is the same 401, so a caller learns
   * nothing about which tenants exist. A refused attempt with the right code (used, or expired) is written as a
   * `tenant_enrollment_refused` event, so the tenant sees that someone else holds its code.
   */
  redeemEnrollment(tenantId: string, codeHash: string, credentialHash: string, recoveryHash: string): TenantInfo {
    const outcome = this.store.transaction((): TenantInfo | "refused" => {
      const t = this.store.getTenant(tenantId);
      const e = t?.enrollment;
      if (!t || !e || codeHash === "" || !equalHashes(codeHash, e.hash)) return "refused";
      const now = this.now();
      const actor: TenantActorRecord = { role: "enrollment_code", tenantId, codeId: e.id };
      const refusal = e.usedAt !== undefined || t.credentialHash !== "" ? "already_used" : now >= e.expiresAt ? "expired" : undefined;
      if (refusal) {
        this.store.appendEvent({ ts: now, event: "tenant_enrollment_refused", tenantId, actor, detail: refusal });
        return "refused";
      }
      const next: TenantRecord = { ...t, credentialHash, recoveryHash, credentialRotatedAt: now, enrolledAt: now, enrollment: { ...e, usedAt: now } };
      delete next.previousCredentialHash;
      delete next.previousCredentialExpiresAt;
      this.store.putTenant(next);
      this.store.appendEvent({ ts: now, event: "tenant_enrolled", tenantId, actor });
      return this.info(next);
    });
    if (outcome === "refused") throw new TenantError("unauthorized", "Invalid, used or expired enrollment code.");
    return outcome;
  }

  /**
   * Replaces the tenant's credential and its recovery code, given the recovery code: the way back for a tenant that
   * lost its credential or fears it is stolen. Both the current credential and one in its grace period stop working
   * at once. Any refusal is a 401.
   */
  recoverCredential(tenantId: string, recoveryCodeHash: string, credentialHash: string, newRecoveryHash: string): TenantInfo {
    return this.store.transaction(() => {
      const t = this.store.getTenant(tenantId);
      if (!t || !t.recoveryHash || recoveryCodeHash === "" || !equalHashes(recoveryCodeHash, t.recoveryHash)) {
        throw new TenantError("unauthorized", "Invalid recovery code.");
      }
      const now = this.now();
      const next: TenantRecord = { ...t, credentialHash, recoveryHash: newRecoveryHash, credentialRotatedAt: now };
      delete next.previousCredentialHash;
      delete next.previousCredentialExpiresAt;
      this.store.putTenant(next);
      this.store.appendEvent({ ts: now, event: "tenant_credential_recovered", tenantId, actor: { role: "recovery_code", tenantId } });
      return this.info(next);
    });
  }

  /**
   * Replaces the tenant's administrator credential. The tenant's own administrator only, with its current
   * credential; the operator is refused (403): it can never reset or learn a tenant's credential (issue 070).
   * The replaced credential keeps working for ROTATION_GRACE_MS, so agents and scripts can move over; to cut a
   * stolen credential off at once, use the recovery code instead.
   */
  rotateCredential(tenantId: string, credentialHash: string, by: TenantCaller): TenantInfo {
    if (by.role === "operator") throw new TenantError("forbidden", "The operator cannot rotate a tenant's credential. The tenant rotates its own, or uses its recovery code.");
    return this.store.transaction(() => {
      const t = this.requireTenantAdmin(tenantId, by, true);
      if (t.credentialHash === "") throw new TenantError("conflict", "The tenant has not enrolled.");
      const now = this.now();
      const next: TenantRecord = { ...t, credentialHash, credentialRotatedAt: now, previousCredentialHash: t.credentialHash, previousCredentialExpiresAt: now + ROTATION_GRACE_MS };
      this.store.putTenant(next);
      this.store.appendEvent({ ts: now, event: "tenant_credential_rotated", tenantId, actor: this.actorOf(by) });
      return this.info(next);
    });
  }

  /**
   * Gives a tenant that has no recovery code its first one: the path for tenants created before issue 070, which
   * enrolled with a credential and no code. The tenant's administrator, with its current credential. Refused (409)
   * once a code exists, so a stolen credential cannot replace the recovery code; only the code itself can.
   */
  issueRecoveryCode(tenantId: string, recoveryHash: string, by: TenantCaller): TenantInfo {
    if (by.role === "operator") throw new TenantError("forbidden", "Only the tenant's administrator may obtain its recovery code.");
    return this.store.transaction(() => {
      const t = this.requireTenantAdmin(tenantId, by, true);
      if (t.credentialHash === "") throw new TenantError("conflict", "The tenant has not enrolled.");
      if (t.recoveryHash !== undefined) throw new TenantError("conflict", "The tenant already has a recovery code. Use it to recover, which issues a new one.");
      const now = this.now();
      const next: TenantRecord = { ...t, recoveryHash };
      this.store.putTenant(next);
      this.store.appendEvent({ ts: now, event: "tenant_recovery_code_issued", tenantId, actor: this.actorOf(by) });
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
      admin: this.credentialKind(t, credentialHash) !== undefined,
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
