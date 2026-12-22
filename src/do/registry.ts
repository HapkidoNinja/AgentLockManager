import { DurableObject } from "cloudflare:workers";
import { flag } from "../core/config";
import { mintToken, TENANT_TOKEN_PREFIX } from "../core/engine";
import { InputError } from "../core/limits";
import { WEBHOOK_SECRET_PREFIX } from "../core/tenant-webhook";
import {
  doNameFor,
  ENROLLMENT_CODE_PREFIX,
  RECOVERY_CODE_PREFIX,
  TenantDirectory,
  TenantError,
  type PendingInstallation,
  type Resolution,
  type ResyncPlan,
  type TenantActorRecord,
  type TenantCaller,
  type TenantEvent,
  type TenantInfo,
  type TenantLimits,
  type WorkspaceRecord,
} from "../core/tenancy";
import { sendAlert, type CanaryEnv } from "../ops/canary";
import { errorFields, securityEvent } from "../ops/events";
import { addSignatureFailure, MAX_SIGNATURE_FAILURES_PER_HOUR, type SignatureFailures } from "../ops/signature-failures";
import type { Env } from "./coordinator";
import type { RestoreRequest, RestoreState } from "../core/restore";
import { runRestore, type RestoreReply } from "./restore";
import { TenantSqlStore } from "./tenant-sql-store";
import { deliverDue } from "./tenant-webhook";

/** The reply of every registry call: a value, or the refusal as an HTTP status and code. RPC does not keep error classes, so errors travel as values. */
export type RegistryReply<T> = { ok: true; value: T } | { ok: false; status: number; error: string; message: string; limit?: string; field?: string };

const STATUS: Record<string, number> = { unauthorized: 401, forbidden: 403, not_found: 404, conflict: 409, invalid_input: 400, tenant_limit: 429, unavailable: 503 };

/** Where the registry keeps recent webhook signature failures (docs/issues/076). */
const SIGNATURE_FAILURES_KEY = "github:signature_failures";
/** Least time between two resyncs a tenant asks for: each one reads GitHub for every repository of its installations. */
const RESYNC_COOLDOWN_MS = 60_000;
/** The wait after a run of the alarm that failed as a whole. */
const ALARM_PAUSE_MS = 30_000;

/** What deleting one workspace proves (docs/issues/071): its Coordinator holds no rows and the registry no record. */
export interface WorkspaceDeletion {
  tenantId: string;
  workspace: string;
  deleted: true;
  /** Rows the workspace's Coordinator reported after the purge: always 0, or the deletion would have failed. */
  coordinatorRows: number;
  registryRecord: false;
}

export interface TenantDeletionReply {
  tenantId: string;
  deleted: true;
  /** The operator repeated a deletion that had finished: nothing was done, and this is its tombstone. */
  alreadyDeleted?: true;
  workspaces: WorkspaceDeletion[];
  tombstone: TenantEvent;
}

/**
 * The tenant registry (docs/issues/049, docs/design.md "Tenants"): one Durable Object for the
 * deployment, holding which tenants and workspaces exist, each tenant's administrator credential
 * (as a hash), the GitHub App installation each tenant owns, and the lifecycle events.
 *
 * It is reached only over RPC from the Worker, never over HTTP, so no API client can address it.
 * Rules live in TenantDirectory (src/core/tenancy.ts); this class is the adapter. Every request
 * to a tenant's workspace asks it one question (resolve), whose positive answer the Worker reuses for at
 * most 5 seconds (src/tenancy/limits.ts, docs/issues/072). Sharding it per tenant is deferred (docs/issues/049).
 */
export class TenantRegistry extends DurableObject<Env> {
  private readonly directory: TenantDirectory;
  /** Deletions running in this instance, by workspace or tenant, so a concurrent repeat waits for the one running instead of racing it. */
  private readonly running = new Map<string, Promise<unknown>>();

  /** When each tenant last asked for a resync. In memory: a guard on GitHub's API budget, not a safety property. */
  private readonly lastResync = new Map<string, number>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.directory = new TenantDirectory(new TenantSqlStore(ctx.storage));
  }

  private async run<T>(fn: () => T | Promise<T>): Promise<RegistryReply<T>> {
    try {
      return { ok: true, value: await fn() };
    } catch (err) {
      if (err instanceof TenantError) return { ok: false, status: STATUS[err.code] ?? 400, error: err.code, message: err.message, ...(err.limit ? { limit: err.limit } : {}) };
      if (err instanceof InputError) return { ok: false, status: 400, error: err.code, message: err.message, field: err.field };
      console.error("registry: unexpected failure", errorFields(err));
      return { ok: false, status: 500, error: "internal", message: "The tenant registry failed." };
    }
  }

  /**
   * Creates a tenant and returns its one-time enrollment code, once (issue 070). Operator. The reply holds no
   * credential: the tenant gets that by redeeming the code itself.
   */
  createTenant(input: { id: unknown; label?: unknown; reason: unknown }, by: TenantCaller) {
    return this.run(async () => {
      const code = await mintToken(ENROLLMENT_CODE_PREFIX);
      const id = crypto.randomUUID();
      const tenant = this.directory.createTenant({ id: input.id, label: input.label, reason: input.reason, enrollment: { id, hash: code.hash } }, by);
      return { tenant, enrollment: { id, code: code.token, expiresAt: tenant.enrollment!.expiresAt } };
    });
  }

  /** A fresh enrollment code for a tenant that has not enrolled, once. Operator. */
  reissueEnrollment(tenantId: string, by: TenantCaller, reason: unknown) {
    return this.run(async () => {
      const code = await mintToken(ENROLLMENT_CODE_PREFIX);
      const id = crypto.randomUUID();
      const tenant = this.directory.reissueEnrollment(tenantId, { id, hash: code.hash }, by, reason);
      return { tenant, enrollment: { id, code: code.token, expiresAt: tenant.enrollment!.expiresAt } };
    });
  }

  /**
   * Redeems an enrollment code (by hash: the Worker hashed it) for the tenant's administrator credential and
   * recovery code, each returned this once. Whoever holds the code.
   */
  redeemEnrollment(tenantId: string, codeHash: string) {
    return this.run(async () => {
      const credential = await mintToken(TENANT_TOKEN_PREFIX);
      const recovery = await mintToken(RECOVERY_CODE_PREFIX);
      const tenant = this.directory.redeemEnrollment(tenantId, codeHash, credential.hash, recovery.hash);
      return { tenant, credential: credential.token, recoveryCode: recovery.token };
    });
  }

  /** Replaces the credential and the recovery code, given the recovery code (by hash). Each new secret is returned this once. */
  recoverCredential(tenantId: string, recoveryCodeHash: string) {
    return this.run(async () => {
      const credential = await mintToken(TENANT_TOKEN_PREFIX);
      const recovery = await mintToken(RECOVERY_CODE_PREFIX);
      const tenant = this.directory.recoverCredential(tenantId, recoveryCodeHash, credential.hash, recovery.hash);
      return { tenant, credential: credential.token, recoveryCode: recovery.token };
    });
  }

  /** The first recovery code of a tenant that has none (created before issue 070), once. The tenant's administrator. */
  issueRecoveryCode(tenantId: string, by: TenantCaller) {
    return this.run(async () => {
      const recovery = await mintToken(RECOVERY_CODE_PREFIX);
      const tenant = this.directory.issueRecoveryCode(tenantId, recovery.hash, by);
      return { tenant, recoveryCode: recovery.token };
    });
  }

  listTenants(by: TenantCaller) {
    return this.run(() => this.directory.listTenants(by));
  }

  getTenant(tenantId: string, by: TenantCaller) {
    return this.run(() => this.directory.getTenant(tenantId, by));
  }

  /** Changes the tenant's limits (docs/issues/072). Operator. */
  setLimits(tenantId: string, changes: unknown, by: TenantCaller, reason: unknown) {
    return this.run(() => this.directory.setLimits(tenantId, changes, by, reason));
  }

  /**
   * Suspends or resumes a tenant. The registry stops routing to it at once; each workspace is
   * then told, so its own Coordinator refuses requests and closes its dashboard sockets even if
   * a request somehow arrived another way. A workspace that could not be told is listed: repeat the call.
   */
  setStatus(tenantId: string, status: "active" | "suspended", by: TenantCaller, reason: unknown) {
    return this.run(async () => {
      const tenant = this.directory.setStatus(tenantId, status, by, reason);
      const failed: string[] = [];
      for (const name of this.directory.workspaceNames(tenantId)) {
        try {
          await this.env.COORDINATOR.get(this.env.COORDINATOR.idFromName(doNameFor(tenantId, name))).setTenantSuspended(status === "suspended");
        } catch {
          failed.push(name);
        }
      }
      return { tenant, notifyFailed: failed };
    });
  }

  /**
   * Replaces the administrator credential and returns the new one, once. The tenant's administrator only: the
   * operator is refused (issue 070). The replaced credential works for a grace period (TenantInfo says until when).
   */
  rotateCredential(tenantId: string, by: TenantCaller) {
    return this.run(async () => {
      const minted = await mintToken(TENANT_TOKEN_PREFIX);
      const tenant = this.directory.rotateCredential(tenantId, minted.hash, by);
      return { tenant, credential: minted.token };
    });
  }

  bindInstallation(tenantId: string, installationId: unknown, by: TenantCaller, reason: unknown) {
    return this.run(() => this.directory.bindInstallation(tenantId, installationId, by, reason));
  }

  unbindInstallation(tenantId: string, installationId: unknown, by: TenantCaller, reason: unknown) {
    return this.run(() => this.directory.unbindInstallation(tenantId, installationId, by, reason));
  }

  /** Creates a workspace owned by the tenant and binds its Coordinator to that tenant. Tenant administrator. */
  createWorkspace(tenantId: string, name: unknown, by: TenantCaller) {
    return this.run(async (): Promise<{ workspace: WorkspaceRecord; created: boolean }> => {
      const result = this.directory.createWorkspace(tenantId, name, by);
      // Always bind, even for a repeat: it is idempotent, and it repairs a bind that failed after the record was written.
      const coordinator = this.env.COORDINATOR.get(this.env.COORDINATOR.idFromName(doNameFor(tenantId, result.workspace.name)));
      if (!(await coordinator.bindTenant(tenantId))) throw new TenantError("conflict", "That workspace name cannot be used.");
      return result;
    });
  }

  listWorkspaces(tenantId: string, by: TenantCaller) {
    return this.run(() => this.directory.listWorkspaces(tenantId, by));
  }

  events(tenantId: string, since: number, by: TenantCaller): Promise<RegistryReply<TenantEvent[]>> {
    return this.run(() => this.directory.events(tenantId, since, by));
  }

  // ----- Security webhook (docs/issues/074) -----

  /** The tenant's webhook, without its URL or secret, or null. Tenant administrator, as for the three below. */
  webhook(tenantId: string, by: TenantCaller) {
    return this.run(() => ({ webhook: this.directory.webhook(tenantId, by) ?? null }));
  }

  /** Sets or replaces the URL. The first time, the reply has the signing secret, this once. */
  setWebhook(tenantId: string, url: unknown, by: TenantCaller) {
    return this.run(async () => {
      const secret = (await mintToken(WEBHOOK_SECRET_PREFIX)).token;
      const { webhook, issued } = this.directory.setWebhook(tenantId, url, secret, by, this.allowLocal());
      return { webhook, ...(issued ? { secret } : {}) };
    });
  }

  /** A new signing secret, returned this once. */
  rotateWebhookSecret(tenantId: string, by: TenantCaller) {
    return this.run(async () => {
      const secret = (await mintToken(WEBHOOK_SECRET_PREFIX)).token;
      return { webhook: this.directory.rotateWebhookSecret(tenantId, secret, by), secret };
    });
  }

  removeWebhook(tenantId: string, by: TenantCaller) {
    return this.run(() => ({ removed: this.directory.removeWebhook(tenantId, by) }));
  }

  private allowLocal(): boolean {
    return flag(this.env.ALLOW_LOCAL_PROBES);
  }

  /**
   * Sends the notices that are due, then sets the alarm for the next one. This is the registry's only use of its alarm.
   * TenantSqlStore sets it when a notice is queued, so no request waits for a webhook.
   */
  async alarm(): Promise<void> {
    let earliest = 0;
    try {
      await deliverDue(this.directory, { allowLocal: this.allowLocal() });
    } catch (err) {
      console.error("registry: sending webhook notices failed", errorFields(err));
      earliest = Date.now() + ALARM_PAUSE_MS; // what failed may still be due, and must not make a tight loop
    }
    const next = this.directory.nextDeliveryAt();
    if (next !== undefined) await this.ctx.storage.setAlarm(Math.max(next, earliest, Date.now()));
  }

  // ----- Deletion (docs/issues/071) -----
  //
  // The order makes a failure at any point safe to repeat: the directory marks the record deleting first (routing
  // stops at once), then each workspace's Coordinator is purged, and only then is the record removed. A failure
  // leaves the mark, the reply is 503 `unavailable`, and the same DELETE picks up where it stopped. Nothing is ever
  // left in a Coordinator without a registry record pointing at it.

  /** Deletes one of the tenant's workspaces: its administrator, with its current credential. */
  deleteWorkspace(tenantId: string, name: unknown, by: TenantCaller): Promise<RegistryReply<WorkspaceDeletion>> {
    return this.run(async () => {
      const { workspace, actor } = this.directory.beginWorkspaceDeletion(tenantId, name, by);
      return this.completeWorkspaceDeletion(tenantId, workspace.name, actor);
    });
  }

  /**
   * Deletes a tenant: the operator or the tenant's administrator (current credential). Every workspace is purged
   * and removed, then its installations, credentials and events go, leaving one `tenant_deleted` tombstone. `reason`:
   * why, required of the operator (issue 074).
   */
  deleteTenant(tenantId: string, by: TenantCaller, reason: unknown): Promise<RegistryReply<TenantDeletionReply>> {
    return this.run(async (): Promise<TenantDeletionReply> => {
      const begun = this.directory.beginTenantDeletion(tenantId, by, reason);
      if (begun.state === "deleted") return { tenantId, deleted: true, alreadyDeleted: true, workspaces: [], tombstone: begun.tombstone };
      return this.once(`tenant\u0000${tenantId}`, async () => {
        const workspaces: WorkspaceDeletion[] = [];
        for (const name of begun.workspaces) workspaces.push(await this.completeWorkspaceDeletion(tenantId, name, begun.actor));
        const tombstone = this.directory.finishTenantDeletion(tenantId, begun.actor, begun.reason);
        return { tenantId, deleted: true as const, workspaces, tombstone };
      });
    });
  }

  /** Steps 2 and 3 for a workspace already marked deleting: purge its Coordinator, then remove its record. */
  private completeWorkspaceDeletion(tenantId: string, name: string, actor: TenantActorRecord): Promise<WorkspaceDeletion> {
    return this.once(`workspace\u0000${tenantId}\u0000${name}`, async () => {
      const coordinatorRows = await this.purgeCoordinator(tenantId, name);
      this.directory.finishWorkspaceDeletion(tenantId, name, actor);
      return { tenantId, workspace: name, deleted: true as const, coordinatorRows, registryRecord: false as const };
    });
  }

  /**
   * Purges a workspace's Coordinator and returns the rows it reports left (0). Any failure, or a Coordinator that
   * refuses or keeps a row, is `unavailable`: the record stays marked, and repeating the request finishes it.
   */
  private async purgeCoordinator(tenantId: string, name: string): Promise<number> {
    let result: { purged: boolean; rows: number };
    try {
      result = await this.env.COORDINATOR.get(this.env.COORDINATOR.idFromName(doNameFor(tenantId, name))).purge(tenantId);
    } catch (err) {
      console.error("registry: purging a workspace failed", errorFields(err));
      throw new TenantError("unavailable", "The workspace's data could not be deleted. Nothing is routed to it any more; repeat the DELETE to finish.");
    }
    if (!result.purged || result.rows !== 0) {
      console.error("registry: a workspace's purge was refused or incomplete", { purged: result.purged, rows: result.rows });
      throw new TenantError("unavailable", "The workspace's data could not be verified deleted. Repeat the DELETE to finish.");
    }
    return result.rows;
  }

  /** Runs `fn` once per key at a time in this instance: a concurrent call with the same key gets the running call's result. */
  private once<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const current = this.running.get(key);
    if (current) return current as Promise<T>;
    const started = fn().finally(() => this.running.delete(key));
    this.running.set(key, started);
    return started;
  }

  // ----- Restore (docs/issues/078): the steps are in src/do/restore.ts -----

  /** Restores whose request is at work in this instance, by restore id. */
  private readonly restoring = new Set<string>();

  /** Puts one workspace back to an earlier moment, or finishes an interrupted restore. Operator. */
  restoreWorkspace(tenantId: string, workspace: string, request: RestoreRequest, by: TenantCaller): Promise<RegistryReply<RestoreReply>> {
    return this.run(() => runRestore(this.directory, this.env.COORDINATOR, this.restoring, tenantId, workspace, request, by));
  }

  /** A Coordinator asks this each time it starts, before it answers anyone: is a restore of it unfinished? */
  restoreState(objectId: string): RestoreState | undefined {
    return this.directory.restoreState(objectId, this.restoring);
  }

  // ----- GitHub installation lifecycle (docs/issues/071, docs/issues/076): called by the webhook and the resync -----

  /** GitHub reported the App uninstalled: unbinds it from its tenant, if any. Returns that tenant, so its watches can be forgotten. */
  githubInstallationDeleted(installationId: number) {
    return this.run(() => this.directory.installationDeleted(installationId));
  }

  /** GitHub reported the App installed: an installation no tenant owns is recorded as pending, for the operator to bind. */
  githubInstallationCreated(installationId: number, account?: string) {
    return this.run(() => this.directory.installationCreated(installationId, account));
  }

  /** Installations waiting for the operator to bind them. Operator. */
  pendingInstallations(by: TenantCaller): Promise<RegistryReply<PendingInstallation[]>> {
    return this.run(() => this.directory.pendingInstallations(by));
  }

  /** The tenant that owns an installation and all its workspaces, so an uninstall can tell each one. */
  githubBinding(installationId: number) {
    return this.directory.installationBinding(installationId);
  }

  /** Every installation a tenant owns, for the hourly resync. */
  githubBindings() {
    return this.directory.installationBindings();
  }

  /** What a resync covers, for the tenant's administrator. At most one a minute per tenant. */
  async githubResyncPlan(tenantId: string, by: TenantCaller): Promise<RegistryReply<ResyncPlan>> {
    const plan = await this.run(() => this.directory.resyncPlan(tenantId, by));
    if (!plan.ok) return plan;
    const now = Date.now();
    if (now - (this.lastResync.get(tenantId) ?? -Infinity) < RESYNC_COOLDOWN_MS) {
      return { ok: false, status: 429, error: "rate_limited", message: "A resync ran less than a minute ago. Retry later." };
    }
    this.lastResync.set(tenantId, now);
    return plan;
  }

  /**
   * Counts a webhook delivery whose signature failed, and alerts when an hour holds more than
   * MAX_SIGNATURE_FAILURES_PER_HOUR: the App's webhook secret and the Worker's differ, so deliveries are being
   * lost, or someone is probing. One alert an hour. One the webhook did not take is tried again at the next failure.
   */
  async githubSignatureFailed(): Promise<void> {
    const kv = this.ctx.storage.kv;
    const { state, alert } = addSignatureFailure(kv.get<SignatureFailures>(SIGNATURE_FAILURES_KEY), Date.now());
    // Marked before the await, so a failure that arrives while the alert is on its way does not send another.
    kv.put(SIGNATURE_FAILURES_KEY, alert ? { ...state, alertedAt: Date.now() } : state);
    if (!alert) return;
    securityEvent("github_signature_failures", { count: state.times.length, windowMinutes: 60 });
    const env = this.env as Env & Pick<CanaryEnv, "ALERT_WEBHOOK_URL">;
    const text = `Agent Lock Manager: more than ${MAX_SIGNATURE_FAILURES_PER_HOUR} GitHub webhook deliveries failed signature verification in the last hour. Check that GITHUB_WEBHOOK_SECRET matches the App's webhook secret; until it does, pull request events are lost.`;
    if (env.ALERT_WEBHOOK_URL && !(await sendAlert(env, text))) kv.put(SIGNATURE_FAILURES_KEY, state);
  }

  /** One read for the Worker's routing decision. Not a RegistryReply: it cannot fail except by throwing. */
  resolve(tenantId: string, workspace: string, credentialHash: string): Resolution {
    return this.directory.resolve(tenantId, workspace, credentialHash);
  }

  /** The tenant a GitHub installation belongs to, and whether it owns the workspace, for the webhook. */
  githubTarget(installationId: number, workspace: string): { tenantId: string; status: "active" | "suspended"; workspace: boolean; limits: TenantLimits } | undefined {
    const bound = this.directory.tenantForInstallation(installationId);
    return bound ? { ...bound, limits: this.directory.limitsOf(bound.tenantId), workspace: this.directory.hasWorkspace(bound.tenantId, workspace) } : undefined;
  }
}

export type { TenantInfo };
