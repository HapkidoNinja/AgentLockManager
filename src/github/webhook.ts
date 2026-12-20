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
import { CHECK_NAME, pullFacts, workspaceFor, type PullRef } from "./mapping";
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

type Task = { kind: "track"; request: TrackRequest } | { kind: "forget"; workspace: string; repoId: number; number: number };

interface MinimalPull {
  number: number;
}

/** The pull requests a delivery asks about, as Coordinator tasks. Pure, for tests. */
export function tasksFor(event: string, payload: any, env: Pick<Env, "GITHUB_WORKSPACES">, origin: string): { tasks: Task[]; note?: string; error?: string } {
  const repo = payload?.repository as Repo | undefined;
  const installationId = payload?.installation?.id;
  if (!repo || typeof repo.id !== "number" || typeof repo.full_name !== "string" || typeof installationId !== "number") {
    return { tasks: [], note: "no repository or installation in payload" };
  }
  const mapped = workspaceFor(repo.full_name, env.GITHUB_WORKSPACES);
  if (!mapped.ok) return { tasks: [], error: mapped.error };
  if (!mapped.workspace) return { tasks: [], note: "repository not mapped to a workspace" };
  const workspace = mapped.workspace;
  const ref = (number: number): PullRef => ({ workspace, repoId: repo.id, repo: repo.full_name, number, installationId });
  // details_url must be a public https URL; a local http origin is left out.
  const detailsUrl = origin.startsWith("https://") ? `${origin}/dashboard/${workspace}` : undefined;
  const fetchFresh = (pulls: unknown): Task[] =>
    (Array.isArray(pulls) ? (pulls as MinimalPull[]) : [])
      .filter((p) => typeof p?.number === "number")
      .map((p) => ({ kind: "track", request: { ref: ref(p.number), detailsUrl } }));

  switch (event) {
    case "pull_request": {
      const pull = payload.pull_request as PullRequestData | undefined;
      if (!pull || typeof pull.number !== "number" || !pull.head?.sha) return { tasks: [], note: "no pull request in payload" };
      if (payload.action === "closed") return { tasks: [{ kind: "forget", workspace, repoId: repo.id, number: pull.number }] };
      if (!PULL_ACTIONS_TO_CHECK.has(payload.action)) return { tasks: [], note: `pull_request.${payload.action} needs no check` };
      return { tasks: [{ kind: "track", request: { ref: ref(pull.number), facts: pullFacts(pull), detailsUrl } }] };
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

  const { tasks, note, error } = tasksFor(event, payload, env, new URL(request.url).origin);
  if (error) {
    console.error(`github: ${error}`);
    return reply({ error: "bad_config", message: error }, 500);
  }
  for (const task of tasks) {
    const workspace = task.kind === "track" ? task.request.ref.workspace : task.workspace;
    const stub = env.COORDINATOR.get(env.COORDINATOR.idFromName(workspace));
    if (task.kind === "track") await stub.githubTrack(task.request);
    else await stub.githubForget(task.repoId, task.number);
  }
  return reply({ ok: true, event, action: payload?.action ?? null, tasks: tasks.length, ...(note ? { note } : {}) }, 202);
}
