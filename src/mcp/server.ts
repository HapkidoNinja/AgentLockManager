// Remote MCP endpoint (docs/issues/003): /mcp/<workspace>, Streamable HTTP. Routed from src/index.ts.
//
// Built on the Agents SDK's stateless createMcpHandler: every HTTP request gets a fresh
// McpServer whose tools forward to that workspace's Coordinator with the caller's own
// Authorization header. The Coordinator authenticates it and the engine applies every rule,
// exactly as for the HTTP API. Nothing about the caller is stored here, so no bearer token
// ever lands in Durable Object storage.

import { createMcpHandler } from "agents/mcp/server";
import { McpServer } from "@modelcontextprotocol/server";
import { DEFAULT_TENANT } from "../core/tenancy";
import type { Env } from "../do/coordinator";
import { routeToWorkspace, stampHeaders, type Routed } from "../tenancy/gateway";
import { InputError, LIMITS, readBoundedText } from "../core/limits";
import { SERVER_INSTRUCTIONS, TOOLS, toToolResult, type CoordinatorCall, type CoordinatorReply, type ToolDef } from "./tools";

const VERSION = "0.1.1";

/** Sends one Coordinator call and returns its reply. */
export type Send = (call: CoordinatorCall) => Promise<CoordinatorReply>;

/** An McpServer exposing the coordination tools, each translated into Coordinator calls through `send`. */
export function buildMcpServer(send: Send, newNonce: () => string = () => crypto.randomUUID()): McpServer {
  const server = new McpServer({ name: "agent-lock-manager", version: VERSION }, { instructions: SERVER_INSTRUCTIONS });
  for (const def of TOOLS as readonly ToolDef<any>[]) {
    server.registerTool(
      def.name,
      { title: def.title, description: def.description, inputSchema: def.inputSchema, annotations: def.annotations },
      async (args: unknown) => {
        let reply: CoordinatorReply;
        try {
          reply = await send(def.toCall(args, { newNonce }));
        } catch {
          reply = { status: 503, body: { error: "unavailable", message: "The coordinator could not be reached. Retry with the same nonce." } };
        }
        return toToolResult(def, args, reply);
      },
    );
  }
  return server;
}

/**
 * Forwards Coordinator calls for one workspace, carrying the caller's credential unchanged. The
 * workspace was routed once, through the same tenant check as the REST API (docs/issues/049), and
 * every call is stamped with the tenant it found.
 */
function coordinatorSender(routed: Routed): Send {
  const stub = routed.stub;
  return async ({ method, path, body }) => {
    const headers = stampHeaders(routed, body !== undefined ? { "content-type": "application/json" } : {});
    const res = await stub.fetch(`https://coordinator/${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    let parsed: unknown = null;
    try {
      parsed = await res.json();
    } catch {
      // Non-JSON reply: keep the status, drop the body.
    }
    return { status: res.status, body: parsed };
  };
}

function jsonError(status: number, error: string, message: string, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify({ error, message }), { status, headers: { "content-type": "application/json", ...headers } });
}

function tooManyRequests(body: unknown): Response {
  const ms = (body as { retryAfterMs?: unknown } | null)?.retryAfterMs;
  const seconds = typeof ms === "number" ? Math.max(1, Math.ceil(ms / 1000)) : 1;
  return jsonError(429, "rate_limited", "Too many requests. Retry later.", { "retry-after": String(seconds) });
}

function unauthorized(message: string): Response {
  return new Response(JSON.stringify({ error: "unauthorized", message }), {
    status: 401,
    headers: { "content-type": "application/json", "www-authenticate": 'Bearer realm="agent-lock-manager"' },
  });
}

/** The CORS preflight's answer. The handler replies before it builds a server, so nothing can be called through it. */
function preflight(request: Request): Promise<Response> {
  const nothing: Send = () => Promise.reject(new Error("A preflight calls nothing."));
  return createMcpHandler(() => buildMcpServer(nothing), { route: new URL(request.url).pathname }).fetch(request);
}

/** A report is not contact (docs/issues/130), and signing off again is not a return (docs/issues/148). */
const NOT_CONTACT: ReadonlySet<unknown> = new Set(["report_refused_write", "sign_off"]);

/** Whether a JSON-RPC body, one message or a batch, calls a tool whose token check must not be contact. Any other tool called with it is contact by itself. */
function checkIsNotContact(text: string | undefined): boolean {
  if (!text?.includes("tools/call")) return false;
  try {
    const parsed: unknown = JSON.parse(text);
    return (Array.isArray(parsed) ? parsed : [parsed]).some((m) => m?.method === "tools/call" && NOT_CONTACT.has(m.params?.name));
  } catch {
    return false; // not JSON: the MCP handler says so
  }
}

/**
 * Serves one MCP request for `workspace`. The bearer token is checked before the MCP exchange,
 * so a bad token gets HTTP 401 (what MCP clients expect) instead of a session whose every tool fails.
 */
export async function serveMcp(request: Request, env: Env, workspace: string, tenant: string = DEFAULT_TENANT): Promise<Response> {
  // A browser asks this before its first real request, and never sends the token with it. The answer is the MCP
  // handler's own and is the same for every path and caller: no tenant, workspace or token is looked up.
  if (request.method === "OPTIONS") return preflight(request);

  const authorization = request.headers.get("authorization");
  if (env.API_TOKEN && !authorization) return unauthorized("A bearer token is required.");

  // The tenant check comes before anything else touches the workspace (docs/issues/049).
  const route = await routeToWorkspace(env, tenant, workspace, authorization);
  // MCP clients expect the challenge header on a 401, which the REST routes do not send.
  if (!route.ok) return route.response.status === 401 ? unauthorized("Invalid or revoked token.") : route.response;
  const send = coordinatorSender(route.routed);

  // Bound the JSON-RPC body before the MCP handler reads it (docs/issues/011). One that is too large is answered after the token check.
  let text: string | undefined;
  let tooLarge: InputError | undefined;
  if (request.body && request.method === "POST") {
    try {
      text = await readBoundedText(request, LIMITS.bodyBytes);
    } catch (err) {
      if (!(err instanceof InputError)) throw err;
      tooLarge = err;
    }
  }

  if (authorization) {
    // Any valid principal may read the ledger. Reading past its end changes nothing and
    // returns nothing, so it checks the token in the Coordinator at the cost of one lookup.
    // That read is contact, which the check for a report of a refused write or a sign-off must not be. So their token is
    // checked by the report's route, with a body that is refused once the token has passed, and stores nothing.
    const probe = await send(
      checkIsNotContact(text) ? { method: "POST", path: "write-refused", body: {} } : { method: "GET", path: `ledger?since=${Number.MAX_SAFE_INTEGER}` },
    );
    if (probe.status === 401) return unauthorized("Invalid or revoked token.");
    // Rate limits (docs/issues/011) are the Coordinator's; an exhausted caller gets HTTP 429 here.
    if (probe.status === 429) return tooManyRequests(probe.body);
  }

  if (tooLarge) return jsonError(413, tooLarge.code, tooLarge.message);
  if (text !== undefined) request = new Request(request, { body: text });

  const handler = createMcpHandler(() => buildMcpServer(send), { route: new URL(request.url).pathname });
  return handler.fetch(request);
}
