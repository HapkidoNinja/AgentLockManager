// The restore route (docs/issues/078, docs/runbooks/restore.md):
//
//   POST /v1/tenants/<tenant>/workspaces/<workspace>/restore   the operator
//     {"minutesAgo": 10, "reason": "..."} | {"at": <ms or ISO time>, "reason": "..."} | {"undo": true, "reason": "..."}
//     {"resume": true}   finish an interrupted restore
//
// A default-tenant workspace uses the tenant name "default". The reply holds times and counts, and nothing from
// inside the workspace: the operator still has no access to a tenant's workspaces.

import { isHosted } from "../core/config";
import { InputError, readBoundedText } from "../core/limits";
import { parseRestoreRequest, type RestoreRequest } from "../core/restore";
import { DEFAULT_TENANT, limitsFor } from "../core/tenancy";
import type { Env } from "../do/coordinator";
import { resyncAll, resyncTenant, type ResyncSummary } from "../github/resync";
import { githubConfigured } from "../github/webhook";
import { errorFields } from "../ops/events";
import { callerOf, json, registry, reply } from "./gateway";
import { limitTenant, type LimitEnv } from "./limits";

const RESTORE = /^\/v1\/tenants\/([a-z0-9-]{1,40})\/workspaces\/([A-Za-z0-9._-]{1,128})\/restore\/?$/;

/** Serves the route above. Undefined: not it. */
export async function handleRestoreRoute(request: Request, env: Env & LimitEnv): Promise<Response | undefined> {
  const url = new URL(request.url);
  const m = url.pathname.match(RESTORE);
  if (!m) return undefined;
  const [, tenantId, workspace] = m;
  if (request.method !== "POST") return json({ error: "method_not_allowed" }, 405);
  // A hosted deployment has no default tenant, by any path (docs/issues/069).
  if (tenantId === DEFAULT_TENANT && isHosted(env)) return json({ error: "not_found" }, 404);
  const by = await callerOf(env, request, tenantId);
  if (by instanceof Response) return by;
  // Before the body is read, so no one else learns what a valid request looks like. The registry checks again.
  if (by.role === "tenant_admin") return json({ error: "forbidden", message: "Only the operator may restore a workspace." }, 403);
  const limited = await chargeTenant(env, tenantId, workspace);
  if (limited) return limited;

  let wanted: RestoreRequest;
  try {
    const body = JSON.parse((await readBoundedText(request)) || "{}") as unknown;
    if (body === null || typeof body !== "object" || Array.isArray(body)) throw new InputError("body", "The body must be a JSON object.");
    wanted = parseRestoreRequest(body as Record<string, unknown>, Date.now());
  } catch (err) {
    if (err instanceof InputError) return json({ error: err.code, field: err.field, message: err.message }, err.code === "payload_too_large" ? 413 : 400);
    return json({ error: "bad_request", message: "The body is not valid JSON." }, 400);
  }

  const result = await registry(env).restoreWorkspace(tenantId, workspace, wanted, by);
  if (!result.ok) return reply(result);
  const github = await resync(env, tenantId, workspace, url.origin);
  return json({ ...result.value, ...(github ? { github } : {}) }, 200, { "cache-control": "no-store" });
}

/**
 * Counts the request against the tenant's requests per minute, like any other to its workspaces (docs/issues/072). A
 * suspended tenant is not counted, as on its workspace routes, so its agents' traffic cannot hold up a restore.
 */
async function chargeTenant(env: Env & LimitEnv, tenantId: string, workspace: string): Promise<Response | undefined> {
  if (tenantId === DEFAULT_TENANT) return undefined; // it has no limits
  const known = await registry(env).resolve(tenantId, workspace, "");
  if (known.tenant === "suspended") return undefined;
  return limitTenant(env, tenantId, (known.limits ?? limitsFor()).requestsPerMinute);
}

/**
 * Pull requests opened since the restored moment are not watched any more, so their last check would stand. The
 * hourly resync finds them; this does it now. The restore itself is complete whatever comes of it.
 */
async function resync(env: Env, tenantId: string, workspace: string, origin: string): Promise<ResyncSummary | undefined> {
  if (!githubConfigured(env)) return undefined;
  try {
    if (tenantId === DEFAULT_TENANT) return await resyncAll(env, "request", { only: "default", origin });
    const bindings = (await registry(env).githubBindings()).filter((b) => b.tenantId === tenantId && b.status === "active");
    if (bindings.length === 0) return undefined;
    // The quota in force now, from the registry, which the restore did not touch.
    const { watchesPerWorkspace } = bindings[0];
    return await resyncTenant(env, { tenantId, installations: bindings.map((b) => b.installationId), workspaces: [workspace], watchesPerWorkspace }, origin);
  } catch (err) {
    console.error("github: the resync after a restore failed", errorFields(err));
    return undefined;
  }
}
