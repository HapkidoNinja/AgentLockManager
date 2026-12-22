// `alm doctor`: finds a misconfiguration in one run (docs/issues/082, docs/client.md).
//
// Checks, in order: settings, URL, TLS, token kind and role, workspace, MCP endpoint, GitHub, then
// claims and releases a canary key. Each check ends ok, warn, fail or skip; each failure is one line
// that names the problem and the fix. Any failure makes the exit code 1.
//
// It only calls the service's public routes, with the agent's own token, and holds no rules: what
// the service answers is reported as it is. The token is never sent over plain http to a remote host.

import { WORKSPACE_NAME } from "../core/names.ts";

type FetchFn = (input: string, init?: RequestInit) => Promise<Response>;

export type CheckStatus = "ok" | "warn" | "fail" | "skip";

export interface DoctorCheck {
  /** url, tls, token, workspace, mcp, github, canary. */
  name: string;
  status: CheckStatus;
  /** What was found, one line. */
  detail: string;
  /** For a failure or warning: what to do, one line. */
  fix?: string;
}

export interface DoctorSettings {
  baseUrl?: string;
  workspace?: string;
  tenant?: string;
  token?: string;
}

export interface DoctorOptions {
  fetch?: FetchFn;
  /** Per request. Default 5000 ms. */
  timeoutMs?: number;
  /** Canary key suffix, replaceable in tests. Defaults to a random UUID. */
  newId?: () => string;
}

export const DOCTOR_CHECKS = ["url", "tls", "token", "workspace", "mcp", "github", "canary"] as const;

const TENANT = /^[a-z0-9-]{1,40}$/;
const TLS_CODES = /CERT|SSL|TLS|SELF_SIGNED|UNABLE_TO_VERIFY|UNABLE_TO_GET_ISSUER|HOSTNAME|ERR_TLS/i;

interface Reply {
  status: number;
  text: string;
  data: any;
}

/** Runs every check. Never throws: a check that cannot run says why. */
export async function runDoctor(settings: DoctorSettings, options: DoctorOptions = {}): Promise<DoctorCheck[]> {
  const checks: DoctorCheck[] = [];
  const add = (name: string, status: CheckStatus, detail: string, fix?: string) => checks.push({ name, status, detail, fix });
  const skipRest = (why: string) => {
    for (const name of DOCTOR_CHECKS) if (!checks.some((c) => c.name === name)) add(name, "skip", why);
    return checks;
  };
  const fetchFn = options.fetch ?? ((input: string, init?: RequestInit) => fetch(input, init));
  const timeoutMs = options.timeoutMs ?? 5000;
  const send = async (url: string, init: RequestInit = {}): Promise<Reply> => {
    const res = await fetchFn(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
    const text = await res.text();
    let data: any;
    try {
      data = text ? JSON.parse(text) : undefined;
    } catch {
      data = undefined;
    }
    return { status: res.status, text, data };
  };

  // ----- url -----
  if (!settings.baseUrl) {
    add("url", "fail", "ALM_URL is not set.", "export ALM_URL=https://<your-worker> (the service's origin, or pass --url).");
    return skipRest("needs ALM_URL");
  }
  let url: URL;
  try {
    url = new URL(settings.baseUrl);
  } catch {
    add("url", "fail", `ALM_URL is not a URL: ${settings.baseUrl}.`, "Set ALM_URL to the service's origin, such as https://alm.example.workers.dev.");
    return skipRest("needs a valid ALM_URL");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    add("url", "fail", `ALM_URL uses ${url.protocol}, not https.`, "Set ALM_URL to the service's https:// origin.");
    return skipRest("needs a valid ALM_URL");
  }
  if (url.pathname.replace(/\/+$/, "") !== "" || url.search || url.hash) {
    add("url", "fail", `ALM_URL has a path (${url.pathname}${url.search}); the client adds /v1/... and /mcp/... itself.`, `Set ALM_URL to the origin only: ${url.origin}.`);
    return skipRest("needs ALM_URL without a path");
  }
  const origin = url.origin;
  const loopback = isLoopback(url.hostname);

  let health: Reply;
  try {
    health = await send(`${origin}/health`, { headers: { accept: "application/json" } });
  } catch (error) {
    const code = errorCode(error);
    if (url.protocol === "https:" && TLS_CODES.test(code)) {
      add("url", "ok", `${origin} resolves and accepts connections.`);
      add("tls", "fail", `the TLS handshake with ${url.host} failed (${code}).`, "Use the service's own https URL (workers.dev certificates are valid), or fix the certificate of the proxy in front of it.");
      return skipRest("needs a working TLS connection");
    }
    add("url", "fail", `cannot reach ${origin} (${code}).`, "Check ALM_URL (scheme, host and port of the deployed Worker) and your network or proxy.");
    return skipRest("needs a reachable ALM_URL");
  }
  if (health.status !== 200 || health.data?.service !== "agent-lock-manager") {
    add("url", "fail", `${origin}/health answered HTTP ${health.status}, not as Agent Lock Manager.`, "Point ALM_URL at the Agent Lock Manager Worker's origin.");
    return skipRest("needs ALM_URL to be the service");
  }
  add("url", "ok", `${origin} answers as Agent Lock Manager ${String(health.data.version ?? "")}`.trim() + ".");

  // ----- tls -----
  if (url.protocol === "https:") add("tls", "ok", "https, certificate accepted.");
  else if (loopback) add("tls", "warn", `plain http to ${url.hostname}: fine for local development only.`, "Use the deployed https URL for real work.");
  else {
    add("tls", "fail", `ALM_URL uses plain http to ${url.hostname}, so the token would cross the network unencrypted.`, `Use https: ${origin.replace(/^http:/, "https:")}.`);
    return skipRest("not sending the token over plain http");
  }
  if (health.data.secured === false) {
    checks[checks.length - 1] = {
      name: "tls",
      status: loopback ? "warn" : "fail",
      detail: `${checks[checks.length - 1].detail} The deployment runs in open mode (no API_TOKEN): anyone can act as any agent.`,
      fix: "The operator sets API_TOKEN (wrangler secret put API_TOKEN) and removes ALLOW_OPEN_MODE.",
    };
  }

  // ----- settings that need no request -----
  const workspace = settings.workspace;
  const tenant = settings.tenant || undefined;
  if (!workspace || !WORKSPACE_NAME.test(workspace)) {
    add("workspace", "fail", workspace ? `ALM_WORKSPACE is not a workspace name: ${workspace}.` : "ALM_WORKSPACE is not set.", "export ALM_WORKSPACE=<workspace> (letters, digits, '.', '_' and '-'; up to 128; not '.' or '..').");
  }
  if (tenant && !TENANT.test(tenant)) {
    add("workspace", "fail", `ALM_TENANT is not a tenant id: ${tenant}.`, "Set ALM_TENANT to your tenant id (lowercase letters, digits and '-'), or unset it for a workspace without a tenant.");
  }
  const token = settings.token;
  if (!token) add("token", "fail", "ALM_TOKEN is not set.", "export ALM_TOKEN=<this agent's token> (an admin registers the agent with POST agents; the token is shown once).");
  else if (token.startsWith("almt_")) add("token", "fail", "ALM_TOKEN is a tenant administrator's credential, not an agent token.", "Register an agent in the workspace and use its token; keep the tenant credential out of agent sessions.");
  else if (!token.startsWith("alm_")) add("token", "fail", "ALM_TOKEN is not a workspace token (those start with alm_); it may be the operator secret.", "Use this agent's own token, issued when it was registered.");
  if (checks.some((c) => c.status === "fail")) return skipRest("needs ALM_WORKSPACE and an agent ALM_TOKEN");

  const where = tenant ? `workspace ${workspace} of tenant ${tenant}` : `workspace ${workspace}`;
  const rest = `${origin}${tenant ? `/v1/tenants/${encodeURIComponent(tenant)}/workspaces/${encodeURIComponent(workspace!)}` : `/v1/workspaces/${encodeURIComponent(workspace!)}`}`;
  const headers = { accept: "application/json", authorization: `Bearer ${token}`, "content-type": "application/json" };
  const api = (method: "GET" | "POST", path: string, body?: unknown) =>
    send(`${rest}/${path}`, { method, headers, body: method === "POST" ? JSON.stringify(body ?? {}) : undefined });

  // ----- workspace and token: GET settings works with any valid token of the workspace -----
  let wsSettings: any;
  try {
    const r = await api("GET", "settings");
    if (r.status === 404) {
      add("workspace", "fail", tenant ? `${origin} has no ${where} (HTTP 404).` : `${origin} does not serve workspaces outside a tenant (a hosted deployment; HTTP 404).`, tenant ? "Check ALM_TENANT and ALM_WORKSPACE." : "export ALM_TENANT=<your tenant id>.");
      return skipRest("needs a workspace the service serves");
    }
    if (r.status === 403 && r.data?.error === "tenant_suspended") {
      add("workspace", "fail", `tenant ${tenant} is suspended.`, "Contact the service operator.");
      return skipRest("needs an active tenant");
    }
    if (r.status === 401) {
      add("token", "fail", `the service refused ALM_TOKEN for ${where}: unknown, revoked or expired, or issued for another workspace or tenant.`, "Check that ALM_WORKSPACE and ALM_TENANT match the token; otherwise ask an admin for a new agent token.");
      return skipRest("needs a token the workspace accepts");
    }
    if (r.status !== 200) {
      add("workspace", "fail", `GET settings for ${where} answered HTTP ${r.status}${r.data?.error ? ` (${r.data.error})` : ""}.`, "Run again; if it persists, report it with this output.");
      return skipRest("needs the workspace to answer");
    }
    wsSettings = r.data ?? {};
    add("workspace", "ok", `${where}: pathCase ${wsSettings.pathCase ?? "?"}, mergeGate ${wsSettings.mergeGate ?? "?"}.`);
  } catch (error) {
    add("workspace", "fail", `GET settings for ${where} failed (${errorCode(error)}).`, "Run again; check the network if it persists.");
    return skipRest("needs the workspace to answer");
  }

  // ----- token role: heartbeat is the agent-only call that has no lasting effect beyond refreshing -----
  try {
    const r = await api("POST", "heartbeat");
    if (r.status === 200 && Array.isArray(r.data)) add("token", "ok", `agent token; it holds ${r.data.length} live lease(s).`);
    else if (r.status === 403) {
      add("token", "fail", "ALM_TOKEN is an admin token, not an agent token: it cannot claim or hold leases.", "Register an agent (POST agents) and use that agent's token; keep admin tokens out of agent sessions.");
    } else if (r.status === 400 || r.status === 401) {
      add("token", "fail", `the service did not accept ALM_TOKEN as an agent (HTTP ${r.status}${r.data?.error ? `, ${r.data.error}` : ""}).`, "Use this agent's own token, issued when it was registered.");
    } else add("token", "fail", `heartbeat answered HTTP ${r.status}.`, "Run again; if it persists, report it with this output.");
  } catch (error) {
    add("token", "fail", `heartbeat failed (${errorCode(error)}).`, "Run again; check the network if it persists.");
  }
  const agentOk = checks.find((c) => c.name === "token")?.status === "ok";

  // ----- mcp -----
  const mcpUrl = `${origin}/mcp/${tenant ? `${encodeURIComponent(tenant)}/` : ""}${encodeURIComponent(workspace!)}`;
  try {
    const r = await send(mcpUrl, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    if (r.status === 200 && /"name"\s*:\s*"claim"/.test(r.text)) add("mcp", "ok", `${mcpUrl} lists the coordination tools.`);
    else if (r.status === 401) add("mcp", "fail", `${mcpUrl} refused the token (HTTP 401).`, "Send the same agent token: Authorization: Bearer $ALM_TOKEN in the MCP client's settings (docs/mcp.md).");
    else if (r.status === 404) add("mcp", "fail", `no MCP endpoint at ${mcpUrl} (HTTP 404).`, tenant ? "Check ALM_TENANT and ALM_WORKSPACE." : "A hosted deployment needs the tenant in the path: set ALM_TENANT.");
    else add("mcp", "fail", `${mcpUrl} answered HTTP ${r.status} without the tool list.`, "Check the URL in the MCP client's settings (docs/mcp.md).");
  } catch (error) {
    add("mcp", "fail", `${mcpUrl} failed (${errorCode(error)}).`, "Check the network or proxy for /mcp paths.");
  }

  // ----- github: whether the deployment has the GitHub App (GET on its webhook: 405 when configured, 404 when not) -----
  const requiresGitHub = wsSettings.mergeGate === "required" || wsSettings.requireGithubBinding === true;
  try {
    const r = await send(`${origin}/github/webhook`);
    if (r.status === 405 && wsSettings.requireGithubBinding === true) {
      // Issue 077: with the setting on, an unbound agent's pull requests are treated as naming no agent.
      add(
        "github",
        "warn",
        `the GitHub App is configured and ${where} requires a GitHub binding (requireGithubBinding): this agent's pull requests count as its own only if its registration has meta.github set to the login that opens them. An agent token cannot read its own binding.`,
        "Ask an admin to confirm this agent was registered with meta.github (docs/github-app.md).",
      );
    } else if (r.status === 405) {
      add("github", "ok", "the GitHub App is configured on this deployment. The merge check recognises this agent only if its registration has meta.github set to the login that opens its pull requests (an agent token cannot read that).");
    } else if (r.status === 404) {
      add(
        "github",
        requiresGitHub ? "fail" : "warn",
        `the deployment has no GitHub App, so no merge check runs${requiresGitHub ? `, yet ${where} requires one (${wsSettings.mergeGate === "required" ? "mergeGate required" : "requireGithubBinding"})` : ""}.`,
        "The operator configures the GitHub App (docs/github-app.md); then register agents with meta.github.",
      );
    } else add("github", "warn", `GET /github/webhook answered HTTP ${r.status}; the GitHub App's state is unknown.`, "Check docs/github-app.md.");
  } catch (error) {
    add("github", "warn", `GET /github/webhook failed (${errorCode(error)}).`, "Check docs/github-app.md.");
  }

  // ----- canary: claim and release a key nobody else uses -----
  if (!agentOk) {
    add("canary", "skip", "needs an agent token");
    return checks;
  }
  // `~` sorts after letters and digits, so the canary sorts after most keys an agent might hold.
  const key = `path:~alm-doctor/${options.newId?.() ?? crypto.randomUUID()}`;
  try {
    const r = await api("POST", "claim", { key, mode: "exclusive", ttlMs: 60_000, purpose: "alm doctor canary", nonce: options.newId?.() ?? crypto.randomUUID() });
    const status = r.data?.status;
    if (r.status !== 200) add("canary", "fail", `claiming ${key} answered HTTP ${r.status}${r.data?.error ? ` (${r.data.error})` : ""}.`, "Run again; if it persists, report it with this output.");
    else if (status === "granted") {
      const lease = r.data.lease;
      const rel = await api("POST", "release", { leaseId: lease.id });
      if (rel.status === 200 && rel.data?.released === true) add("canary", "ok", `claimed and released ${key} (fencing token ${lease.fencingToken}, agent ${lease.agentId}).`);
      else add("canary", "fail", `claimed ${key} but could not release it (HTTP ${rel.status}).`, `It lapses in 60 s; release lease ${lease.id} with alm release if you need it gone sooner.`);
    } else if (status === "rank_violation") {
      add("canary", "warn", `not claimed: you hold ${r.data.highestHeld?.key}, which sorts after the canary (ranked rule).`, "Run alm doctor while this agent holds no leases.");
    } else if (status === "escalated") {
      add("canary", "warn", "not claimed: the workspace is escalated by another agent for a destructive operation.", "Run alm doctor after the escalation ends.");
    } else {
      add("canary", "fail", `claiming ${key} was refused: ${status ?? "no status"}.`, "Run again; if it persists, report it with this output.");
    }
  } catch (error) {
    add("canary", "fail", `claiming ${key} failed (${errorCode(error)}).`, "Run again; check the network if it persists.");
  }
  return checks;
}

/** The report as printed: one line per check, failures with their fix. */
export function formatDoctor(checks: DoctorCheck[]): string {
  const label: Record<CheckStatus, string> = { ok: "ok  ", warn: "warn", fail: "FAIL", skip: "skip" };
  const lines = checks.map((c) => `${label[c.status]}  ${c.name.padEnd(9)} ${c.detail}${c.fix && (c.status === "fail" || c.status === "warn") ? ` Fix: ${c.fix}` : ""}`);
  const failed = checks.filter((c) => c.status === "fail").length;
  lines.push(failed ? `alm doctor: ${failed} check(s) failed.` : "alm doctor: all checks passed.");
  return `${lines.join("\n")}\n`;
}

function isLoopback(host: string): boolean {
  return host === "localhost" || host === "[::1]" || host === "::1" || /^127\./.test(host);
}

/** The most specific code an error carries: Node puts the socket's code on `cause`. */
function errorCode(error: unknown): string {
  const e = error as { name?: string; message?: string; code?: string; cause?: { code?: string; message?: string; cause?: { code?: string } } };
  if (e?.name === "TimeoutError" || e?.name === "AbortError") return "timed out";
  return e?.cause?.code ?? e?.cause?.cause?.code ?? e?.code ?? e?.cause?.message ?? e?.message ?? String(error);
}
