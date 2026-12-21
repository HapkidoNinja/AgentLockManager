import { LIVE_PROTOCOL, offeredProtocols } from "./live";
import { renderDashboardPage } from "./page";

// Worker-side routing for the live dashboard (docs/issues/006).
//
//   GET /dashboard, /dashboard/<workspace>   the page: a static shell with no workspace data
//   GET /v1/workspaces/<workspace>/live      the WebSocket stream (upgrade required)
//
// The stream is an ordinary workspace operation, so it goes through the Worker's normal
// auth check like every other API call. This module does no auth of its own. A browser
// cannot set an Authorization header on a WebSocket, so the page sends its token as a
// subprotocol, "bearer.<base64url token>", and translateLiveCredentials turns that into
// the Authorization header the auth check already reads. The token subprotocol is
// stripped before the request goes on, so it never reaches the Durable Object.

const WORKSPACE = "[A-Za-z0-9._-]{1,128}";
const TENANT = "[a-z0-9-]{1,40}";
// /dashboard, /dashboard/<workspace> (the default tenant) and /dashboard/<tenant>/<workspace> (docs/issues/049).
const PAGE_PATH = new RegExp(`^/dashboard(?:/(?:${TENANT}/)?(${WORKSPACE}))?/?$`);
const LIVE_PATH = new RegExp(`^/v1/(?:workspaces|tenants/${TENANT}/workspaces)/${WORKSPACE}/live$`);
const BEARER_PREFIX = "bearer.";

/**
 * Returns a Response for the page, a rewritten Request for a live socket (to continue
 * through auth and routing), or undefined if the request is not the dashboard's.
 */
export function routeDashboard(request: Request): Response | Request | undefined {
  const url = new URL(request.url);
  const page = url.pathname.match(PAGE_PATH);
  if (page) {
    if (request.method !== "GET" && request.method !== "HEAD") {
      return new Response(JSON.stringify({ error: "not_found" }), { status: 404, headers: { "content-type": "application/json" } });
    }
    // The workspace in the path is read by the page's script. The served HTML is the same for every workspace.
    return renderDashboardPage();
  }
  if (LIVE_PATH.test(url.pathname)) return translateLiveCredentials(request);
  return undefined;
}

/** Moves a "bearer.<base64url>" subprotocol into the Authorization header, if none is set. */
export function translateLiveCredentials(request: Request): Request {
  const offered = offeredProtocols(request);
  const bearer = offered.find((p) => p.startsWith(BEARER_PREFIX));
  if (!bearer) return request;

  const headers = new Headers(request.headers);
  const rest = offered.filter((p) => !p.startsWith(BEARER_PREFIX));
  if (rest.length) headers.set("sec-websocket-protocol", rest.join(", "));
  else headers.delete("sec-websocket-protocol");

  if (!headers.has("authorization")) {
    const token = decodeBase64Url(bearer.slice(BEARER_PREFIX.length));
    // An undecodable or header-unsafe token is dropped; the auth check then rejects the request.
    if (token !== undefined) {
      try {
        headers.set("authorization", `Bearer ${token}`);
      } catch {
        /* invalid header characters */
      }
    }
  }
  return new Request(request, { headers });
}

function decodeBase64Url(value: string): string | undefined {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) return undefined;
  try {
    const b64 = value.replace(/-/g, "+").replace(/_/g, "/");
    const bytes = Uint8Array.from(atob(b64.padEnd(Math.ceil(b64.length / 4) * 4, "=")), (c) => c.charCodeAt(0));
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return undefined;
  }
}

export { LIVE_PROTOCOL };
