// GitHub administration routes (docs/issues/076, docs/github-app.md "Lifecycle and resync"):
//
//   POST /v1/tenants/<tenant>/github/resync     the tenant's administrator (the operator for the default tenant)
//   GET  /v1/github/installations/pending       the operator
//
// Authentication is the tenant routes' own (callerOf), and the registry decides what the caller may do.

import { isHosted } from "../core/config";
import { DEFAULT_TENANT } from "../core/tenancy";
import type { Env } from "../do/coordinator";
import { callerOf, json, registry, reply } from "../tenancy/gateway";
import { resyncAll, resyncTenant, type ResyncSummary } from "./resync";
import { githubConfigured } from "./webhook";

const RESYNC = /^\/v1\/tenants\/([a-z0-9-]{1,40})\/github\/resync\/?$/;
const PENDING = /^\/v1\/github\/installations\/pending\/?$/;

/** 502 when any part could not be read from GitHub, so a caller never takes a partial resync for a full one. */
function summaryReply(sum: ResyncSummary): Response {
  if (sum.failures === 0) return json({ ok: true, ...sum });
  return json({ ok: false, error: "github_unavailable", message: "Part of the resync failed. The hourly resync tries again, or repeat the request.", ...sum }, 502);
}

/** Serves the routes above. Undefined: not one of them. */
export async function handleGitHubRoute(request: Request, env: Env): Promise<Response | undefined> {
  const url = new URL(request.url);
  const resync = url.pathname.match(RESYNC);
  if (!resync && !PENDING.test(url.pathname)) return undefined;
  if (request.method !== (resync ? "POST" : "GET")) return json({ error: "method_not_allowed" }, 405);

  const tenantId = resync?.[1];
  // A hosted deployment has no default tenant, by any path (docs/issues/069).
  if (tenantId === DEFAULT_TENANT && isHosted(env)) return json({ error: "not_found" }, 404);
  const by = await callerOf(env, request, tenantId);
  if (by instanceof Response) return by;

  if (tenantId === undefined) return reply(await registry(env).pendingInstallations(by));

  if (tenantId === DEFAULT_TENANT) {
    // The registry holds no record of the default tenant: the operator administers it.
    if (by.role === "tenant_admin") return json({ error: "unauthorized", message: "Invalid or revoked token." }, 401);
    if (!githubConfigured(env)) return notConfigured();
    return summaryReply(await resyncAll(env, "request", { only: "default", origin: url.origin }));
  }
  const plan = await registry(env).githubResyncPlan(tenantId, by);
  if (!plan.ok) return reply(plan);
  if (!githubConfigured(env)) return notConfigured();
  return summaryReply(await resyncTenant(env, plan.value, url.origin));
}

function notConfigured(): Response {
  return json({ error: "github_not_configured", message: "This deployment has no GitHub App." }, 409);
}
