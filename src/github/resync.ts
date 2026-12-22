// Resync with GitHub (docs/issues/076, docs/github-app.md "Lifecycle and resync").
//
// A webhook delivery can be lost: GitHub does not retry one that failed. A resync asks GitHub which
// pull requests are open and tells each workspace's Coordinator, which starts watching the ones it
// missed and re-checks the ones it has out of date (GitHubWatcher.resync). It runs hourly from the
// Worker's cron, and on request for one tenant (routes.ts).
//
// It only ever adds work. A list is a hint: nothing is forgotten, and no result is posted, because of
// one. The Coordinator fetches each pull request itself before it decides anything, so a stale,
// partial or failed list cannot make a check pass (issue 057).
//
// No Cloudflare runtime imports: unit tests can run this in Node with fake namespaces.

import { requiresTenant } from "../core/config";
import { DEFAULT_TENANT, doNameFor, type InstallationBinding, type ResyncPlan } from "../core/tenancy";
import type { Env } from "../do/coordinator";
import { errorFields, opsEvent } from "../ops/events";
import { registry } from "../tenancy/gateway";
import { GitHubClient } from "./api";
import { derivedWorkspace, pullFacts, workspaceFor, type PullFacts, type PullRef } from "./mapping";

/** The hourly cron (wrangler.jsonc). Off the hour, when GitHub's API is busiest. */
export const RESYNC_CRON = "7 * * * *";

/** What GitHub lists as open for one repository, for its workspace's Coordinator to compare with its watches. */
export interface ResyncRequest {
  repo: Omit<PullRef, "number">;
  pulls: PullFacts[];
  /** The list is the whole of it. Only then is a watched pull request that is not on it re-checked. */
  complete: boolean;
  /** Link from new check runs to the workspace's dashboard. Unknown to the cron, which has no request to take the origin from. */
  detailsUrl?: string;
}

export interface ResyncResult {
  /** Open pull requests that were not watched and now are. */
  tracked: number;
  /** Watched pull requests that no longer matched GitHub and are fetched again. */
  refreshed: number;
  /** Open pull requests left unwatched because the workspace watches as many as it may. Each gets a failing check that says so (docs/issues/116). */
  skipped: number;
}

export interface ResyncSummary extends ResyncResult {
  installations: number;
  repositories: number;
  openPulls: number;
  /** Installations or repositories that could not be resynced. The next run tries them again. */
  failures: number;
}

function emptySummary(): ResyncSummary {
  return { installations: 0, repositories: 0, openPulls: 0, tracked: 0, refreshed: 0, skipped: 0, failures: 0 };
}

function clientFor(env: Env): GitHubClient {
  return new GitHubClient({ appId: env.GITHUB_APP_ID!.trim(), privateKey: env.GITHUB_APP_PRIVATE_KEY!, apiUrl: env.GITHUB_API_URL });
}

/** `owned` is the tenant's workspaces. Without it, the installation is the default tenant's and GITHUB_WORKSPACES applies. */
function mapRepo(env: Env, fullName: string, owned: ReadonlySet<string> | undefined): string | undefined {
  if (owned) {
    const name = derivedWorkspace(fullName);
    return name !== undefined && owned.has(name) ? name : undefined;
  }
  const mapped = workspaceFor(fullName, env.GITHUB_WORKSPACES);
  if (!mapped.ok) throw new Error(mapped.error);
  return mapped.workspace;
}

/** Who an installation is resynced for: a tenant with its workspaces and watch limit (docs/issues/072), or the default tenant, which has neither. */
interface Owner {
  tenantId: string;
  workspaces?: ReadonlySet<string>;
  maxWatches?: number;
}

/** Resyncs one installation. Never throws: a failure is counted and logged, and the rest goes on. */
async function resyncInstallation(env: Env, client: GitHubClient, installationId: number, { tenantId, workspaces: owned, maxWatches }: Owner, origin: string | undefined, sum: ResyncSummary): Promise<void> {
  sum.installations++;
  let token: string;
  let repos;
  try {
    token = await client.installationReadToken(installationId);
    repos = await client.listInstallationRepos(token);
  } catch (err) {
    sum.failures++;
    console.error("github: resync of an installation failed", { installation: installationId, ...errorFields(err) });
    return;
  }
  for (const repo of repos) {
    try {
      const workspace = mapRepo(env, repo.full_name, owned);
      if (workspace === undefined) continue;
      const open = await client.listOpenPulls(token, repo.full_name);
      const stub = env.COORDINATOR.get(env.COORDINATOR.idFromName(doNameFor(tenantId, workspace)));
      const dashboard = `/dashboard/${tenantId === DEFAULT_TENANT ? "" : `${tenantId}/`}${workspace}`;
      const result = await stub.githubResync(
        {
          repo: { workspace, repoId: repo.id, repo: repo.full_name, installationId },
          pulls: open.items.map(pullFacts),
          complete: open.complete,
          ...(origin?.startsWith("https://") ? { detailsUrl: `${origin}${dashboard}` } : {}),
        },
        tenantId,
        maxWatches,
      );
      if (result === false) throw new Error("the workspace refused the tenant");
      sum.repositories++;
      sum.openPulls += open.items.length;
      sum.tracked += result.tracked;
      sum.refreshed += result.refreshed;
      sum.skipped += result.skipped;
    } catch (err) {
      sum.failures++;
      console.error("github: resync of a repository failed", { installation: installationId, repoId: repo.id, ...errorFields(err) });
    }
  }
}

function report(trigger: "cron" | "request", tenantId: string | undefined, sum: ResyncSummary): ResyncSummary {
  opsEvent("github_resync", { trigger, tenant: tenantId, ok: sum.failures === 0, ...sum });
  return sum;
}

/** Resyncs one tenant's installations, on its administrator's request. */
export async function resyncTenant(env: Env, plan: ResyncPlan, origin: string): Promise<ResyncSummary> {
  const sum = emptySummary();
  const client = clientFor(env);
  const owner: Owner = { tenantId: plan.tenantId, workspaces: new Set(plan.workspaces), maxWatches: plan.watchesPerWorkspace };
  for (const id of plan.installations) await resyncInstallation(env, client, id, owner, origin, sum);
  return report("request", plan.tenantId, sum);
}

/**
 * Resyncs every installation GitHub lists for the App: a tenant's into its own workspaces, and one no tenant
 * owns into the default tenant's, unless the deployment requires a tenant. An unowned installation is also
 * recorded as pending, in case its `installation.created` delivery was the one lost.
 *
 * `only: "default"` leaves the tenants' installations alone: the operator asking for the default tenant.
 */
export async function resyncAll(env: Env, trigger: "cron" | "request", opts: { only?: "default"; origin?: string } = {}): Promise<ResyncSummary> {
  const sum = emptySummary();
  const client = clientFor(env);
  try {
    const listed = await client.listInstallations();
    const owners = new Map<number, InstallationBinding>((await registry(env).githubBindings()).map((b) => [b.installationId, b]));
    for (const installation of listed) {
      const owner = owners.get(installation.id);
      if (!owner) await registry(env).githubInstallationCreated(installation.id, installation.account?.login);
      if (installation.suspended_at) continue; // GitHub gives no token for it
      if (owner) {
        if (opts.only === "default" || owner.status !== "active") continue;
        await resyncInstallation(env, client, installation.id, { tenantId: owner.tenantId, workspaces: new Set(owner.workspaces), maxWatches: owner.watchesPerWorkspace }, opts.origin, sum);
      } else if (!requiresTenant(env)) {
        await resyncInstallation(env, client, installation.id, { tenantId: DEFAULT_TENANT }, opts.origin, sum);
      }
    }
  } catch (err) {
    sum.failures++;
    console.error("github: resync failed", errorFields(err));
  }
  return report(trigger, opts.only, sum);
}
