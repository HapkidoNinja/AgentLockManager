import { DurableObject } from "cloudflare:workers";
import { CoordinationEngine } from "../core/engine";
import { SqlStore } from "./sql-store";

export interface Env {
  COORDINATOR: DurableObjectNamespace<Coordinator>;
  /** Shared bearer token for the prototype. Replaced by per-workspace tokens (docs/issues/004). */
  API_TOKEN?: string;
}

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
    try {
      if (request.method === "GET" && route === "state") return json(this.engine.state());
      if (request.method === "GET" && route === "ledger") {
        const since = Number(url.searchParams.get("since") ?? 0);
        return json(this.engine.ledger(since));
      }
      if (request.method !== "POST") return json({ error: "not_found" }, 404);

      const body = (await request.json()) as Record<string, any>;
      let result: unknown;
      switch (route) {
        case "resources":
          result = this.engine.defineResource(body as any);
          break;
        case "agents":
          result = this.engine.registerAgent(String(body.name ?? ""), body.meta);
          break;
        case "claim":
          requireFields(body, ["agentId", "key", "nonce"]);
          result = this.engine.claim(body as any);
          break;
        case "heartbeat":
          requireFields(body, ["agentId"]);
          result = this.engine.heartbeat(body.agentId, body.etaAt);
          break;
        case "release":
          requireFields(body, ["agentId", "leaseId"]);
          result = { released: this.engine.release(body.agentId, body.leaseId) };
          break;
        case "takeover":
          requireFields(body, ["agentId", "leaseId", "nonce"]);
          // probeConfirmedFree is client-asserted in the prototype. Server-side probes: docs/issues/016.
          result = this.engine.takeover({ ...(body as any), probeConfirmedFree: body.probeConfirmedFree === true });
          break;
        default:
          return json({ error: "not_found" }, 404);
      }
      await this.scheduleExpiry();
      return json(result);
    } catch (err) {
      return json({ error: "bad_request", message: (err as Error).message }, 400);
    }
  }

  /** Alarm: reclaim leases whose heartbeat outlived their TTL, then re-arm for the next one. */
  async alarm(): Promise<void> {
    await this.scheduleExpiry();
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
