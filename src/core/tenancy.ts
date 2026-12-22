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

import { checkLabel, checkOperatorReason } from "./limits";
import { isDotName, TENANT_ID, WORKSPACE_NAME } from "./names";
import { describeTarget, RESTORE_CREATION_MARGIN_MS, RESTORE_WINDOW_MS, type RestoreCarry, type RestoreRecord, type RestoreRequest, type RestoreState } from "./restore";
import { deliveryOrder, webhookBody, WEBHOOK_EVENTS, WEBHOOK_LIMITS, type DeliveryOutcome, type WebhookDelivery, type WebhookInfo, type WebhookRecord } from "./tenant-webhook";
import { checkProbeUrl, probeHost } from "./probes";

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
/** Set by the Worker for a tenant's workspace: the most active agents it may have (docs/issues/072). */
export const TENANT_AGENT_LIMIT_HEADER = "x-alm-tenant-agent-limit";

export { TENANT_ID, WORKSPACE_NAME };
/** Ids that cannot name a tenant: the default tenant, and words that appear in routes. */
const RESERVED_TENANTS: ReadonlySet<string> = new Set([DEFAULT_TENANT, "operator", "tenants", "workspaces", "system", "admin"]);

/** The most workspaces the operator can allow one tenant. Each tenant's own limit is in its limits record (TENANT_LIMITS). */
export const MAX_WORKSPACES_PER_TENANT = 200;
export const MAX_INSTALLATIONS_PER_TENANT = 20;
const EVENT_READ_LIMIT = 500;

/**
 * Each tenant's quotas (docs/issues/072): what a tenant gets unless the operator sets another value, and the most
 * the operator can set. The least is 1; to stop a tenant altogether, suspend it.
 */
export const TENANT_LIMITS = {
  workspaces: { default: 50, max: MAX_WORKSPACES_PER_TENANT },
  /** Agents that are not revoked, in one workspace. */
  agentsPerWorkspace: { default: 100, max: 1000 },
  /** Requests to the tenant's workspaces, all together. Approximate, and counted per Cloudflare location. */
  requestsPerMinute: { default: 6000, max: 60_000 },
  /** Open pull requests the merge check watches in one workspace. The maximum is the watcher's own (MAX_WATCHES). */
  watchesPerWorkspace: { default: 500, max: 500 },
} as const;
export type TenantLimitName = keyof typeof TENANT_LIMITS;
export type TenantLimits = Record<TenantLimitName, number>;
const LIMIT_NAMES = Object.keys(TENANT_LIMITS) as TenantLimitName[];

/** The limits in force: the operator's values where set, the defaults elsewhere. */
export function limitsFor(set: Partial<TenantLimits> = {}): TenantLimits {
  return Object.fromEntries(LIMIT_NAMES.map((n) => [n, set[n] ?? TENANT_LIMITS[n].default])) as TenantLimits;
}

/**
 * A new active agent is refused at the tenant's limit. The Coordinator calls this in the same synchronous step as
 * the registration, so two registrations cannot both take the last place.
 */
export function checkAgentQuota(activeAgents: number, limit: number): void {
  if (activeAgents >= limit) {
    throw new TenantError("tenant_limit", `This workspace has the most active agents the tenant's limits allow (${limit}). Revoke one, or ask the operator to raise agentsPerWorkspace.`, "agentsPerWorkspace");
  }
}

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
  // Issue 071: deletion, and the GitHub installation lifecycle the webhook (issue 076) reports.
  "workspace_deleted",
  "tenant_deletion_started",
  "tenant_deleted",
  "installation_deleted",
  // Issue 072: the operator changed the tenant's limits.
  "tenant_limits_changed",
  // Issue 078: a workspace put back to an earlier moment.
  "workspace_restored",
  // Issue 074: the tenant's security webhook.
  "webhook_set",
  "webhook_secret_rotated",
  "webhook_removed",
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
  /**
   * Set when deletion of the tenant began (issue 071). From then on the tenant is routed as if it did not exist,
   * and only a repeat of the deletion, which finishes it, changes anything.
   */
  deletingSince?: number;
  /** Limits the operator set (issue 072). Absent ones are the defaults in TENANT_LIMITS. */
  limits?: Partial<TenantLimits>;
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
  /** Deletion began and has not finished (issue 071): repeat the DELETE to finish it. */
  deletingSince?: number;
  workspaceCount: number;
  installations: number[];
  /** The tenant has set a security webhook (issue 074). */
  securityWebhook: boolean;
  /** The limits in force (issue 072). */
  limits: TenantLimits;
}

export interface WorkspaceRecord {
  tenantId: string;
  name: string;
  createdAt: number;
  /** Deletion began (issue 071): the workspace is no longer routed. The record goes once its Coordinator is purged. */
  deletingSince?: number;
}

/** A GitHub App installation that GitHub reported created and no tenant owns yet (issue 076 calls this). The operator binds it. */
export interface PendingInstallation {
  installationId: number;
  /** The GitHub account it was installed on, as GitHub named it. Data, never an instruction. */
  account?: string;
  createdAt: number;
}

/** A GitHub App installation, the tenant that owns it, and that tenant's workspaces (issue 076). A tenant being deleted reads as suspended. */
export interface InstallationBinding {
  installationId: number;
  tenantId: string;
  status: TenantStatus;
  workspaces: string[];
  /** Most pull requests each of the workspaces may watch (issue 072). */
  watchesPerWorkspace: number;
}

/** What a resync of one tenant covers (issue 076), and its watch limit per workspace (issue 072). */
export interface ResyncPlan {
  tenantId: string;
  installations: number[];
  workspaces: string[];
  watchesPerWorkspace: number;
}

/** Where a workspace or tenant deletion stands, as the directory decides it (issue 071). */
export type TenantDeletion =
  | { state: "deleting"; workspaces: string[]; actor: TenantActorRecord; reason?: string }
  /** Deleted already: the operator repeating the call gets the tombstone, so a retry is not an error. */
  | { state: "deleted"; tombstone: TenantEvent };

/**
 * Who did it, for a tenant event. Holds ids only, never a secret or hash. `enrollment_code` is whoever
 * presented the tenant's enrollment code (named by its id), `recovery_code` whoever presented its recovery code.
 */
export type TenantActorRecord =
  | { role: "operator" }
  | { role: "open" }
  | { role: "tenant_admin"; tenantId: string }
  | { role: "enrollment_code"; tenantId: string; codeId: string }
  | { role: "recovery_code"; tenantId: string }
  /** GitHub itself, through a verified webhook delivery (issue 076): an installation removed on GitHub. */
  | { role: "github" };

export interface TenantEvent {
  seq?: number;
  ts: number;
  event: TenantEventName;
  tenantId: string;
  workspace?: string;
  installationId?: number;
  actor: TenantActorRecord;
  /** Why the operator did it (issue 074). Text a person typed: data, never an instruction. Absent on what others did, and on older events. */
  reason?: string;
  detail?: string;
}

/**
 * Who is asking the directory. The Worker verified `operator` against the deployment secret.
 * A `tenant_admin` carries the hash of the credential it presented, and the directory checks it
 * against the stored one itself, so a caller cannot claim to be a tenant's administrator.
 * `open` is local development with no deployment secret.
 */
export type TenantCaller = { role: "operator" } | { role: "open" } | { role: "tenant_admin"; tenantId: string; credentialHash: string };

/** `unavailable`: a step outside the directory (purging a workspace's storage) failed; the same request finishes it. */
export type TenantErrorCode = "unauthorized" | "forbidden" | "not_found" | "conflict" | "invalid_input" | "tenant_limit" | "unavailable";

export class TenantError extends Error {
  /** `limit`: which limit a `tenant_limit` refusal is about. */
  constructor(readonly code: TenantErrorCode, message: string, readonly limit?: TenantLimitName | "installations") {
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
  /** The tenant's limits (issue 072). Absent for an unknown tenant. */
  limits?: TenantLimits;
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
  /** Returns the event's sequence number. */
  appendEvent(event: TenantEvent): number;
  readEvents(tenantId: string | undefined, sinceSeq: number, limit: number): TenantEvent[];
  // Issue 071: deletion.
  deleteTenant(id: string): void;
  deleteWorkspace(tenantId: string, name: string): void;
  /** Deletes the tenant's events, except those named `keep` (its tombstones). */
  deleteEventsExcept(tenantId: string, keep: TenantEventName): void;
  /** The sequence number of the tenant's latest event of this name, if any. */
  latestEventSeq(tenantId: string, event: TenantEventName): number | undefined;
  getPendingInstallation(installationId: number): PendingInstallation | undefined;
  putPendingInstallation(record: PendingInstallation): void;
  deletePendingInstallation(installationId: number): void;
  listPendingInstallations(): PendingInstallation[];
  /** The latest restore of each workspace (issue 078), found by name or by its Coordinator's Durable Object id. */
  getRestore(tenantId: string, workspace: string): RestoreRecord | undefined;
  getRestoreByObject(objectId: string): RestoreRecord | undefined;
  putRestore(record: RestoreRecord): void;
  deleteRestore(tenantId: string, workspace: string): void;
  /** The tenants' security webhooks and the notices waiting to be sent (issue 074). A notice can outlive its tenant's record. */
  getWebhook(tenantId: string): WebhookRecord | undefined;
  putWebhook(record: WebhookRecord): void;
  deleteWebhook(tenantId: string): void;
  getDelivery(id: string): WebhookDelivery | undefined;
  putDelivery(delivery: WebhookDelivery): void;
  deleteDelivery(id: string): void;
  deliveriesOf(tenantId: string): WebhookDelivery[];
  /** Every notice whose `nextAt` has come. */
  dueDeliveries(now: number): WebhookDelivery[];
  /** The earliest `nextAt`. */
  nextDeliveryAt(): number | undefined;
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
    throw new TenantError("invalid_input", "A workspace name is 1 to 128 characters from letters, digits, '.', '_' and '-', and not '.' or '..'.");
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

  /** A tenant whose deletion began accepts nothing but a repeat of the deletion (issue 071). */
  private refuseWhileDeleting(t: TenantRecord): void {
    if (t.deletingSince !== undefined) throw new TenantError("conflict", "The tenant is being deleted. Repeat DELETE /v1/tenants/<tenant> to finish.");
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
      ...(t.deletingSince !== undefined ? { deletingSince: t.deletingSince } : {}),
      workspaceCount: this.store.countWorkspaces(t.id),
      installations: this.store.installationsOf(t.id),
      securityWebhook: this.store.getWebhook(t.id) !== undefined,
      limits: limitsFor(t.limits),
    };
  }

  /** Writes an event and, if it is one the tenant is told about, queues the notice in the same transaction (issue 074). */
  private emit(event: TenantEvent): void {
    const seq = this.store.appendEvent(event);
    const hook = this.store.getWebhook(event.tenantId);
    if (hook) this.queueNotice(hook, seq, event);
  }

  private queueNotice(hook: WebhookRecord, seq: number, event: TenantEvent): void {
    if (!WEBHOOK_EVENTS.has(event.event)) return;
    const { id, url, secret, secretIssuedAt, previousSecret, previousSecretExpiresAt } = hook;
    const now = this.now();
    const notice: WebhookDelivery = {
      body: webhookBody(crypto.randomUUID(), seq, event),
      target: { id, url, secret, secretIssuedAt, ...(previousSecret ? { previousSecret, previousSecretExpiresAt } : {}) },
      operator: event.actor.role === "operator" || event.actor.role === "open",
      createdAt: now,
      attempts: 0,
      nextAt: now,
    };
    this.store.putDelivery(notice);
    // Over the bound the oldest notice goes, and one about the operator only if there is no other: nobody can push
    // those out by making events of their own.
    const waiting = this.store.deliveriesOf(event.tenantId).sort((a, b) => a.body.seq - b.body.seq);
    if (waiting.length > WEBHOOK_LIMITS.maxQueued) this.giveUp(waiting.find((d) => !d.operator) ?? waiting[0], { error: "queue_full" });
  }

  // ----- Tenant lifecycle: operator -----
  //
  // Every change here needs a reason (issue 074). It is checked after the caller, so nobody else learns the rule, and
  // before anything else.

  /**
   * Creates a tenant with a one-time enrollment code (issue 070), already hashed by the adapter. The tenant has
   * no credential until it redeems the code, so the operator, who hands the code over, never holds one.
   */
  createTenant(input: { id: unknown; label?: unknown; reason: unknown; enrollment: { id: string; hash: string } }, by: TenantCaller): TenantInfo {
    this.requireOperator(by);
    const reason = checkOperatorReason(input.reason);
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
      this.emit({ ts: now, event: "tenant_created", tenantId: id, actor: this.actorOf(by), reason });
      return this.info(record);
    });
  }

  /**
   * A new enrollment code for a tenant that has not enrolled, when the first expired unused. Operator. Refused
   * (409) once the tenant holds a credential: the operator can never replace or reset a tenant's credential.
   */
  reissueEnrollment(tenantId: string, enrollment: { id: string; hash: string }, by: TenantCaller, why: unknown): TenantInfo {
    this.requireOperator(by);
    const reason = checkOperatorReason(why);
    return this.store.transaction(() => {
      const t = this.mustGet(tenantId);
      this.refuseWhileDeleting(t);
      if (t.credentialHash !== "") throw new TenantError("conflict", "The tenant has enrolled. Its credential is its own: the operator cannot replace it.");
      if (t.enrollment?.usedAt !== undefined) throw new TenantError("conflict", "The tenant's enrollment code was used.");
      const now = this.now();
      const next: TenantRecord = { ...t, enrollment: { id: enrollment.id, hash: enrollment.hash, expiresAt: now + ENROLLMENT_TTL_MS } };
      this.store.putTenant(next);
      this.emit({ ts: now, event: "tenant_enrollment_issued", tenantId, actor: this.actorOf(by), reason, detail: enrollment.id });
      return this.info(next);
    });
  }

  listTenants(by: TenantCaller): TenantInfo[] {
    this.requireOperator(by);
    return this.store.listTenants().map((t) => this.info(t));
  }

  /** Suspends or resumes a tenant. Idempotent: no change writes no event. */
  setStatus(tenantId: string, status: TenantStatus, by: TenantCaller, why: unknown): TenantInfo {
    this.requireOperator(by);
    const reason = checkOperatorReason(why);
    return this.store.transaction(() => {
      const t = this.mustGet(tenantId);
      this.refuseWhileDeleting(t);
      if (t.status !== status) {
        const next = { ...t, status };
        this.store.putTenant(next);
        this.emit({ ts: this.now(), event: status === "suspended" ? "tenant_suspended" : "tenant_resumed", tenantId, actor: this.actorOf(by), reason });
        return this.info(next);
      }
      return this.info(t);
    });
  }

  /**
   * Changes the tenant's limits (issue 072). Operator only. `changes` names the limits to change; `null` puts one back
   * to its default. All of it applies or none. A limit below what the tenant already has removes nothing: it only
   * refuses more. Idempotent: no change writes no event.
   */
  setLimits(tenantId: string, changes: unknown, by: TenantCaller, why: unknown): TenantInfo {
    this.requireOperator(by);
    const reason = checkOperatorReason(why);
    if (changes === null || typeof changes !== "object" || Array.isArray(changes) || Object.keys(changes).length === 0) {
      throw new TenantError("invalid_input", `Give at least one limit: ${LIMIT_NAMES.join(", ")}.`);
    }
    const entries = Object.entries(changes as Record<string, unknown>);
    for (const [name, value] of entries) {
      if (!Object.hasOwn(TENANT_LIMITS, name)) throw new TenantError("invalid_input", `Unknown limit. The limits are ${LIMIT_NAMES.join(", ")}.`);
      const max = TENANT_LIMITS[name as TenantLimitName].max;
      if (value !== null && (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > max)) {
        throw new TenantError("invalid_input", `${name} must be a whole number from 1 to ${max}, or null for the default.`);
      }
    }
    return this.store.transaction(() => {
      const t = this.mustGet(tenantId);
      this.refuseWhileDeleting(t);
      const limits: Partial<TenantLimits> = { ...t.limits };
      for (const [name, value] of entries as [TenantLimitName, number | null][]) {
        if (value === null) delete limits[name];
        else limits[name] = value;
      }
      const next: TenantRecord = { ...t, limits };
      const [was, now] = [limitsFor(t.limits), limitsFor(limits)];
      const changed = LIMIT_NAMES.filter((n) => was[n] !== now[n]).map((n) => `${n}: ${was[n]} -> ${now[n]}`);
      this.store.putTenant(next);
      if (changed.length > 0) this.emit({ ts: this.now(), event: "tenant_limits_changed", tenantId, actor: this.actorOf(by), reason, detail: changed.join("; ") });
      return this.info(next);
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
      if (!t || !e || t.deletingSince !== undefined || codeHash === "" || !equalHashes(codeHash, e.hash)) return "refused";
      const now = this.now();
      const actor: TenantActorRecord = { role: "enrollment_code", tenantId, codeId: e.id };
      const refusal = e.usedAt !== undefined || t.credentialHash !== "" ? "already_used" : now >= e.expiresAt ? "expired" : undefined;
      if (refusal) {
        this.emit({ ts: now, event: "tenant_enrollment_refused", tenantId, actor, detail: refusal });
        return "refused";
      }
      const next: TenantRecord = { ...t, credentialHash, recoveryHash, credentialRotatedAt: now, enrolledAt: now, enrollment: { ...e, usedAt: now } };
      delete next.previousCredentialHash;
      delete next.previousCredentialExpiresAt;
      this.store.putTenant(next);
      this.emit({ ts: now, event: "tenant_enrolled", tenantId, actor });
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
      if (!t || !t.recoveryHash || t.deletingSince !== undefined || recoveryCodeHash === "" || !equalHashes(recoveryCodeHash, t.recoveryHash)) {
        throw new TenantError("unauthorized", "Invalid recovery code.");
      }
      const now = this.now();
      const next: TenantRecord = { ...t, credentialHash, recoveryHash: newRecoveryHash, credentialRotatedAt: now };
      delete next.previousCredentialHash;
      delete next.previousCredentialExpiresAt;
      this.store.putTenant(next);
      this.emit({ ts: now, event: "tenant_credential_recovered", tenantId, actor: { role: "recovery_code", tenantId } });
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
      this.refuseWhileDeleting(t);
      if (t.credentialHash === "") throw new TenantError("conflict", "The tenant has not enrolled.");
      const now = this.now();
      const next: TenantRecord = { ...t, credentialHash, credentialRotatedAt: now, previousCredentialHash: t.credentialHash, previousCredentialExpiresAt: now + ROTATION_GRACE_MS };
      this.store.putTenant(next);
      this.emit({ ts: now, event: "tenant_credential_rotated", tenantId, actor: this.actorOf(by) });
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
      this.refuseWhileDeleting(t);
      if (t.credentialHash === "") throw new TenantError("conflict", "The tenant has not enrolled.");
      if (t.recoveryHash !== undefined) throw new TenantError("conflict", "The tenant already has a recovery code. Use it to recover, which issues a new one.");
      const now = this.now();
      const next: TenantRecord = { ...t, recoveryHash };
      this.store.putTenant(next);
      this.emit({ ts: now, event: "tenant_recovery_code_issued", tenantId, actor: this.actorOf(by) });
      return this.info(next);
    });
  }

  /** Binds a GitHub App installation to a tenant. Operator only: an installation id is guessable, so a tenant must not claim one. */
  bindInstallation(tenantId: string, installationId: unknown, by: TenantCaller, why: unknown): TenantInfo {
    this.requireOperator(by);
    const reason = checkOperatorReason(why);
    const id = checkInstallation(installationId);
    return this.store.transaction(() => {
      const t = this.mustGet(tenantId);
      this.refuseWhileDeleting(t);
      const owner = this.store.getInstallation(id);
      if (owner !== undefined && owner !== tenantId) throw new TenantError("conflict", "That installation belongs to another tenant.");
      if (owner === undefined) {
        if (this.store.installationsOf(tenantId).length >= MAX_INSTALLATIONS_PER_TENANT) throw new TenantError("tenant_limit", "Too many installations for this tenant.", "installations");
        this.store.putInstallation(id, tenantId);
        this.store.deletePendingInstallation(id); // bound: no longer waiting for the operator
        this.emit({ ts: this.now(), event: "installation_bound", tenantId, installationId: id, actor: this.actorOf(by), reason });
      }
      return this.info(t);
    });
  }

  unbindInstallation(tenantId: string, installationId: unknown, by: TenantCaller, why: unknown): TenantInfo {
    this.requireOperator(by);
    const reason = checkOperatorReason(why);
    const id = checkInstallation(installationId);
    return this.store.transaction(() => {
      const t = this.mustGet(tenantId);
      if (this.store.getInstallation(id) === tenantId) {
        this.store.deleteInstallation(id);
        this.emit({ ts: this.now(), event: "installation_unbound", tenantId, installationId: id, actor: this.actorOf(by), reason });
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
      this.refuseWhileDeleting(t);
      if (t.status !== "active") throw new TenantError("forbidden", "The tenant is suspended.");
      const existing = this.store.getWorkspace(tenantId, checked);
      if (existing?.deletingSince !== undefined) {
        throw new TenantError("conflict", "That workspace is being deleted. Repeat its DELETE to finish, then create it again.");
      }
      if (existing) return { workspace: existing, created: false };
      const max = limitsFor(t.limits).workspaces;
      if (this.store.countWorkspaces(tenantId) >= max) {
        throw new TenantError("tenant_limit", `This tenant has the most workspaces its limits allow (${max}). Delete one, or ask the operator to raise the limit.`, "workspaces");
      }
      const workspace = { tenantId, name: checked, createdAt: this.now() };
      this.store.putWorkspace(workspace);
      this.emit({ ts: workspace.createdAt, event: "workspace_created", tenantId, workspace: checked, actor: this.actorOf(by) });
      return { workspace, created: true };
    });
  }

  listWorkspaces(tenantId: string, by: TenantCaller): WorkspaceRecord[] {
    this.requireTenantAdmin(tenantId, by);
    return this.store.listWorkspaces(tenantId);
  }

  /**
   * The tenant's lifecycle events: its administrator and the operator may read them. A tenant created again under
   * the id of a deleted one starts after the old tombstone, so it never sees the earlier tenant's deletion. Of a
   * deleted tenant, only the operator may read what remains: its tombstones (issue 071).
   */
  events(tenantId: string, sinceSeq: number, by: TenantCaller): TenantEvent[] {
    const since = Number.isFinite(sinceSeq) && sinceSeq > 0 ? sinceSeq : 0;
    if (!this.isOperator(by)) this.requireTenantAdmin(tenantId, by);
    // The default tenant has no record, but its workspaces' restores are recorded (issue 078). The operator administers it.
    if (tenantId === DEFAULT_TENANT) return this.store.readEvents(tenantId, since, EVENT_READ_LIMIT);
    if (!this.store.getTenant(tenantId)) {
      if (this.isOperator(by) && this.store.latestEventSeq(tenantId, "tenant_deleted") !== undefined) {
        return this.store.readEvents(tenantId, since, EVENT_READ_LIMIT).filter((e) => e.event === "tenant_deleted");
      }
      throw new TenantError("not_found", "No such tenant.");
    }
    const tombstone = this.store.latestEventSeq(tenantId, "tenant_deleted") ?? 0;
    return this.store.readEvents(tenantId, Math.max(since, tombstone), EVENT_READ_LIMIT);
  }

  // ----- Security webhook (issue 074): the tenant's administrator, with its current credential -----
  //
  // Never the operator: it is the operator's actions that the webhook reports. A change is itself reported, to the old
  // address as well as the new one, so a stolen credential cannot silence the webhook quietly.

  private requireWebhookAdmin(tenantId: string, by: TenantCaller): void {
    if (by.role === "operator") throw new TenantError("forbidden", "Only the tenant's administrator may manage its security webhook.");
    this.refuseWhileDeleting(this.requireTenantAdmin(tenantId, by, true));
  }

  /** What the tenant's administrator may see of its webhook. Undefined: none is set. */
  webhook(tenantId: string, by: TenantCaller): WebhookInfo | undefined {
    this.requireWebhookAdmin(tenantId, by);
    const h = this.store.getWebhook(tenantId);
    return h && this.webhookInfo(h);
  }

  private webhookInfo(h: WebhookRecord): WebhookInfo {
    return {
      host: probeHost(h.url),
      setAt: h.setAt,
      secretIssuedAt: h.secretIssuedAt,
      ...(h.previousSecretExpiresAt !== undefined && this.now() < h.previousSecretExpiresAt ? { previousSecretExpiresAt: h.previousSecretExpiresAt } : {}),
      pending: this.store.deliveriesOf(h.tenantId).length,
      undelivered: h.undelivered,
      ...(h.lastDeliveredAt !== undefined ? { lastDeliveredAt: h.lastDeliveredAt } : {}),
      ...(h.lastFailure ? { lastFailure: h.lastFailure } : {}),
    };
  }

  /**
   * Sets or replaces the URL, under the rules for a probe's (checkProbeUrl). `newSecret` is used only if the tenant has
   * no webhook yet; `issued` says whether it was, so the adapter shows it once. The new address gets a `webhook_set`
   * notice at once, which also tests it.
   */
  setWebhook(tenantId: string, address: unknown, newSecret: string, by: TenantCaller, allowLocal = false): { webhook: WebhookInfo; issued: boolean } {
    return this.store.transaction(() => {
      this.requireWebhookAdmin(tenantId, by);
      const url = checkProbeUrl(address, allowLocal);
      const now = this.now();
      const old = this.store.getWebhook(tenantId);
      const event: TenantEvent = { ts: now, event: "webhook_set", tenantId, actor: this.actorOf(by) };
      const seq = this.store.appendEvent(event);
      if (old && old.url !== url) this.queueNotice(old, seq, event);
      const { secret, secretIssuedAt, previousSecret, previousSecretExpiresAt } = old ?? { secret: newSecret, secretIssuedAt: now };
      const next: WebhookRecord = {
        id: crypto.randomUUID(), tenantId, url, setAt: now, undelivered: 0, secret, secretIssuedAt,
        ...(previousSecret ? { previousSecret, previousSecretExpiresAt } : {}),
      };
      this.store.putWebhook(next);
      this.queueNotice(next, seq, event);
      return { webhook: this.webhookInfo(next), issued: !old };
    });
  }

  /** A new signing secret. Deliveries are signed with the replaced one too for WEBHOOK_LIMITS.secretGraceMs. */
  rotateWebhookSecret(tenantId: string, secret: string, by: TenantCaller): WebhookInfo {
    return this.store.transaction(() => {
      this.requireWebhookAdmin(tenantId, by);
      const h = this.store.getWebhook(tenantId);
      if (!h) throw new TenantError("not_found", "No security webhook is set.");
      const now = this.now();
      const next: WebhookRecord = { ...h, secret, secretIssuedAt: now, previousSecret: h.secret, previousSecretExpiresAt: now + WEBHOOK_LIMITS.secretGraceMs };
      this.store.putWebhook(next);
      this.emit({ ts: now, event: "webhook_secret_rotated", tenantId, actor: this.actorOf(by) });
      return this.webhookInfo(next);
    });
  }

  /** Removes the webhook. The old address is told, and still gets the notices that were waiting. False: none was set. */
  removeWebhook(tenantId: string, by: TenantCaller): boolean {
    return this.store.transaction(() => {
      this.requireWebhookAdmin(tenantId, by);
      if (!this.store.getWebhook(tenantId)) return false;
      this.emit({ ts: this.now(), event: "webhook_removed", tenantId, actor: this.actorOf(by) });
      this.store.deleteWebhook(tenantId);
      return true;
    });
  }

  // Delivery: used by the registry's alarm only (src/do/tenant-webhook.ts).

  /**
   * The next notice to send, or undefined. `busy`: tenants with a request on its way, which get no second one, so one
   * slow endpoint cannot hold up the others. The attempt is counted and the retry planned here, before it is made.
   */
  takeDelivery(busy: ReadonlySet<string>): WebhookDelivery | undefined {
    return this.store.transaction(() => {
      const now = this.now();
      for (const d of this.store.dueDeliveries(now).sort(deliveryOrder)) {
        if (busy.has(d.body.tenantId)) continue;
        // Out of attempts here means that the last one never reported back.
        if (now - d.createdAt >= WEBHOOK_LIMITS.maxAgeMs || d.attempts > WEBHOOK_LIMITS.retryDelaysMs.length) {
          this.giveUp(d, { error: "expired" });
          continue;
        }
        const taken: WebhookDelivery = { ...d, attempts: d.attempts + 1, nextAt: now + (WEBHOOK_LIMITS.retryDelaysMs[d.attempts] ?? WEBHOOK_LIMITS.retryDelaysMs[0]) };
        this.store.putDelivery(taken);
        // The webhook as it is now, so a new secret signs at once; as it was, if the URL has changed or is gone.
        const current = this.store.getWebhook(d.body.tenantId);
        return current?.id === d.target.id ? { ...taken, target: current } : taken;
      }
      return undefined;
    });
  }

  /** Records how an attempt went. `gave_up`: it will not be tried again. */
  settleDelivery(id: string, outcome: DeliveryOutcome): "delivered" | "retry" | "gave_up" {
    return this.store.transaction(() => {
      const d = this.store.getDelivery(id);
      if (!d) return outcome.ok ? "delivered" : "gave_up"; // dropped meanwhile, over the bound
      if (outcome.ok) {
        this.store.deleteDelivery(id);
        this.noteOnWebhook(d, (h) => ({ ...h, lastDeliveredAt: this.now() }));
        return "delivered";
      }
      const failure = { error: outcome.error, ...(outcome.status !== undefined ? { status: outcome.status } : {}) };
      if (!outcome.retry || d.attempts > WEBHOOK_LIMITS.retryDelaysMs.length) {
        this.giveUp(d, failure);
        return "gave_up";
      }
      this.noteOnWebhook(d, (h) => ({ ...h, lastFailure: { at: this.now(), ...failure } }));
      return "retry";
    });
  }

  /** When the next notice is due, for the registry's alarm. */
  nextDeliveryAt(): number | undefined {
    return this.store.nextDeliveryAt();
  }

  private giveUp(d: WebhookDelivery, failure: Omit<NonNullable<WebhookRecord["lastFailure"]>, "at">): void {
    this.store.deleteDelivery(d.body.id);
    this.noteOnWebhook(d, (h) => ({ ...h, undelivered: h.undelivered + 1, lastFailure: { at: this.now(), ...failure } }));
  }

  private noteOnWebhook(d: WebhookDelivery, change: (h: WebhookRecord) => WebhookRecord): void {
    const h = this.store.getWebhook(d.body.tenantId);
    if (h?.id === d.target.id) this.store.putWebhook(change(h));
  }

  // ----- Deletion (issue 071) -----
  //
  // Deleting is three steps, because a workspace's data lives in its own Durable Object, which the directory's
  // transaction cannot reach: (1) mark the record deleting, which stops routing at once; (2) the adapter purges
  // each workspace's Coordinator; (3) remove the record and write the event. A failure after (1) leaves the mark,
  // so the same request, repeated, finishes the job; every step is safe to repeat. The record is never removed
  // before the Coordinator is purged, so no workspace's data is ever left without a record pointing at it.

  /**
   * Step 1 for one workspace: the tenant's administrator, with its current credential (deletion cannot be undone,
   * so a credential in its rotation grace period may not). The operator is refused: it has no access to a tenant's
   * workspaces. Repeating it on a workspace already marked returns it unchanged.
   */
  beginWorkspaceDeletion(tenantId: string, name: unknown, by: TenantCaller): { workspace: WorkspaceRecord; actor: TenantActorRecord } {
    if (tenantId === DEFAULT_TENANT) throw new TenantError("forbidden", "The default tenant's workspaces cannot be deleted through this route.");
    // A workspace created while "." and ".." were allowed keeps its record, so it can still be deleted.
    const checked = typeof name === "string" && isDotName(name) ? name : checkWorkspaceName(name);
    return this.store.transaction(() => {
      const t = this.requireTenantAdmin(tenantId, by, true);
      this.refuseWhileDeleting(t);
      const w = this.store.getWorkspace(tenantId, checked);
      if (!w) throw new TenantError("not_found", "No such workspace.");
      this.refuseWhileRestoring(tenantId, checked);
      if (w.deletingSince !== undefined) return { workspace: w, actor: this.actorOf(by) };
      const next: WorkspaceRecord = { ...w, deletingSince: this.now() };
      this.store.putWorkspace(next);
      return { workspace: next, actor: this.actorOf(by) };
    });
  }

  /**
   * Step 3 for one workspace, after its Coordinator was purged: removes the record and writes `workspace_deleted`.
   * Only a record marked deleting is removed, so a workspace created again meanwhile is never touched. False when
   * there was nothing to remove (another request finished it). Used by the registry only.
   */
  finishWorkspaceDeletion(tenantId: string, name: string, actor: TenantActorRecord): boolean {
    return this.store.transaction(() => {
      const w = this.store.getWorkspace(tenantId, name);
      if (!w || w.deletingSince === undefined) return false;
      this.store.deleteWorkspace(tenantId, name);
      this.store.deleteRestore(tenantId, name); // and with it the bookmark that could undo a restore
      this.emit({ ts: this.now(), event: "workspace_deleted", tenantId, workspace: name, actor });
      return true;
    });
  }

  /**
   * Step 1 for a tenant: the operator (tenant lifecycle stays with the operator), or the tenant's administrator with
   * its current credential. Marks the tenant and every workspace deleting, once, with a `tenant_deletion_started`
   * event, and returns the workspaces to purge. The default tenant is refused. The operator repeating the call on a
   * tenant already deleted gets its tombstone, so a retry whose reply was lost is not an error. The operator says why
   * on every call (issue 074); the tenant's own administrator need not.
   */
  beginTenantDeletion(tenantId: string, by: TenantCaller, why?: unknown): TenantDeletion {
    if (tenantId === DEFAULT_TENANT) throw new TenantError("forbidden", "The default tenant cannot be deleted.");
    const because = this.isOperator(by) ? { reason: checkOperatorReason(why) } : {};
    return this.store.transaction((): TenantDeletion => {
      const existing = this.store.getTenant(tenantId);
      if (!existing && this.isOperator(by)) {
        const tombstone = this.latestTombstone(tenantId);
        if (tombstone) return { state: "deleted", tombstone };
      }
      const t = this.isOperator(by) ? this.mustGet(tenantId) : this.requireTenantAdmin(tenantId, by, true);
      for (const w of this.store.listWorkspaces(tenantId)) this.refuseWhileRestoring(tenantId, w.name);
      const now = this.now();
      const actor = this.actorOf(by);
      if (t.deletingSince === undefined) {
        this.store.putTenant({ ...t, deletingSince: now });
        this.emit({ ts: now, event: "tenant_deletion_started", tenantId, actor, ...because });
      }
      const workspaces = this.store.listWorkspaces(tenantId);
      for (const w of workspaces) if (w.deletingSince === undefined) this.store.putWorkspace({ ...w, deletingSince: now });
      return { state: "deleting", workspaces: workspaces.map((w) => w.name), actor, ...because };
    });
  }

  /**
   * Step 3 for a tenant, after every workspace was purged and removed: unbinds its GitHub installations, removes
   * its record (and with it every credential, recovery and enrollment hash), deletes its events, and writes one
   * `tenant_deleted` tombstone: ids, counts, the actor and the operator's reason, never a secret or a hash. Refused (409) while a workspace
   * record remains. Repeating it after it finished returns the tombstone. Used by the registry only.
   */
  finishTenantDeletion(tenantId: string, actor: TenantActorRecord, reason?: string): TenantEvent {
    return this.store.transaction(() => {
      const t = this.store.getTenant(tenantId);
      if (!t) {
        const tombstone = this.latestTombstone(tenantId);
        if (tombstone) return tombstone;
        throw new TenantError("not_found", "No such tenant.");
      }
      if (t.deletingSince === undefined) throw new TenantError("conflict", "The tenant's deletion has not begun.");
      if (this.store.countWorkspaces(tenantId) > 0) throw new TenantError("conflict", "The tenant still has workspaces. Repeat the DELETE to finish.");
      const started = this.store.latestEventSeq(tenantId, "tenant_deletion_started") ?? 0;
      const purged = this.store.readEvents(tenantId, started, Number.MAX_SAFE_INTEGER).filter((e) => e.event === "workspace_deleted").length;
      const installations = this.store.installationsOf(tenantId);
      for (const id of installations) this.store.deleteInstallation(id);
      this.store.deleteTenant(tenantId);
      this.store.deleteEventsExcept(tenantId, "tenant_deleted");
      const tombstone: TenantEvent = {
        ts: this.now(),
        event: "tenant_deleted",
        tenantId,
        actor,
        ...(reason !== undefined ? { reason } : {}),
        detail: `workspaces purged: ${purged}; installations unbound: ${installations.length}; deletion began at ${t.deletingSince}`,
      };
      this.emit(tombstone);
      // Its webhook goes with it. Notices still waiting carry what they need, and go within WEBHOOK_LIMITS.maxAgeMs.
      this.store.deleteWebhook(tenantId);
      return this.latestTombstone(tenantId) ?? tombstone;
    });
  }

  private latestTombstone(tenantId: string): TenantEvent | undefined {
    const seq = this.store.latestEventSeq(tenantId, "tenant_deleted");
    return seq === undefined ? undefined : this.store.readEvents(tenantId, seq - 1, 1)[0];
  }

  // ----- Restore (issue 078): used by the registry, src/do/restore.ts -----
  //
  // The record is written here first, because the workspace's own storage is about to be replaced. A workspace that
  // starts while its record is unfinished stays stopped until the restored state has been made safe.

  /** An armed restore can still replace the storage when the workspace next starts, so nothing may be deleted under it. */
  private refuseWhileRestoring(tenantId: string, workspace: string): void {
    if (this.store.getRestore(tenantId, workspace)?.phase === "armed") {
      throw new TenantError("conflict", `Workspace ${workspace} is being restored. The operator must finish that first: POST .../workspaces/${workspace}/restore {"resume": true}.`);
    }
  }

  /**
   * Records that a restore begins, or returns the interrupted one to finish (`resume`). Operator only. Refused for a
   * workspace that is deleted or being deleted, and for a moment before the present workspace of that name existed.
   */
  beginRestore(tenantId: string, name: unknown, objectId: string, id: string, request: RestoreRequest, by: TenantCaller): RestoreRecord {
    this.requireOperator(by);
    const workspace = checkWorkspaceName(name);
    return this.store.transaction(() => {
      const current = this.store.getRestore(tenantId, workspace);
      if (tenantId !== DEFAULT_TENANT) {
        this.refuseWhileDeleting(this.mustGet(tenantId));
        const w = this.store.getWorkspace(tenantId, workspace);
        if (!w) throw new TenantError("not_found", "No such workspace. A deleted workspace cannot be restored.");
        if (w.deletingSince !== undefined) throw new TenantError("conflict", "The workspace is being deleted. It cannot be restored.");
        if (!request.resume && "at" in request.target && request.target.at < w.createdAt + RESTORE_CREATION_MARGIN_MS) {
          throw new TenantError("invalid_input", `The workspace was created at ${new Date(w.createdAt).toISOString()}. Restore to 5 minutes after that, or later.`);
        }
      }
      if (request.resume) {
        if (current?.phase !== "armed") throw new TenantError("conflict", "No interrupted restore to finish.");
        return current;
      }
      if (current?.phase === "armed") {
        throw new TenantError("conflict", `An earlier restore of this workspace (${describeTarget(current.target)}) was interrupted. Finish it with {"resume": true}; it can be undone afterwards.`);
      }
      // A `preparing` record is one whose request died before anything changed: it is replaced.
      const previous = current?.phase === "preparing" ? current.previous : current;
      if ("undo" in request.target && (!previous?.undoBookmark || (previous.finishedAt ?? 0) < this.now() - RESTORE_WINDOW_MS)) {
        throw new TenantError("conflict", "There is no restore in the last 30 days to undo.");
      }
      const record: RestoreRecord = {
        id, tenantId, workspace, objectId, phase: "preparing", target: request.target, reason: request.reason, actor: this.actorOf(by), requestedAt: this.now(),
        ...(previous ? { previous: { ...previous, previous: undefined } } : {}),
      };
      this.store.putRestore(record);
      return record;
    });
  }

  /** The unfinished restore with this id, or undefined if it was replaced, cancelled or finished. */
  private unfinishedRestore(r: RestoreRecord, phase: "preparing" | "armed"): RestoreRecord | undefined {
    const current = this.store.getRestore(r.tenantId, r.workspace);
    return current?.id === r.id && current.phase === phase ? current : undefined;
  }

  /** The workspace has stopped: stores what to restore to and what must survive it. False if the restore may no longer go ahead. */
  armRestore(r: RestoreRecord, bookmark: string, carry: RestoreCarry): boolean {
    return this.store.transaction(() => {
      const current = this.unfinishedRestore(r, "preparing");
      if (!current || (r.tenantId !== DEFAULT_TENANT && !this.hasWorkspace(r.tenantId, r.workspace))) return false;
      const { previous, ...rest } = current;
      // The floor the last restore set stands even if the workspace's own counter was damaged since.
      this.store.putRestore({ ...rest, phase: "armed", bookmark, carry: { ...carry, fence: Math.max(carry.fence, previous?.fence ?? 0) } });
      return true;
    });
  }

  /** Nothing was changed: forgets a restore that could not be prepared. */
  cancelRestore(r: RestoreRecord): void {
    this.store.transaction(() => {
      const current = this.unfinishedRestore(r, "preparing");
      if (!current) return;
      if (current.previous) this.store.putRestore(current.previous);
      else this.store.deleteRestore(r.tenantId, r.workspace);
    });
  }

  /** What an armed restore goes back to. */
  armedBookmark(r: RestoreRecord): string | undefined {
    return this.unfinishedRestore(r, "armed")?.bookmark;
  }

  /** Keeps the way back before the restore happens. */
  noteUndoBookmark(r: RestoreRecord, undoBookmark: string): void {
    this.store.transaction(() => {
      const current = this.unfinishedRestore(r, "armed");
      if (current) this.store.putRestore({ ...current, undoBookmark });
    });
  }

  /** The workspace runs on the restored state: closes the record and writes `workspace_restored`, once. */
  finishRestore(r: RestoreRecord, done: { leasesEnded: number; fence: number }): RestoreRecord {
    return this.store.transaction(() => {
      const current = this.unfinishedRestore(r, "armed");
      if (!current) throw new TenantError("conflict", "The restore was finished by another request.");
      const { carry, ...rest } = current;
      const finished: RestoreRecord = { ...rest, phase: "done", finishedAt: this.now(), ...done };
      this.store.putRestore(finished);
      const unreadable = carry?.unreadable ? `; damaged credential rows not checked: ${carry.unreadable}` : "";
      this.emit({
        ts: this.now(),
        event: "workspace_restored",
        tenantId: r.tenantId,
        workspace: r.workspace,
        actor: current.actor,
        reason: current.reason,
        detail: `${describeTarget(current.target)}; restore ${current.id}; leases ended: ${done.leasesEnded}; fencing tokens continue above ${done.fence}${unreadable}; reason: ${current.reason}`,
      });
      return finished;
    });
  }

  /** What a starting Coordinator must know: its unfinished restore, if any. `running`: ids whose request is still at work. */
  restoreState(objectId: string, running: ReadonlySet<string>): RestoreState | undefined {
    const r = this.store.getRestoreByObject(objectId);
    if (!r || r.phase === "done") return undefined;
    // Its request died before anything changed, so there is nothing to wait for. armRestore needs the same request.
    if (r.phase === "preparing" && !running.has(r.id)) return undefined;
    const suspended = this.store.getTenant(r.tenantId)?.status === "suspended";
    return { id: r.id, phase: r.phase, tenantId: r.tenantId, suspended, target: r.target, reason: r.reason, actor: r.actor, ...(r.carry ? { carry: r.carry } : {}) };
  }

  // ----- GitHub installation lifecycle: the webhook (issue 076) calls these after verifying a delivery -----

  /**
   * GitHub reports the App uninstalled (`installation.deleted`). Unbinds the installation from its tenant, if one
   * owns it, with an `installation_deleted` event whose actor is GitHub, and forgets it if it was pending. Returns
   * the tenant it belonged to, so the caller can forget that tenant's watches. Idempotent.
   */
  installationDeleted(installationId: unknown): { tenantId?: string } {
    const id = checkInstallation(installationId);
    return this.store.transaction(() => {
      this.store.deletePendingInstallation(id);
      const owner = this.store.getInstallation(id);
      if (owner === undefined) return {};
      this.store.deleteInstallation(id);
      this.emit({ ts: this.now(), event: "installation_deleted", tenantId: owner, installationId: id, actor: { role: "github" } });
      return { tenantId: owner };
    });
  }

  /**
   * GitHub reports the App installed (`installation.created`). An installation a tenant owns stays bound (a
   * reinstall under the same id). Any other is recorded as pending, for the operator to bind: an installation id
   * is guessable, so a delivery never binds one by itself. Idempotent: a repeat keeps the first record.
   */
  installationCreated(installationId: unknown, account?: unknown): { status: "bound"; tenantId: string } | { status: "pending"; pending: PendingInstallation } {
    const id = checkInstallation(installationId);
    const login = checkLabel(account);
    return this.store.transaction(() => {
      const owner = this.store.getInstallation(id);
      if (owner !== undefined) return { status: "bound" as const, tenantId: owner };
      const existing = this.store.getPendingInstallation(id);
      if (existing) return { status: "pending" as const, pending: existing };
      const pending: PendingInstallation = { installationId: id, ...(login !== undefined ? { account: login } : {}), createdAt: this.now() };
      this.store.putPendingInstallation(pending);
      return { status: "pending" as const, pending };
    });
  }

  /** Installations waiting for the operator to bind them. Operator only. */
  pendingInstallations(by: TenantCaller): PendingInstallation[] {
    this.requireOperator(by);
    return this.store.listPendingInstallations();
  }

  /** The tenant that owns an installation and every workspace it has, whatever the tenant's status. Undefined: no tenant owns it. */
  installationBinding(installationId: number): InstallationBinding | undefined {
    const bound = this.tenantForInstallation(installationId);
    return bound ? { installationId, ...bound, workspaces: this.workspaceNames(bound.tenantId), watchesPerWorkspace: this.limitsOf(bound.tenantId).watchesPerWorkspace } : undefined;
  }

  /** Every installation a tenant owns, for the hourly resync (issue 076). */
  installationBindings(): InstallationBinding[] {
    return this.store.listTenants().flatMap((t) => this.store.installationsOf(t.id).flatMap((id) => this.installationBinding(id) ?? []));
  }

  /** What a resync of one tenant covers (issue 076): its installations and workspaces. The tenant's administrator only. */
  resyncPlan(tenantId: string, by: TenantCaller): ResyncPlan {
    const t = this.requireTenantAdmin(tenantId, by);
    this.refuseWhileDeleting(t);
    if (t.status !== "active") throw new TenantError("forbidden", "The tenant is suspended.");
    const workspaces = this.store.listWorkspaces(tenantId).filter((w) => w.deletingSince === undefined);
    return { tenantId, installations: this.store.installationsOf(tenantId), workspaces: workspaces.map((w) => w.name), watchesPerWorkspace: limitsFor(t.limits).watchesPerWorkspace };
  }

  // ----- Routing: used by the Worker only -----

  /**
   * Everything the Worker needs to route one request to a tenant's workspace, in one read:
   * whether the tenant exists and is active, whether the workspace belongs to it, and whether
   * the presented credential is the tenant administrator's. It says nothing else.
   */
  resolve(tenantId: string, workspace: string, credentialHash: string): Resolution {
    const t = this.store.getTenant(tenantId);
    // A tenant being deleted is routed as if it were already gone (issue 071).
    if (!t || t.deletingSince !== undefined) return { tenant: "unknown", workspace: false, admin: false };
    return {
      tenant: t.status,
      workspace: this.hasWorkspace(tenantId, workspace),
      admin: this.credentialKind(t, credentialHash) !== undefined,
      limits: limitsFor(t.limits),
    };
  }

  /** The tenant a GitHub App installation belongs to, with its status. Undefined: not bound. A tenant being deleted reads as suspended, so its deliveries are ignored. */
  tenantForInstallation(installationId: number): { tenantId: string; status: TenantStatus } | undefined {
    const tenantId = this.store.getInstallation(installationId);
    const t = tenantId === undefined ? undefined : this.store.getTenant(tenantId);
    return t ? { tenantId: t.id, status: t.deletingSince !== undefined ? "suspended" : t.status } : undefined;
  }

  /** A tenant's limits, for the GitHub webhook. Used by the registry only. */
  limitsOf(tenantId: string): TenantLimits {
    return limitsFor(this.store.getTenant(tenantId)?.limits);
  }

  /** Whether a workspace belongs to a tenant and is not being deleted. For the GitHub mapping, which has no credential to present. */
  hasWorkspace(tenantId: string, workspace: string): boolean {
    const w = this.store.getWorkspace(tenantId, workspace);
    return w !== undefined && w.deletingSince === undefined;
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
  private pending = new Map<number, PendingInstallation>();
  private restores = new Map<string, RestoreRecord>();
  private webhooks = new Map<string, WebhookRecord>();
  private deliveries = new Map<string, WebhookDelivery>();
  private events: TenantEvent[] = [];
  private seq = 0;

  transaction<T>(fn: () => T): T {
    // Snapshot and restore on a throw, so a failed change leaves nothing behind (as transactionSync does).
    const snapshot = { t: new Map(this.tenants), w: new Map(this.workspaces), i: new Map(this.installations), p: new Map(this.pending), r: new Map(this.restores), h: new Map(this.webhooks), d: new Map(this.deliveries), e: this.events.slice(), s: this.seq };
    try {
      return fn();
    } catch (err) {
      this.tenants = snapshot.t;
      this.workspaces = snapshot.w;
      this.installations = snapshot.i;
      this.pending = snapshot.p;
      this.restores = snapshot.r;
      this.webhooks = snapshot.h;
      this.deliveries = snapshot.d;
      this.events = snapshot.e;
      this.seq = snapshot.s;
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
  // Sequence numbers are never reused, as with SQLite's AUTOINCREMENT, so a deleted event leaves a gap.
  appendEvent(event: TenantEvent) { this.events.push({ ...event, seq: ++this.seq }); return this.seq; }
  readEvents(tenantId: string | undefined, sinceSeq: number, limit: number) {
    return this.events.filter((e) => (e.seq ?? 0) > sinceSeq && (tenantId === undefined || e.tenantId === tenantId)).slice(0, limit);
  }
  deleteTenant(id: string) { this.tenants.delete(id); }
  deleteWorkspace(tenantId: string, name: string) { this.workspaces.delete(`${tenantId}\u0000${name}`); }
  deleteEventsExcept(tenantId: string, keep: TenantEventName) { this.events = this.events.filter((e) => e.tenantId !== tenantId || e.event === keep); }
  latestEventSeq(tenantId: string, event: TenantEventName) {
    const seqs = this.events.filter((e) => e.tenantId === tenantId && e.event === event).map((e) => e.seq ?? 0);
    return seqs.length ? Math.max(...seqs) : undefined;
  }
  getPendingInstallation(installationId: number) { return this.pending.get(installationId); }
  putPendingInstallation(record: PendingInstallation) { this.pending.set(record.installationId, record); }
  deletePendingInstallation(installationId: number) { this.pending.delete(installationId); }
  getRestore(tenantId: string, workspace: string) { return this.restores.get(`${tenantId}\u0000${workspace}`); }
  getRestoreByObject(objectId: string) { return [...this.restores.values()].find((r) => r.objectId === objectId); }
  putRestore(record: RestoreRecord) { this.restores.set(`${record.tenantId}\u0000${record.workspace}`, record); }
  deleteRestore(tenantId: string, workspace: string) { this.restores.delete(`${tenantId}\u0000${workspace}`); }
  getWebhook(tenantId: string) { return this.webhooks.get(tenantId); }
  putWebhook(record: WebhookRecord) { this.webhooks.set(record.tenantId, record); }
  deleteWebhook(tenantId: string) { this.webhooks.delete(tenantId); }
  getDelivery(id: string) { return this.deliveries.get(id); }
  putDelivery(d: WebhookDelivery) { this.deliveries.set(d.body.id, d); }
  deleteDelivery(id: string) { this.deliveries.delete(id); }
  deliveriesOf(tenantId: string) { return [...this.deliveries.values()].filter((d) => d.body.tenantId === tenantId); }
  dueDeliveries(now: number) { return [...this.deliveries.values()].filter((d) => d.nextAt <= now); }
  nextDeliveryAt() { return this.deliveries.size ? Math.min(...[...this.deliveries.values()].map((d) => d.nextAt)) : undefined; }
  listPendingInstallations() { return [...this.pending.values()].sort((a, b) => a.installationId - b.installationId); }
}
