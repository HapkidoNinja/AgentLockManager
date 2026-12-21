import { DurableObject } from "cloudflare:workers";
import { mintToken, TENANT_TOKEN_PREFIX } from "../core/engine";
import {
  doNameFor,
  ENROLLMENT_CODE_PREFIX,
  RECOVERY_CODE_PREFIX,
  TenantDirectory,
  TenantError,
  type Resolution,
  type TenantCaller,
  type TenantEvent,
  type TenantInfo,
  type WorkspaceRecord,
} from "../core/tenancy";
import type { Env } from "./coordinator";
import { TenantSqlStore } from "./tenant-sql-store";

/** The reply of every registry call: a value, or the refusal as an HTTP status and code. RPC does not keep error classes, so errors travel as values. */
export type RegistryReply<T> = { ok: true; value: T } | { ok: false; status: number; error: string; message: string };

const STATUS: Record<string, number> = { unauthorized: 401, forbidden: 403, not_found: 404, conflict: 409, invalid_input: 400, limit: 429 };

/**
 * The tenant registry (docs/issues/049, docs/design.md "Tenants"): one Durable Object for the
 * deployment, holding which tenants and workspaces exist, each tenant's administrator credential
 * (as a hash), the GitHub App installation each tenant owns, and the lifecycle events.
 *
 * It is reached only over RPC from the Worker, never over HTTP, so no API client can address it.
 * Rules live in TenantDirectory (src/core/tenancy.ts); this class is the adapter. Every request
 * to a tenant's workspace asks it one question (resolve), so it is the one place a suspension or
 * a rotated credential takes effect at once. Sharding it per tenant is deferred (docs/issues/049).
 */
export class TenantRegistry extends DurableObject<Env> {
  private readonly directory: TenantDirectory;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.directory = new TenantDirectory(new TenantSqlStore(ctx.storage));
  }

  private async run<T>(fn: () => T | Promise<T>): Promise<RegistryReply<T>> {
    try {
      return { ok: true, value: await fn() };
    } catch (err) {
      if (err instanceof TenantError) return { ok: false, status: STATUS[err.code] ?? 400, error: err.code, message: err.message };
      console.error("registry: unexpected failure", { error: String(err) });
      return { ok: false, status: 500, error: "internal", message: "The tenant registry failed." };
    }
  }

  /**
   * Creates a tenant and returns its one-time enrollment code, once (issue 070). Operator. The reply holds no
   * credential: the tenant gets that by redeeming the code itself.
   */
  createTenant(input: { id: unknown; label?: unknown }, by: TenantCaller) {
    return this.run(async () => {
      const code = await mintToken(ENROLLMENT_CODE_PREFIX);
      const id = crypto.randomUUID();
      const tenant = this.directory.createTenant({ id: input.id, label: input.label, enrollment: { id, hash: code.hash } }, by);
      return { tenant, enrollment: { id, code: code.token, expiresAt: tenant.enrollment!.expiresAt } };
    });
  }

  /** A fresh enrollment code for a tenant that has not enrolled, once. Operator. */
  reissueEnrollment(tenantId: string, by: TenantCaller) {
    return this.run(async () => {
      const code = await mintToken(ENROLLMENT_CODE_PREFIX);
      const id = crypto.randomUUID();
      const tenant = this.directory.reissueEnrollment(tenantId, { id, hash: code.hash }, by);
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

  /**
   * Suspends or resumes a tenant. The registry stops routing to it at once; each workspace is
   * then told, so its own Coordinator refuses requests and closes its dashboard sockets even if
   * a request somehow arrived another way. A workspace that could not be told is listed: repeat the call.
   */
  setStatus(tenantId: string, status: "active" | "suspended", by: TenantCaller) {
    return this.run(async () => {
      const tenant = this.directory.setStatus(tenantId, status, by);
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

  bindInstallation(tenantId: string, installationId: unknown, by: TenantCaller) {
    return this.run(() => this.directory.bindInstallation(tenantId, installationId, by));
  }

  unbindInstallation(tenantId: string, installationId: unknown, by: TenantCaller) {
    return this.run(() => this.directory.unbindInstallation(tenantId, installationId, by));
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

  /** One read for the Worker's routing decision. Not a RegistryReply: it cannot fail except by throwing. */
  resolve(tenantId: string, workspace: string, credentialHash: string): Resolution {
    return this.directory.resolve(tenantId, workspace, credentialHash);
  }

  /** The tenant a GitHub installation belongs to, and whether it owns the workspace, for the webhook. */
  githubTarget(installationId: number, workspace: string): { tenantId: string; status: "active" | "suspended"; workspace: boolean } | undefined {
    const bound = this.directory.tenantForInstallation(installationId);
    return bound ? { ...bound, workspace: this.directory.hasWorkspace(bound.tenantId, workspace) } : undefined;
  }
}

export type { TenantInfo };
