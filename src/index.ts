import { Coordinator, json, type Env } from "./do/coordinator";

export { Coordinator };

// Routes /v1/workspaces/<workspace>/<operation> to that workspace's Coordinator.
//   POST resources  { key, rank, modes? }
//   POST agents     { name, meta? }
//   POST claim      { agentId, key, mode?, ttlMs?, etaAt?, purpose?, nonce }
//   POST heartbeat  { agentId, etaAt? }
//   POST release    { agentId, leaseId }
//   POST takeover   { agentId, leaseId, nonce, probeConfirmedFree }
//   GET  state
//   GET  ledger?since=<seq>
// The MCP interface for agents is tracked in docs/issues/003.
export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/" || url.pathname === "/health") {
      return json({ service: "agent-lock-manager", version: "0.1.0" });
    }

    const match = url.pathname.match(/^\/v1\/workspaces\/([A-Za-z0-9._-]{1,128})\/(.+)$/);
    if (!match) return json({ error: "not_found" }, 404);

    if (env.API_TOKEN && request.headers.get("authorization") !== `Bearer ${env.API_TOKEN}`) {
      return json({ error: "unauthorized" }, 401);
    }

    const [, workspace, operation] = match;
    const stub = env.COORDINATOR.get(env.COORDINATOR.idFromName(workspace));
    const forwarded = new URL(`https://coordinator/${operation}${url.search}`);
    return stub.fetch(new Request(forwarded, request));
  },
} satisfies ExportedHandler<Env>;
