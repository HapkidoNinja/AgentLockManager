import { Coordinator, json, type Env } from "./do/coordinator";
import { TenantRegistry } from "./do/registry";
import { routeDashboard } from "./dashboard/route";
import { RESYNC_CRON, resyncAll } from "./github/resync";
import { handleGitHubRoute } from "./github/routes";
import { githubConfigured, handleGitHubWebhook } from "./github/webhook";
import { isHosted, isNotConfigured, isSecured } from "./core/config";
import { DEFAULT_TENANT } from "./core/tenancy";
import { runScheduledCanary, type CanaryEnv } from "./ops/canary";
import { forward, handleTenantRoute, routeToWorkspace, TENANT_WORKSPACE_ROUTE } from "./tenancy/gateway";
import { limitClient, type LimitEnv } from "./tenancy/limits";
import { handleRestoreRoute } from "./tenancy/restore";

export { Coordinator, TenantRegistry };

// Routes /v1/workspaces/<workspace>/<operation> (the default tenant) and
// /v1/tenants/<tenant>/workspaces/<workspace>/<operation> to that workspace's Coordinator.
// Tenancy is checked here first (src/tenancy/gateway.ts) and again in the Coordinator. Authentication
// and authorization of workspace tokens happen in the Coordinator, through the engine
// (docs/design.md, "Identity and access" and "Tenants"). Send `Authorization: Bearer <token>`.
// Tenant lifecycle, served by handleTenantRoute (docs/design.md, "Tenants"):
//   POST /v1/tenants {id,label?,reason} -> enrollment code   GET /v1/tenants    operator
//   GET  /v1/tenants/<t>           GET .../events                        operator or the tenant's administrator
//   POST /v1/tenants/<t>/suspend | resume | installations | installations/remove | enrollment | limits   operator, with a {reason}
//   POST /v1/tenants/<t>/enroll {code}  .../recover {recoveryCode}       whoever holds the code (docs/issues/070)
//   POST /v1/tenants/<t>/rotate | recovery-code                          the tenant's administrator (never the operator)
//   POST|GET /v1/tenants/<t>/workspaces {name}                           the tenant's administrator
//   DELETE /v1/tenants/<t>/workspaces/<ws> | POST .../workspaces/remove {name}   the tenant's administrator
//   DELETE /v1/tenants/<t>                                               the operator with a {reason}, or the tenant's administrator
//   GET|POST /v1/tenants/<t>/webhook {url} | POST .../webhook/secret | .../webhook/remove   the tenant's administrator (docs/issues/074)
// Restore (docs/issues/078), served by handleRestoreRoute:
//   POST /v1/tenants/<t>/workspaces/<ws>/restore {minutesAgo|at|undo, reason} | {resume}   operator
// GitHub administration (docs/issues/076), served by handleGitHubRoute:
//   POST /v1/tenants/<t>/github/resync                                   the tenant's administrator
//   GET  /v1/github/installations/pending                                operator
// The routes below take the tenant's path prefix too: /v1/tenants/<t>/workspaces/<ws>/<operation>.
//   POST tokens     { role: "admin" | "agent", agentId?, label? }   admin, operator
//   GET  tokens                                                    admin, operator
//   POST revoke     { tokenId } | { agentId }                      admin, operator
//   POST resources  { key, rank, modes? }                          admin, operator
//   POST agents     { name, meta?, label? }  -> agent + its token  admin, operator
//   POST claim      { key, mode?, ttlMs?, etaMs?, purpose?, nonce, wait? }  wait: {pingAfterMs?} declares that the agent will ask again (143)  agent
//   POST wait/withdraw { waitId }  the agent no longer waits (143)  agent
//   POST sign-off   { releaseLeaseIds? }  the agent is done for now; refused while it holds a lease it did not name (148)  agent
//   POST notice-address { kind: "slack", url, dashboardUrl? }  where messages about waiting agents go (144)  admin, operator
//   GET  notice-address  its host and health, never the URL | POST notice-address/remove   admin, operator
//   POST claim/batch { keys[], mode?, ttlMs?, etaMs?, purpose?, nonce, wait? }  all or none, sorted by the service (096); one wait for all  agent
//   POST sort       { keys[] }  keys in acquisition order (096)    any
//   POST heartbeat  { etaMs? }                                      agent
//   POST release    { leaseId }                                     agent
//   POST takeover   { leaseId, nonce, probeConfirmedFree? }         agent (a configured probe decides; docs/design.md "Probes")
//   POST probes     { prefix, url, timeoutMs?, retries? }          admin, operator (first probe returns the probe secret once)
//   GET  probes                                                    admin, operator
//   POST probes/remove { prefix }                                  admin, operator
//   POST probes/secret  -> a new probe secret, once                 admin, operator
//   POST grant-targets { resource, keys, maxLifeMs? }  a resource that checks signed grants (docs/design.md)  admin, operator
//   GET  grant-targets | POST grant-targets/remove { resource }     admin, operator
//   POST grant-targets/key { resource }  -> the next signing key, once | POST grant-targets/key/activate { resource, kid }  admin, operator
//   POST grant      { leaseId, resource, epoch }  -> a signed grant for a lease the agent holds  agent
//   POST gates      { sha, status, detail? }  gate result (018)     agent
//   POST write-refused { key, fencingToken|null, reason, attemptedBy?, nonce }  a write a resource refused (130)  agent
//   GET  write-refused?before=<seq>&limit=<n>  those reports, newest first, with the current lease  any
//   GET  settings                                                   any
//   POST settings   any of { pathCase, mergeGate, retention, reachability, requireGithubBinding, waiting, waitQueue }  admin, operator
//   GET  state                                                      any
//   GET  ledger?since=<seq>                                         any
//   GET  holders?key=<key>   live leases overlapping a key          any
//   GET  verify     read-only invariant check (docs/issues/075)     any
//   POST fence      { key, fencingToken }  may a write go ahead?    any
//   GET  live       WebSocket stream for the dashboard (read-only)  any
//   POST live/ticket  -> a single-use ticket that opens it, for 30 s  any
// Agent routes take the agent from the token; an agentId in the body must match it.
// The dashboard page is /dashboard/<workspace>, or /dashboard/<tenant>/<workspace>. It swaps its token for a ticket and puts
// that in the socket's URL (docs/issues/079); routeDashboard moves it into the Authorization header.
// The MCP interface for agents is /mcp/<workspace>, or /mcp/<tenant>/<workspace> (docs/mcp.md).
// The GitHub App webhook is POST /github/webhook (docs/github-app.md). It exists only when
// the App's secrets are set, and is authenticated by GitHub's signature, not a bearer token.
/** The default tenant's entry points: /v1/workspaces/..., /mcp/<ws> and /dashboard/<ws>, and the same under the tenant name "default". */
function isDefaultTenantPath(pathname: string): boolean {
  return /^\/v1\/workspaces(\/|$)/.test(pathname) || /^\/(?:mcp|dashboard)\/(?:default\/)?[^/]+\/?$/.test(pathname);
}

// Scheduled work, by cron (wrangler.jsonc): the hourly GitHub resync (docs/issues/076), in production and staging, and
// the canary (docs/issues/075), whose cron exists only in `env.staging`.
const worker = {
  async fetch(request: Request, env: Env & LimitEnv): Promise<Response> {
    // Live dashboard (docs/issues/006): serves /dashboard. A /live socket continues below and is
    // authorized in the Coordinator like GET state; this only moves its ticket from the URL into the header.
    const url = new URL(request.url);
    // /health always answers, and says whether the deployment is secured (docs/issues/069).
    if (url.pathname === "/" || url.pathname === "/health") {
      return json({ service: "agent-lock-manager", version: "0.1.0", secured: isSecured(env) });
    }
    // Fail closed: no API_TOKEN and no ALLOW_OPEN_MODE=true means nothing else is served.
    if (isNotConfigured(env)) {
      return json({ error: "not_configured", message: "API_TOKEN is not set. Set it with `wrangler secret put API_TOKEN`; for local development only, set ALLOW_OPEN_MODE=true." }, 503);
    }
    // Per client address, before anything reaches the registry or a workspace (docs/issues/072). A GitHub delivery is
    // not counted: all tenants' come from the same few addresses, and its signature is checked before the registry resolves anything.
    if (url.pathname !== "/github/webhook") {
      const limited = await limitClient(env, request);
      if (limited) return limited;
    }
    // A hosted deployment does not offer the default tenant (docs/issues/069).
    if (isHosted(env) && isDefaultTenantPath(url.pathname)) return json({ error: "not_found" }, 404);

    const dashboard = routeDashboard(request);
    if (dashboard instanceof Response) return dashboard;
    request = dashboard ?? request;

    // Remote MCP server for agents: /mcp/<workspace> or /mcp/<tenant>/<workspace>, Streamable HTTP, same
    // bearer tokens (docs/issues/003, docs/mcp.md). Its tools translate to the routes above.
    const mcp = url.pathname.match(/^\/mcp\/(?:([a-z0-9-]{1,40})\/)?([A-Za-z0-9._-]{1,128})$/);
    if (mcp) return (await import("./mcp/server")).serveMcp(request, env, mcp[2], mcp[1] ?? DEFAULT_TENANT);

    // GitHub merge check (docs/issues/007): checks pull requests against path leases.
    if (url.pathname === "/github/webhook") return handleGitHubWebhook(request, env);

    const github = await handleGitHubRoute(request, env);
    if (github) return github;

    const restore = await handleRestoreRoute(request, env);
    if (restore) return restore;

    // Tenant lifecycle (docs/issues/049).
    const tenantWorkspace = url.pathname.match(TENANT_WORKSPACE_ROUTE);
    if (!tenantWorkspace) {
      const lifecycle = await handleTenantRoute(request, env);
      if (lifecycle) return lifecycle;
    }

    const match = tenantWorkspace
      ? [tenantWorkspace[0], tenantWorkspace[2], tenantWorkspace[3], tenantWorkspace[1]]
      : url.pathname.match(/^\/v1\/workspaces\/([A-Za-z0-9._-]{1,128})\/(.+)$/);
    if (!match) return json({ error: "not_found" }, 404);

    // Cheap early reject so anonymous calls never wake a Durable Object. Tokens themselves
    // are checked in the workspace's Coordinator, which holds that workspace's token hashes.
    if (env.API_TOKEN && !request.headers.get("authorization")) {
      return json({ error: "unauthorized", message: "A bearer token is required." }, 401);
    }

    const [, workspace, operation, tenant = DEFAULT_TENANT] = match;
    const routed = await routeToWorkspace(env, tenant, workspace, request.headers.get("authorization"));
    if (!routed.ok) return routed.response;
    return forward(routed.routed, request, operation, new URL(request.url).search); // a ticket is gone from it by now
  },
  async scheduled(controller: ScheduledController, env: Env & LimitEnv & CanaryEnv, ctx: ExecutionContext): Promise<void> {
    if (controller.cron === RESYNC_CRON) {
      if (!isNotConfigured(env) && githubConfigured(env)) ctx.waitUntil(resyncAll(env, "cron"));
      return;
    }
    ctx.waitUntil(runScheduledCanary(env, (request) => worker.fetch(request, env)));
  },
} satisfies ExportedHandler<Env & LimitEnv & CanaryEnv>;

export default worker;
