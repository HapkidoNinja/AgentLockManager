import { DurableObject } from "cloudflare:workers";
import { AccessError, CoordinationEngine, hashToken, mintToken, readCredential, type Operation, type Principal } from "../core/engine";
import { InputError, RateLimiter, readBoundedText, type RateDecision } from "../core/limits";
import { quoteUntrusted, UNTRUSTED_FIELDS } from "../core/untrusted";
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
  /** Per-token and per-workspace request limits (docs/issues/011). In memory: a guard, not a safety property. */
  private limiter = new RateLimiter();
  private operatorHashCache?: { token: string; hash: string };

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
    // Agent text is marked in every reply's headers, and wrapped in the body on request (docs/issues/011).
    const wrap = url.searchParams.get("untrusted") === "wrap";
    const reply = (data: unknown) => json(wrap ? quoteUntrusted(data) : data, 200, UNTRUSTED_HEADER);

    try {
      // Every await happens first. From authenticate() to the end of the operation the
      // code is synchronous, so a revocation cannot land between the check and the change.
      const credential = await readCredential(request.headers.get("authorization"), this.env.API_TOKEN);
      const text = request.method === "POST" ? await readBoundedText(request) : "";
      const minted = key === "POST agents" || key === "POST tokens" ? await mintToken() : undefined;
      const operatorHash = await this.operatorHash();

      const principal = this.engine.authenticate(credential);
      // Only authenticated requests count, so callers without a valid token cannot use up a workspace's budget.
      const limited = this.limiter.take(rateKey(principal));
      if (!limited.ok) return rateLimited(limited);
      const body = parseBody(text);
      const { agentId } = this.engine.authorize(principal, op, body.agentId);

      let result: unknown;
      switch (key) {
        case "GET live":
          return acceptLiveSocket(this.ctx, request, this.engine, credential);
        case "GET state":
          return reply(this.engine.state());
        case "GET ledger":
          return reply(this.engine.ledger(Number(url.searchParams.get("since") ?? 0)));
        case "GET tokens":
          return reply(this.engine.listTokens());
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
          const { agent, token } = this.engine.enrollAgent(body.name, body.meta, minted!.hash, body.label);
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
      broadcastLedger(this.ctx, this.engine, operatorHash); // live dashboard: push what just committed
      return reply(result);
    } catch (err) {
      if (err instanceof AccessError) {
        return json({ error: err.code, message: err.message }, err.code === "unauthorized" ? 401 : 403);
      }
      if (err instanceof InputError) {
        return json({ error: err.code, field: err.field, message: err.message }, err.code === "payload_too_large" ? 413 : 400);
      }
      return json({ error: "bad_request", message: (err as Error).message }, 400);
    }
  }

  /**
   * Alarm (docs/issues/002): reclaim lapsed leases, re-arm, then tell the dashboard.
   * Safe to retry: expiry is one idempotent transaction, and each socket is only sent events
   * past its cursor. The alarm is re-armed even when expiry throws; then the error is logged
   * and rethrown so the platform retries, with the re-armed alarm as a backstop.
   */
  async alarm(info?: AlarmInvocationInfo): Promise<void> {
    let failure: unknown;
    try {
      this.engine.expireStale();
    } catch (err) {
      failure = err;
      console.error("alarm: expiry failed, will retry", { retryCount: info?.retryCount ?? 0, error: String(err) });
    }
    // Inside the handler the alarm that fired is cleared on success, so always write the plan.
    await this.armAlarm(undefined, failure !== undefined);
    // Sockets are re-checked against the operator secret as it is now (docs/issues/011).
    broadcastLedger(this.ctx, this.engine, await this.operatorHash());
    if (failure !== undefined) throw failure;
  }

  // Live dashboard sockets (WebSocket Hibernation API). Handling lives in src/dashboard/live.ts.
  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const operatorHash = await this.operatorHash();
    onLiveMessage(ws, message, this.engine, operatorHash, (p) => this.limiter.take(rateKey(p)).ok);
  }

  webSocketClose(ws: WebSocket, code: number, reason: string): void {
    onLiveClose(ws, code, reason);
  }

  /**
   * SHA-256 of the API_TOKEN this object sees now, or undefined in open mode. Live sockets are
   * re-checked against it, so rotating the secret closes sockets opened with the old one (1008).
   */
  private async operatorHash(): Promise<string | undefined> {
    const token = this.env.API_TOKEN;
    if (!token) return undefined;
    if (this.operatorHashCache?.token !== token) this.operatorHashCache = { token, hash: await hashToken(token) };
    return this.operatorHashCache.hash;
  }

  /**
   * After a request: sweep, then move the alarm only if the engine says so. The request's
   * own change has already committed, so a failure here is logged, not returned: a lapsed
   * lease blocks nobody, and the next request or alarm sweeps it.
   */
  private async scheduleExpiry(): Promise<void> {
    let failed = false;
    try {
      this.engine.expireStale();
    } catch (err) {
      failed = true;
      console.error("expiry after request failed", { error: String(err) });
    }
    try {
      await this.armAlarm(await this.ctx.storage.getAlarm(), failed);
    } catch (err) {
      console.error("re-arming the alarm after request failed", { error: String(err) });
    }
  }

  /** Applies the engine's alarm plan. The plan is computed after the last await, so it sees every commit so far. */
  private async armAlarm(current: number | null | undefined, afterFailure: boolean): Promise<void> {
    const plan = this.engine.planAlarm(current, { afterFailure });
    if (plan.action === "set") await this.ctx.storage.setAlarm(plan.at);
    else if (plan.action === "delete") await this.ctx.storage.deleteAlarm();
  }
}

/** The rate-limit bucket for a principal: one per workspace token, one for the operator, one for open mode. */
function rateKey(p: Principal): string {
  return p.role === "admin" || p.role === "agent" ? `token:${p.tokenId}` : p.role;
}

function rateLimited(d: Extract<RateDecision, { ok: false }>): Response {
  return json(
    { error: "rate_limited", scope: d.scope, retryAfterMs: d.retryAfterMs, message: `Too many requests for this ${d.scope}. Retry later.` },
    429,
    { "retry-after": String(Math.ceil(d.retryAfterMs / 1000)) },
  );
}

/** A JSON object body, or {} when there is none. */
function parseBody(text: string): Record<string, any> {
  if (!text) return {};
  const body = JSON.parse(text) as unknown;
  if (body === null || typeof body !== "object" || Array.isArray(body)) throw new InputError("body", "The body must be a JSON object.");
  return body as Record<string, any>;
}

/** Names the fields whose values agents wrote; add `?untrusted=wrap` to get them wrapped as `{ "untrusted_text": ... }`. */
const UNTRUSTED_HEADER = { "x-untrusted-fields": UNTRUSTED_FIELDS.join(", ") };

function requireFields(body: Record<string, unknown>, fields: string[]) {
  const missing = fields.filter((f) => body[f] === undefined || body[f] === "");
  if (missing.length) throw new Error(`Missing field(s): ${missing.join(", ")}`);
}

export function json(data: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", ...headers } });
}
