import { Coordinator, json, type Env } from "./do/coordinator";
import { routeDashboard } from "./dashboard/route";
import { handleGitHubWebhook } from "./github/webhook";

export { Coordinator };

// Routes /v1/workspaces/<workspace>/<operation> to that workspace's Coordinator.
// Authentication and authorization happen in the Coordinator, through the engine
// (docs/design.md, "Identity and access"). Send `Authorization: Bearer <token>`.
//   POST tokens     { role: "admin" | "agent", agentId?, label? }   admin, operator
//   GET  tokens                                                    admin, operator
//   POST revoke     { tokenId } | { agentId }                      admin, operator
//   POST resources  { key, rank, modes? }                          admin, operator
//   POST agents     { name, meta?, label? }  -> agent + its token  admin, operator
//   POST claim      { key, mode?, ttlMs?, etaAt?, purpose?, nonce } agent
//   POST heartbeat  { etaAt? }                                      agent
//   POST release    { leaseId }                                     agent
//   POST takeover   { leaseId, nonce, probeConfirmedFree? }         agent (a configured probe decides; docs/design.md "Probes")
//   POST probes     { prefix, url, timeoutMs?, retries? }          admin, operator (first probe returns the probe secret once)
//   GET  probes                                                    admin, operator
//   POST probes/remove { prefix }                                  admin, operator
//   POST probes/secret  -> a new probe secret, once                 admin, operator
//   POST gates      { sha, status, detail? }  gate result (018)     agent
//   GET  settings                                                   any
//   POST settings   { pathCase } | { mergeGate }                    admin, operator
//   GET  state                                                      any
//   GET  ledger?since=<seq>                                         any
//   GET  holders?key=<key>   live leases overlapping a key          any
//   POST fence      { key, fencingToken }  may a write go ahead?    any
//   GET  live       WebSocket stream for the dashboard (read-only)  any
// Agent routes take the agent from the token; an agentId in the body must match it.
// The dashboard page is /dashboard/<workspace>. It sends its token as the WebSocket
// subprotocol bearer.<base64url>, which routeDashboard turns into the Authorization header.
// The MCP interface for agents is /mcp/<workspace> (docs/mcp.md).
// The GitHub App webhook is POST /github/webhook (docs/github-app.md). It exists only when
// the App's secrets are set, and is authenticated by GitHub's signature, not a bearer token.
export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    // Live dashboard (docs/issues/006): serves /dashboard. A /live socket continues below and is
    // authorized in the Coordinator like GET state; this only moves its token into the header.
    const dashboard = routeDashboard(request);
    if (dashboard instanceof Response) return dashboard;
    request = dashboard ?? request;
    const url = new URL(request.url);
    if (url.pathname === "/" || url.pathname === "/health") {
      return json({ service: "agent-lock-manager", version: "0.1.0" });
    }

    // Remote MCP server for agents: /mcp/<workspace>, Streamable HTTP, same bearer tokens
    // (docs/issues/003, docs/mcp.md). Its tools translate to the routes above.
    const mcp = url.pathname.match(/^\/mcp\/([A-Za-z0-9._-]{1,128})$/);
    if (mcp) return (await import("./mcp/server")).serveMcp(request, env, mcp[1]);

    // GitHub merge check (docs/issues/007): checks pull requests against path leases.
    if (url.pathname === "/github/webhook") return handleGitHubWebhook(request, env);

    const match = url.pathname.match(/^\/v1\/workspaces\/([A-Za-z0-9._-]{1,128})\/(.+)$/);
    if (!match) return json({ error: "not_found" }, 404);

    // Cheap early reject so anonymous calls never wake a Durable Object. Tokens themselves
    // are checked in the workspace's Coordinator, which holds that workspace's token hashes.
    if (env.API_TOKEN && !request.headers.get("authorization")) {
      return json({ error: "unauthorized", message: "A bearer token is required." }, 401);
    }

    const [, workspace, operation] = match;
    const stub = env.COORDINATOR.get(env.COORDINATOR.idFromName(workspace));
    const forwarded = new URL(`https://coordinator/${operation}${url.search}`);
    return stub.fetch(new Request(forwarded, request));
  },
} satisfies ExportedHandler<Env>;
