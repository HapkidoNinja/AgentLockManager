import { Coordinator, json, type Env } from "./do/coordinator";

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
//   POST takeover   { leaseId, nonce, probeConfirmedFree }          agent
//   GET  state                                                      any
//   GET  ledger?since=<seq>                                         any
// Agent routes take the agent from the token; an agentId in the body must match it.
// The MCP interface for agents is tracked in docs/issues/003.
export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/" || url.pathname === "/health") {
      return json({ service: "agent-lock-manager", version: "0.1.0" });
    }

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
