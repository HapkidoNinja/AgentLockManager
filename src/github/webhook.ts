// GitHub App webhook (docs/issues/007, docs/github-app.md): POST /github/webhook.
//
// The Worker verifies the delivery's signature before reading anything in it, works out
// which pull requests need a check, and hands each one to its workspace's Coordinator over
// RPC (reachable only from inside this deployment, so GitHub is authenticated by the
// signature alone). The Coordinator does the GitHub I/O from its alarm (watcher.ts), so a
// delivery is answered quickly and a GitHub outage is retried rather than lost.
//
// No Cloudflare runtime imports: unit tests run this in Node with a fake namespace.

import { InputError, LIMITS, readBoundedBytes } from "../core/limits";
import type { Env } from "../do/coordinator";
import type { PullRequestData } from "./api";
import { CHECK_NAME, derivedWorkspace, pullFacts, workspaceFor, type PullRef } from "./mapping";
import { DEFAULT_TENANT, doNameFor } from "../core/tenancy";
import { registry } from "../tenancy/gateway";
import { verifyWebhookSignature } from "./signature";
import type { TrackRequest } from "./watcher";

const PULL_ACTIONS_TO_CHECK: ReadonlySet<string> = new Set(["opened", "reopened", "synchronize", "edited", "ready_for_review"]);

function reply(data: unknown, status: number): Response {
  return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
}

/** True when the deployment has the secrets the GitHub App needs. Otherwise the route does not exist. */
export function githubConfigured(env: Env): boolean {
  return Boolean(env.GITHUB_WEBHOOK_SECRET && env.GITHUB_APP_ID && env.GITHUB_APP_PRIVATE_KEY);
}

interface Repo {
  id: number;
  full_name: string;
}

/** The tenant a delivery belongs to (docs/issues/049), and the workspace of that tenant its repository maps to. */
export interface TenantTarget {
  tenantId: string;
  /** Undefined: the tenant has no workspace for this repository. */
  workspace?: string;
}

type Task =
  | { kind: "track"; tenantId: string; request: TrackRequest }
  | { kind: "forget"; tenantId: string; workspace: string; repoId: number; number: number };

interface MinimalPull {
  number: number;
}

/** The pull requests a delivery asks about, as Coordinator tasks. Pure, for tests. */
export function tasksFor(
  event: string,
  payload: any,
  env: Pick<Env, "GITHUB_WORKSPACES">,
  origin: string,
  tenant?: TenantTarget,
): { tasks: Task[]; note?: string; error?: string } {
  const repo = payload?.repository as Repo | undefined;
  const installationId = payload?.installation?.id;
  if (!repo || typeof repo.id !== "number" || typeof repo.full_name !== "string" || typeof installationId !== "number") {
    return { tasks: [], note: "no repository or installation in payload" };
  }
  // An installation a tenant owns maps only to that tenant's own workspaces. GITHUB_WORKSPACES is the
  // operator's mapping for the default tenant and is not consulted for it (docs/issues/049).
  const tenantId = tenant?.tenantId ?? DEFAULT_TENANT;
  let workspace: string;
  if (tenant) {
    if (!tenant.workspace) return { tasks: [], note: "repository not mapped to a workspace of the tenant" };
    workspace = tenant.workspace;
  } else {
    const mapped = workspaceFor(repo.full_name, env.GITHUB_WORKSPACES);
    if (!mapped.ok) return { tasks: [], error: mapped.error };
    if (!mapped.workspace) return { tasks: [], note: "repository not mapped to a workspace" };
    workspace = mapped.workspace;
  }
  const ref = (number: number): PullRef => ({ workspace, repoId: repo.id, repo: repo.full_name, number, installationId });
  // details_url must be a public https URL; a local http origin is left out.
  const detailsUrl = origin.startsWith("https://") ? `${origin}/dashboard/${tenantId === DEFAULT_TENANT ? "" : `${tenantId}/`}${workspace}` : undefined;
  const fetchFresh = (pulls: unknown): Task[] =>
    (Array.isArray(pulls) ? (pulls as MinimalPull[]) : [])
      .filter((p) => typeof p?.number === "number")
      .map((p) => ({ kind: "track", tenantId, request: { ref: ref(p.number), detailsUrl } }));

  switch (event) {
    case "pull_request": {
      const pull = payload.pull_request as PullRequestData | undefined;
      if (!pull || typeof pull.number !== "number" || !pull.head?.sha) return { tasks: [], note: "no pull request in payload" };
      if (payload.action === "closed") return { tasks: [{ kind: "forget", tenantId, workspace, repoId: repo.id, number: pull.number }] };
      if (!PULL_ACTIONS_TO_CHECK.has(payload.action)) return { tasks: [], note: `pull_request.${payload.action} needs no check` };
      return { tasks: [{ kind: "track", tenantId, request: { ref: ref(pull.number), facts: pullFacts(pull), detailsUrl } }] };
    }
    case "check_suite":
      // "requested" also fires on every push; pull_request.synchronize already covers that.
      if (payload.action !== "rerequested") return { tasks: [], note: `check_suite.${payload.action} needs no check` };
      return { tasks: fetchFresh(payload.check_suite?.pull_requests) };
    case "check_run":
      if (payload.action !== "rerequested" || payload.check_run?.name !== CHECK_NAME) return { tasks: [], note: "not a re-run of this check" };
      return { tasks: fetchFresh(payload.check_run?.pull_requests) };
    default:
      return { tasks: [], note: `${event} events need no check` };
  }
}

export async function handleGitHubWebhook(request: Request, env: Env): Promise<Response> {
  if (!githubConfigured(env)) return reply({ error: "not_found" }, 404);
  if (request.method !== "POST") return reply({ error: "method_not_allowed" }, 405);

  // The shared bounded reader (docs/issues/011), with the webhook's own cap: Content-Length
  // first, then counted as it streams. The bytes are kept as sent, because the signature covers them.
  let body: Uint8Array;
  try {
    body = await readBoundedBytes(request, LIMITS.webhookBytes);
  } catch (err) {
    if (err instanceof InputError) return reply({ error: err.code, field: err.field, message: err.message }, 413);
    throw err;
  }
  // Surrounding whitespace is dropped: a secret piped into `wrangler secret put` can pick up a newline.
  if (!(await verifyWebhookSignature(env.GITHUB_WEBHOOK_SECRET!.trim(), body, request.headers.get("x-hub-signature-256")))) {
    return reply({ error: "unauthorized", message: "Bad or missing X-Hub-Signature-256." }, 401);
  }

  const event = request.headers.get("x-github-event") ?? "";
  let payload: any;
  try {
    payload = JSON.parse(new TextDecoder().decode(body));
  } catch {
    return reply({ error: "bad_request", message: "Body is not JSON." }, 400);
  }
  if (event === "ping") return reply({ ok: true, event }, 200);

  // Which tenant owns the installation that sent this (docs/issues/049). A signed delivery is genuine GitHub,
  // but anyone can install a public App, so the installation decides the tenant, never the repository's name.
  let tenant: TenantTarget | undefined;
  const installationId = payload?.installation?.id;
  const fullName = payload?.repository?.full_name;
  if (typeof installationId === "number" && typeof fullName === "string") {
    const derived = derivedWorkspace(fullName);
    const bound = await registry(env).githubTarget(installationId, derived ?? "");
    if (bound) {
      if (bound.status === "suspended") return reply({ ok: true, event, tasks: 0, note: "tenant suspended" }, 202);
      tenant = { tenantId: bound.tenantId, workspace: derived !== undefined && bound.workspace ? derived : undefined };
    } else if (env.GITHUB_REQUIRE_TENANT === "true" || env.GITHUB_REQUIRE_TENANT === "1") {
      return reply({ error: "unknown_installation", message: "No tenant owns this GitHub App installation." }, 403);
    }
  }

  const { tasks, note, error } = tasksFor(event, payload, env, new URL(request.url).origin, tenant);
  if (error) {
    console.error(`github: ${error}`);
    return reply({ error: "bad_config", message: error }, 500);
  }
  let refused = 0;
  for (const task of tasks) {
    const workspace = task.kind === "track" ? task.request.ref.workspace : task.workspace;
    // The Durable Object's name comes from the tenant and the workspace, and the Coordinator checks the tenant again.
    const stub = env.COORDINATOR.get(env.COORDINATOR.idFromName(doNameFor(task.tenantId, workspace)));
    const accepted = task.kind === "track" ? await stub.githubTrack(task.request, task.tenantId) : await stub.githubForget(task.repoId, task.number, task.tenantId);
    // A workspace that does not belong to the tenant refuses the call. That is a routing mistake: say so, never retry it elsewhere.
    if (accepted === false) {
      refused++;
      console.error("github: a workspace refused a delivery for a tenant it does not belong to", { tenant: task.tenantId });
    }
  }
  return reply({ ok: true, event, action: payload?.action ?? null, tasks: tasks.length - refused, ...(note ? { note } : refused ? { note: "workspace refused the tenant" } : {}) }, 202);
}
