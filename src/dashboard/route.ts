import { LIVE_PROTOCOL } from "./live";
import { renderDashboardPage } from "./page";
import { TICKET_PARAM, TICKET_PREFIX } from "./tickets";

// Worker-side routing for the live dashboard (docs/issues/006).
//
//   GET /dashboard, /dashboard/<workspace>   the page: a static shell with no workspace data
//   GET /v1/workspaces/<workspace>/live      the WebSocket stream (upgrade required)
//
// The stream is an ordinary workspace operation, so it goes through the Worker's normal
// auth check like every other API call. This module does no auth of its own. A browser
// cannot set an Authorization header on a WebSocket, so the page first exchanges its token
// for a single-use ticket (POST .../live/ticket, tickets.ts) and puts that in the socket's
// URL. translateLiveCredentials moves it into the Authorization header the auth check
// already reads. The token itself never travels where Cloudflare's logs would record it.

const WORKSPACE = "[A-Za-z0-9._-]{1,128}";
const TENANT = "[a-z0-9-]{1,40}";
// /dashboard, /dashboard/<workspace> (the default tenant) and /dashboard/<tenant>/<workspace> (docs/issues/049).
const PAGE_PATH = new RegExp(`^/dashboard(?:/(?:${TENANT}/)?(${WORKSPACE}))?/?$`);
const LIVE_PATH = new RegExp(`^/v1/(?:workspaces|tenants/${TENANT}/workspaces)/${WORKSPACE}/live$`);
const TICKET = new RegExp(`^${TICKET_PREFIX}[A-Za-z0-9_-]{1,100}$`);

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

/** Moves a ticket from the socket's URL into the Authorization header, so it goes no further in the URL. An Authorization header already set wins. */
export function translateLiveCredentials(request: Request): Request {
  const url = new URL(request.url);
  const ticket = url.searchParams.get(TICKET_PARAM);
  if (ticket === null) return request;
  url.searchParams.delete(TICKET_PARAM);
  const headers = new Headers(request.headers);
  // Anything else is dropped; the auth check then rejects the request.
  if (!headers.has("authorization") && TICKET.test(ticket)) headers.set("authorization", `Bearer ${ticket}`);
  return new Request(url, new Request(request, { headers }));
}

export { LIVE_PROTOCOL };
