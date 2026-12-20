import { DurableObject } from "cloudflare:workers";
import { AccessError, CoordinationEngine, mintToken, readCredential, type Operation } from "../core/engine";
import { acceptLiveSocket, broadcastLedger, onLiveClose, onLiveMessage } from "../dashboard/live";
import { SqlStore } from "./sql-store";

export interface Env {
  COORDINATOR: DurableObjectNamespace<Coordinator>;
  /**
   * Operator secret for the deployment. It manages every workspace and mints the first
   * workspace admin token. Unset means open local development: no token is required.
   */
  API_TOKEN?: string;
}

/** Route -> operation. Who may perform each operation is decided by the engine. */
const ROUTES: Record<string, Operation> = {
  "GET state": "read",
  "GET ledger": "read",
  "GET live": "read", // dashboard WebSocket (docs/issues/006): read-only
  "GET tokens": "manage_tokens",
  "POST tokens": "manage_tokens",
  "POST revoke": "manage_tokens",
  "POST resources": "define_resource",
  "POST agents": "register_agent",
  "POST claim": "claim",
  "POST heartbeat": "heartbeat",
  "POST release": "release",
  "POST takeover": "takeover",
};

/**
 * One Coordinator per workspace (a repository or a team). Every request for that
 * workspace is handled here, one at a time, from any machine. That single authority
 * is what a local, file-based lock directory cannot provide off-box.
 */
export class Coordinator extends DurableObject<Env> {
  private readonly engine: CoordinationEngine;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.engine = new CoordinationEngine(new SqlStore(ctx.storage));
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const route = url.pathname.replace(/^\/+/, "");
    const key = `${request.method} ${route}`;
    const op = ROUTES[key];
    if (!op) return json({ error: "not_found" }, 404);

    try {
      // Every await happens first. From authenticate() to the end of the operation the
      // code is synchronous, so a revocation cannot land between the check and the change.
      const credential = await readCredential(request.headers.get("authorization"), this.env.API_TOKEN);
      const text = request.method === "POST" ? await request.text() : "";
      const minted = key === "POST agents" || key === "POST tokens" ? await mintToken() : undefined;

      const principal = this.engine.authenticate(credential);
      const body = (text ? JSON.parse(text) : {}) as Record<string, any>;
      const { agentId } = this.engine.authorize(principal, op, body.agentId);

      let result: unknown;
      switch (key) {
        case "GET live":
          return acceptLiveSocket(this.ctx, request, this.engine, credential);
        case "GET state":
          return json(this.engine.state());
        case "GET ledger":
          return json(this.engine.ledger(Number(url.searchParams.get("since") ?? 0)));
        case "GET tokens":
          return json(this.engine.listTokens());
        case "POST tokens": {
          const info = this.engine.issueToken({ role: body.role, agentId: body.agentId, label: body.label, tokenHash: minted!.hash });
          result = { ...info, token: minted!.token };
          break;
        }
        case "POST revoke":
          if (body.tokenId) result = this.engine.revokeToken(String(body.tokenId));
          else if (body.agentId) result = this.engine.revokeAgent(String(body.agentId));
          else throw new Error("Give tokenId or agentId.");
          if (result === undefined) return json({ error: "not_found" }, 404);
          break;
        case "POST resources":
          result = this.engine.defineResource(body as any);
          break;
        case "POST agents": {
          const { agent, token } = this.engine.enrollAgent(String(body.name ?? ""), body.meta, minted!.hash, body.label);
          result = { ...agent, token: minted!.token, tokenId: token.id };
          break;
        }
        case "POST claim":
          requireFields({ ...body, agentId }, ["agentId", "key", "nonce"]);
          result = this.engine.claim({ ...(body as any), agentId });
          break;
        case "POST heartbeat":
          requireFields({ agentId }, ["agentId"]);
          result = this.engine.heartbeat(agentId!, body.etaAt);
          break;
        case "POST release":
          requireFields({ ...body, agentId }, ["agentId", "leaseId"]);
          result = { released: this.engine.release(agentId!, body.leaseId) };
          break;
        case "POST takeover":
          requireFields({ ...body, agentId }, ["agentId", "leaseId", "nonce"]);
          // probeConfirmedFree is client-asserted in the prototype. Server-side probes: docs/issues/016.
          result = this.engine.takeover({ ...(body as any), agentId, probeConfirmedFree: body.probeConfirmedFree === true });
          break;
      }
      await this.scheduleExpiry();
      broadcastLedger(this.ctx, this.engine); // live dashboard: push what just committed
      return json(result);
    } catch (err) {
      if (err instanceof AccessError) {
        return json({ error: err.code, message: err.message }, err.code === "unauthorized" ? 401 : 403);
      }
      return json({ error: "bad_request", message: (err as Error).message }, 400);
    }
  }

  /** Alarm: reclaim leases whose heartbeat outlived their TTL, then re-arm for the next one. */
  async alarm(): Promise<void> {
    await this.scheduleExpiry();
    broadcastLedger(this.ctx, this.engine);
  }

  // Live dashboard sockets (WebSocket Hibernation API). Handling lives in src/dashboard/live.ts.
  webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): void {
    onLiveMessage(ws, message, this.engine);
  }

  webSocketClose(ws: WebSocket, code: number, reason: string): void {
    onLiveClose(ws, code, reason);
  }

  private async scheduleExpiry(): Promise<void> {
    const { nextExpiryAt } = this.engine.expireStale();
    if (nextExpiryAt !== undefined) await this.ctx.storage.setAlarm(nextExpiryAt);
    else await this.ctx.storage.deleteAlarm();
  }
}

function requireFields(body: Record<string, unknown>, fields: string[]) {
  const missing = fields.filter((f) => body[f] === undefined || body[f] === "");
  if (missing.length) throw new Error(`Missing field(s): ${missing.join(", ")}`);
}

export function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
}
