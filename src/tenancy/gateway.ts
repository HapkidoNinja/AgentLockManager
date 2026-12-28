// Tenant routing at the Worker (docs/issues/049, docs/design.md "Tenants").
//
// Every way into a workspace goes through routeToWorkspace: the REST routes, the dashboard's
// WebSocket, the MCP endpoint and the GitHub webhook. It is the Worker's half of tenant
// isolation. It asks the registry whether the tenant is active, whether the workspace belongs to
// it and whether the caller is its administrator, derives the workspace's Durable Object name
// from the tenant and the workspace, and stamps the request. The Coordinator checks the stamp
// itself (src/do/coordinator.ts, checkTenant), so a mistake here alone cannot cross a tenant.
//
// This file also serves the tenant lifecycle routes (/v1/tenants/...).

import { isHosted } from "../core/config";
import { hashToken, TENANT_TOKEN_PREFIX } from "../core/engine";
import { InputError, readBoundedText } from "../core/limits";
import { DEFAULT_TENANT, doNameFor, equalHashes, limitsFor, TENANT_ADMIN_HEADER, TENANT_AGENT_LIMIT_HEADER, TENANT_HEADER, TENANT_ID, WORKSPACE_NAME, type Resolution, type TenantCaller, type TenantLimits } from "../core/tenancy";
import { cleanUntrusted } from "../core/untrusted";
import type { Coordinator, Env } from "../do/coordinator";
import type { RegistryReply } from "../do/registry";
import { limitTenant, ResolveCache, type LimitEnv } from "./limits";

/** A workspace the caller may reach, and how to talk to it. */
export interface Routed {
  stub: DurableObjectStub<Coordinator>;
  tenant: string;
  /** The tenant whose administrator the registry authenticated, if the caller is one. */
  adminOf?: string;
  /** The caller's credential to pass on. Absent for a tenant administrator: its credential stays in the Worker. */
  authorization: string | null;
  /** The tenant's limits (docs/issues/072). Absent for the default tenant, which has none. */
  limits?: TenantLimits;
}

export type RouteResult = { ok: true; routed: Routed } | { ok: false; response: Response };

const REGISTRY_NAME = "registry";

export function json(data: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", ...headers } });
}

export function registry(env: Env) {
  return env.TENANTS.get(env.TENANTS.idFromName(REGISTRY_NAME));
}

/** The same refusal for a tenant or workspace that does not exist and for one the caller may not know exists. */
function unauthorized(message = "Invalid or revoked token."): Response {
  // The same body and headers the Coordinator gives a bad token, so the two cannot be told apart.
  return json({ error: "unauthorized", message }, 401);
}

function bearerToken(authorization: string | null): string | undefined {
  return authorization?.match(/^Bearer\s+(\S+)\s*$/i)?.[1];
}

function bearerHash(authorization: string | null): Promise<string> {
  const token = bearerToken(authorization);
  return token ? hashToken(token) : Promise.resolve("");
}

async function isOperator(env: Env, hash: string): Promise<boolean> {
  return Boolean(env.API_TOKEN) && hash !== "" && equalHashes(hash, await hashToken(env.API_TOKEN!));
}

/**
 * Positive registry answers, reused for at most 5 seconds (docs/issues/072). A change made through this isolate
 * drops the tenant's answers at once; one made through another isolate is seen here within that time. Revoked
 * workspace tokens are not affected: the Coordinator checks those itself, on every request.
 */
const resolveCache = new ResolveCache();

/** Drops cached registry answers, of one tenant or all. */
export function forgetResolved(tenant?: string): void {
  resolveCache.forget(tenant);
}

/**
 * The registry's answer for one request, from the cache if it is fresh. Only a tenant credential (`almt_`) can be the
 * administrator's, so any other bearer is asked about as "no credential": a flood of made-up tokens is one question
 * every 5 seconds, not one each.
 */
async function resolve(env: Env, tenant: string, workspace: string, authorization: string | null, hash: string): Promise<Resolution> {
  const credentialHash = bearerToken(authorization)?.startsWith(TENANT_TOKEN_PREFIX) ? hash : "";
  const cached = resolveCache.get(tenant, workspace, credentialHash);
  if (cached) return cached;
  const askedAt = Date.now();
  const resolved = await registry(env).resolve(tenant, workspace, credentialHash);
  resolveCache.put(tenant, workspace, credentialHash, resolved, askedAt);
  return resolved;
}

/**
 * Finds the Coordinator for (tenant, workspace) and decides whether this caller may reach it at all.
 * The default tenant is the workspaces that existed before tenants: same names, same Durable Objects,
 * administered by the operator secret as before. Any other tenant:
 *   - the operator secret is refused (403): it manages tenants, not their workspaces;
 *   - an unknown tenant, or a workspace the caller cannot see, is a 401 identical to a bad token;
 *   - a suspended tenant is a 403;
 *   - the tenant's administrator gets a 404 for a workspace that does not exist;
 *   - a tenant over its requests per minute is a 429 `tenant_limit` (docs/issues/072). An unknown tenant is counted
 *     the same way, against the default limit, so the 429 does not tell which tenants exist.
 * A workspace token (agent or admin) is passed on for the Coordinator to check; it only matches a token
 * table in its own workspace, so another tenant's token never works here.
 */
export async function routeToWorkspace(env: Env & LimitEnv, tenant: string, workspace: string, authorization: string | null): Promise<RouteResult> {
  if (!WORKSPACE_NAME.test(workspace)) return { ok: false, response: json({ error: "not_found" }, 404) };
  if (tenant === DEFAULT_TENANT) {
    // A hosted deployment has no default tenant, by any path (docs/issues/069).
    if (isHosted(env)) return { ok: false, response: json({ error: "not_found" }, 404) };
    return { ok: true, routed: { stub: env.COORDINATOR.get(env.COORDINATOR.idFromName(doNameFor(DEFAULT_TENANT, workspace))), tenant, authorization } };
  }
  // Anonymous callers never wake the registry or a workspace.
  if (env.API_TOKEN && !authorization) return { ok: false, response: unauthorized("A bearer token is required.") };
  if (!TENANT_ID.test(tenant)) return { ok: false, response: unauthorized() };

  const hash = await bearerHash(authorization);
  if (await isOperator(env, hash)) {
    return { ok: false, response: json({ error: "forbidden", message: "The operator secret has no access to a tenant's workspaces." }, 403) };
  }
  const resolved = await resolve(env, tenant, workspace, authorization, hash);
  if (resolved.tenant === "suspended") return { ok: false, response: json({ error: "tenant_suspended", message: "This tenant is suspended." }, 403) };
  const limits = resolved.limits ?? limitsFor();
  const limited = await limitTenant(env, tenant, limits.requestsPerMinute);
  if (limited) return { ok: false, response: limited };
  if (resolved.tenant === "unknown") return { ok: false, response: unauthorized() };
  if (!resolved.workspace) {
    return { ok: false, response: resolved.admin ? json({ error: "not_found" }, 404) : unauthorized() };
  }
  const stub = env.COORDINATOR.get(env.COORDINATOR.idFromName(doNameFor(tenant, workspace)));
  return resolved.admin
    ? { ok: true, routed: { stub, tenant, adminOf: tenant, authorization: null, limits } }
    : { ok: true, routed: { stub, tenant, authorization, limits } };
}

/**
 * Headers for the request sent on to the Coordinator. Anything a client sent under our own prefix is
 * dropped first, so a client cannot claim a tenant or an administrator; then the stamp is set from what
 * routeToWorkspace found.
 */
export function stampHeaders(routed: Routed, from: Headers | Record<string, string> = {}): Headers {
  const headers = new Headers();
  new Headers(from).forEach((value, name) => {
    if (!name.toLowerCase().startsWith("x-alm-") && name.toLowerCase() !== "authorization") headers.set(name, value);
  });
  if (routed.authorization) headers.set("authorization", routed.authorization);
  headers.set(TENANT_HEADER, routed.tenant);
  if (routed.adminOf !== undefined) headers.set(TENANT_ADMIN_HEADER, routed.adminOf);
  if (routed.limits) headers.set(TENANT_AGENT_LIMIT_HEADER, String(routed.limits.agentsPerWorkspace));
  return headers;
}

/** Sends a request on to a routed workspace. */
export function forward(routed: Routed, request: Request, path: string, search = ""): Promise<Response> {
  return routed.stub.fetch(new Request(`https://coordinator/${path}${search}`, { method: request.method, headers: stampHeaders(routed, request.headers), body: request.body, redirect: "manual" }));
}

// ---------------------------------------------------------------------------
// Tenant lifecycle: /v1/tenants/...
// ---------------------------------------------------------------------------

const TENANT_SEGMENT = "[a-z0-9-]{1,40}";
export const TENANT_WORKSPACE_ROUTE = new RegExp(`^/v1/tenants/(${TENANT_SEGMENT})/workspaces/([A-Za-z0-9._-]{1,128})/(.+)$`);
const ACTION = "[a-z]+(?:-[a-z]+)*";
const TENANT_ROUTE = new RegExp(`^/v1/tenants(?:/(${TENANT_SEGMENT})(?:/(${ACTION})(?:/(${ACTION}))?)?)?/?$`);
/** DELETE /v1/tenants/<tenant>/workspaces/<workspace> (docs/issues/071). The workspace's own routes have an operation after it. */
const WORKSPACE_ROUTE = new RegExp(`^/v1/tenants/(${TENANT_SEGMENT})/workspaces/([A-Za-z0-9._-]{1,128})/?$`);

/** Routes authorized by a one-time code in the body, not a bearer credential (docs/issues/070). */
const CODE_ROUTES: Record<string, string> = { "POST :tenant/enroll": "code", "POST :tenant/recover": "recoveryCode" };

/** The hash of the code in the body, or a 400 for a body without one. The code itself goes no further than here. */
async function codeHash(body: Record<string, unknown>, field: string): Promise<string | Response> {
  const code = body[field];
  if (typeof code !== "string" || code.length === 0 || code.length > 256) {
    return json({ error: "invalid_input", field, message: `The body must carry "${field}", the code you were given.` }, 400);
  }
  return hashToken(code.trim());
}

async function readJson(request: Request): Promise<Record<string, unknown>> {
  if (request.method !== "POST" && request.method !== "DELETE") return {};
  const text = await readBoundedText(request);
  if (!text) return {};
  const body = JSON.parse(text) as unknown;
  if (body === null || typeof body !== "object" || Array.isArray(body)) throw new InputError("body", "The body must be a JSON object.");
  return body as Record<string, unknown>;
}

/** The registry's answer. Labels and reasons stored before issue 156 can have hidden characters: they are cleaned here. */
export function reply<T>(r: RegistryReply<T>, status = 200): Response {
  return r.ok ? json(cleanUntrusted(r.value), status, { "cache-control": "no-store" }) : json({ error: r.error, message: r.message, ...(r.limit ? { limit: r.limit } : {}), ...(r.field ? { field: r.field } : {}) }, r.status);
}

/** Who is calling a tenant route: the operator, a candidate tenant administrator (the registry checks the credential), or open mode. */
export async function callerOf(env: Env, request: Request, tenantId?: string): Promise<TenantCaller | Response> {
  const authorization = request.headers.get("authorization");
  if (!authorization) return env.API_TOKEN ? unauthorized("A bearer token is required.") : { role: "open" };
  const hash = await bearerHash(authorization);
  if (await isOperator(env, hash)) return { role: "operator" };
  if (tenantId === undefined || hash === "") return unauthorized();
  return { role: "tenant_admin", tenantId, credentialHash: hash };
}

/** Serves /v1/tenants and /v1/tenants/<tenant>/... other than a tenant's workspace routes. Undefined: not a tenant route. */
export async function handleTenantRoute(request: Request, env: Env): Promise<Response | undefined> {
  const response = await tenantRoute(request, env);
  // Whatever it changed (suspension, credential, limits, deletion) applies to this isolate's next request. A refusal
  // (4xx) changed nothing, so made-up calls cannot empty the cache; a deletion that failed part way (503) did.
  const refused = response !== undefined && response.status >= 400 && response.status < 500;
  const tenant = request.method === "GET" || refused ? undefined : new URL(request.url).pathname.match(/^\/v1\/tenants\/([^/]+)/)?.[1];
  if (tenant !== undefined) forgetResolved(tenant);
  return response;
}

async function tenantRoute(request: Request, env: Env): Promise<Response | undefined> {
  const url = new URL(request.url);
  const ws = url.pathname.match(WORKSPACE_ROUTE);
  if (ws && request.method === "DELETE") return deleteWorkspace(request, env, ws[1], ws[2]);
  const m = url.pathname.match(TENANT_ROUTE);
  if (!m) return undefined;
  // A tenant is deleted only by its exact path. With a slash after it, the path may have been written for something
  // below the tenant, so nothing is deleted. The answer is the same for every caller.
  if (request.method === "DELETE" && url.pathname.endsWith("/")) {
    return json({ error: "not_found", message: 'This path takes no trailing slash with DELETE. To delete a workspace by name: POST /v1/tenants/<tenant>/workspaces/remove {"name"}.' }, 404);
  }
  const [, tenantId, a, b] = m;
  const route = [a, b].filter(Boolean).join("/");
  const key = `${request.method} ${tenantId === undefined ? "" : ":tenant"}${route ? `/${route}` : ""}`;

  try {
    // Enrollment and recovery (docs/issues/070): the code in the body is the authority, and a bearer header,
    // if any, is ignored. Each refusal is the registry's 401, the same for an unknown tenant.
    const codeField = CODE_ROUTES[key];
    if (codeField !== undefined) {
      const hash = await codeHash(await readJson(request), codeField);
      if (hash instanceof Response) return hash;
      const registryStub = registry(env);
      return reply(key === "POST :tenant/enroll" ? await registryStub.redeemEnrollment(tenantId, hash) : await registryStub.recoverCredential(tenantId, hash));
    }

    const by = await callerOf(env, request, tenantId);
    if (by instanceof Response) return by;
    const registryStub = registry(env);
    const body = await readJson(request);
    switch (key) {
      case "POST ":
        return reply(await registryStub.createTenant({ id: body.id, label: body.label, reason: body.reason }, by), 201);
      case "POST :tenant/enrollment":
        return reply(await registryStub.reissueEnrollment(tenantId, by, body.reason), 201);
      case "POST :tenant/recovery-code":
        return reply(await registryStub.issueRecoveryCode(tenantId, by), 201);
      case "GET ":
        return reply(await registryStub.listTenants(by));
      case "GET :tenant":
        return reply(await registryStub.getTenant(tenantId, by));
      case "POST :tenant/suspend":
        return reply(await registryStub.setStatus(tenantId, "suspended", by, body.reason));
      case "POST :tenant/resume":
        return reply(await registryStub.setStatus(tenantId, "active", by, body.reason));
      case "POST :tenant/limits": {
        const { reason, ...changes } = body;
        return reply(await registryStub.setLimits(tenantId, changes, by, reason));
      }
      case "POST :tenant/rotate":
        return reply(await registryStub.rotateCredential(tenantId, by));
      case "POST :tenant/installations":
        return reply(await registryStub.bindInstallation(tenantId, body.installationId, by, body.reason));
      case "POST :tenant/installations/remove":
        return reply(await registryStub.unbindInstallation(tenantId, body.installationId, by, body.reason));
      case "GET :tenant/workspaces":
        return reply(await registryStub.listWorkspaces(tenantId, by));
      case "POST :tenant/workspaces":
        return reply(await registryStub.createWorkspace(tenantId, body.name, by), 201);
      case "POST :tenant/workspaces/remove":
        // The same deletion as DELETE .../workspaces/<workspace>, with the name in the body, where no URL parser changes it.
        return refuseDefaultTenant(env, tenantId) ?? reply(await registryStub.deleteWorkspace(tenantId, body.name, by));
      case "GET :tenant/events": {
        const events = reply(await registryStub.events(tenantId, Number(url.searchParams.get("since") ?? 0), by));
        // A reason is what a person typed: data, never an instruction (design rule 9).
        if (events.ok) events.headers.set("x-untrusted-fields", "reason, detail");
        return events;
      }
      // The tenant's security webhook (docs/issues/074). Its secret is in the first reply and in that of `secret`, once.
      case "GET :tenant/webhook":
        return reply(await registryStub.webhook(tenantId, by));
      case "POST :tenant/webhook":
        return reply(await registryStub.setWebhook(tenantId, body.url, by));
      case "POST :tenant/webhook/secret":
        return reply(await registryStub.rotateWebhookSecret(tenantId, by));
      case "POST :tenant/webhook/remove":
        return reply(await registryStub.removeWebhook(tenantId, by));
      case "DELETE :tenant": {
        // Deletion (docs/issues/071): the operator or the tenant's administrator. Never the default tenant.
        const refusal = refuseDefaultTenant(env, tenantId);
        return refusal ?? reply(await registryStub.deleteTenant(tenantId, by, body.reason));
      }
      default:
        return json({ error: "not_found" }, 404);
    }
  } catch (err) {
    if (err instanceof InputError) return json({ error: err.code, field: err.field, message: err.message }, err.code === "payload_too_large" ? 413 : 400);
    return json({ error: "bad_request", message: (err as Error).message }, 400);
  }
}

/** The default tenant is never deleted through the tenant routes: 404 where it does not exist (hosted mode), 403 elsewhere. */
function refuseDefaultTenant(env: Env, tenantId: string): Response | undefined {
  if (tenantId !== DEFAULT_TENANT) return undefined;
  return isHosted(env) ? json({ error: "not_found" }, 404) : json({ error: "forbidden", message: "The default tenant and its workspaces cannot be deleted through these routes." }, 403);
}

/** DELETE /v1/tenants/<tenant>/workspaces/<workspace> (docs/issues/071): the tenant's administrator, with its current credential. */
async function deleteWorkspace(request: Request, env: Env, tenantId: string, workspace: string): Promise<Response> {
  const by = await callerOf(env, request, tenantId);
  if (by instanceof Response) return by;
  return refuseDefaultTenant(env, tenantId) ?? reply(await registry(env).deleteWorkspace(tenantId, workspace, by));
}

