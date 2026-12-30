import { DurableObject } from "cloudflare:workers";
import { AccessError, CoordinationEngine, EXPIRY_RETRY_MS, hashToken, mintToken, readCredential, ResourceHeldError, type Credential, type Operation, type Principal } from "../core/engine";
import { signDecision } from "../core/grants";
import { InputError, RateLimiter, readBoundedText, visibleJson, type RateDecision } from "../core/limits";
import type { RefusedWrite } from "../core/types";
import { cleanUntrusted, quoteUntrusted, UNTRUSTED_FIELDS } from "../core/untrusted";
import { verifyStore } from "../core/invariants";
import { historyComplete, replayLedger } from "../core/token-history";
import { acceptLiveSocket, broadcastLedger, broadcastRefusal, onLiveClose, onLiveMessage } from "../dashboard/live";
import { LiveTickets, TICKET_PREFIX } from "../dashboard/tickets";
import type { ResyncRequest, ResyncResult } from "../github/resync";
import { GitHubWatcher, type TrackRequest } from "../github/watcher";
import { checkAgentQuota, DEFAULT_TENANT, limitsFor, TENANT_ADMIN_HEADER, TENANT_AGENT_LIMIT_HEADER, TENANT_HEADER, TenantError, tenantOfDoName } from "../core/tenancy";
import { RESOLVE_CACHE_MS } from "../tenancy/limits";
import { errorFields, opsEvent, securityEvent } from "../ops/events";
import { deliverNotices } from "./notices";
import { runProbes } from "./prober";
import type { TenantRegistry } from "./registry";
import { WorkspaceRestore, type PrepareReply } from "./restore";
import { SqlStore, WorkspaceFrozenError } from "./sql-store";

export interface Env {
  COORDINATOR: DurableObjectNamespace<Coordinator>;
  /** The tenant registry (docs/issues/049): one Durable Object, reached over RPC from the Worker only. */
  TENANTS: DurableObjectNamespace<TenantRegistry>;
  /**
   * Operator secret for the deployment. It creates, suspends and deletes tenants (never rotating their
   * credentials), and administers the default tenant's workspaces (those that existed before tenants), not a
   * tenant's. Unset: every route but the health check answers 503, unless ALLOW_OPEN_MODE is set (local only).
   */
  API_TOKEN?: string;
  // GitHub App merge check (docs/github-app.md). Secrets, set with `wrangler secret put`.
  // Without all three the webhook route does not exist.
  GITHUB_WEBHOOK_SECRET?: string;
  /** App ID (or Client ID). */
  GITHUB_APP_ID?: string;
  /** The App's private key, PEM (PKCS#1 as GitHub issues it, or PKCS#8). */
  GITHUB_APP_PRIVATE_KEY?: string;
  /** Optional JSON object {"owner/repo": "workspace"}, for the default tenant only. Unset: workspace "<owner>.<repo>". */
  GITHUB_WORKSPACES?: string;
  /**
   * "true" rejects a GitHub delivery from an installation that no tenant owns (docs/issues/049). Unset, such an
   * installation belongs to the default tenant, as before tenants, so an upgraded deployment keeps working.
   */
  GITHUB_REQUIRE_TENANT?: string;
  /** Optional API base URL, for GitHub Enterprise Server. Defaults to https://api.github.com. */
  GITHUB_API_URL?: string;
  /**
   * "true" also allows probe URLs on loopback hosts (http or https, any port), so a probe on the
   * same machine works with `npm run dev`. Local development only; never set it on a deployment.
   */
  ALLOW_LOCAL_PROBES?: string;
}

/** Route -> operation. Who may perform each operation is decided by the engine. */
export const ROUTES: Record<string, Operation> = {
  "GET state": "read",
  "GET ledger": "read",
  "GET metrics": "read_metrics", // pilot metrics (docs/issues/087): counts only, ?days= up to 90; admin or operator
  "GET live": "watch", // dashboard WebSocket (docs/issues/006): read-only, and not for a tenant administrator
  "POST live/ticket": "watch", // a single-use ticket that opens the dashboard socket (docs/issues/079)
  "GET holders": "read",
  "GET verify": "read", // invariant check (docs/issues/075): read-only
  "POST fence": "read", // validate a fencing token for a write (docs/issues/036): read-only
  "GET tokens": "manage_tokens",
  "POST tokens": "manage_tokens",
  "POST revoke": "manage_tokens",
  "GET settings": "read",
  "POST settings": "configure", // path case (docs/issues/037), merge gate (docs/issues/018), retention (docs/issues/020), reachability (docs/issues/019), waiting (docs/issues/143), wait queue (docs/issues/013): admin or operator
  "GET reachability": "read", // which agents have gone quiet or dark, or signed off (docs/issues/019, docs/issues/148): information only
  "POST resources": "define_resource",
  "POST agents": "register_agent",
  "POST claim": "claim",
  "POST claim/batch": "claim", // several keys, sorted by the service, granted all or none (docs/issues/096)
  "POST sort": "read", // keys in acquisition order (docs/issues/096): read-only
  "POST heartbeat": "heartbeat",
  "POST release": "release",
  "POST takeover": "takeover",
  "POST escalate": "escalate", // workspace escalation for a destructive operation (docs/issues/017): agent token
  "POST wait/withdraw": "withdraw_wait", // the agent no longer waits (docs/design.md "Waiting agents"): agent token
  "POST sign-off": "sign_off", // the agent is done for now (docs/issues/148): agent token
  // Where messages about waiting agents go (docs/issues/144): admin only. The URL is a secret, so no reply has it.
  "GET notice-address": "manage_notice_address",
  "POST notice-address": "manage_notice_address",
  "POST notice-address/remove": "manage_notice_address",
  // Server-side probes (docs/issues/016): admin only. A probe's secret is returned once, when issued.
  "GET probes": "manage_probes",
  "POST probes": "manage_probes",
  "POST probes/remove": "manage_probes",
  "POST probes/secret": "manage_probes",
  // Signed grants (docs/design.md "Signed grants"). A signing secret is returned once, when issued.
  "GET grant-targets": "manage_grant_targets",
  "POST grant-targets": "manage_grant_targets",
  "POST grant-targets/remove": "manage_grant_targets",
  "POST grant-targets/key": "manage_grant_targets",
  "POST grant-targets/key/activate": "manage_grant_targets",
  "POST grant": "grant", // agent token
  "POST gates": "record_gate", // a gate result for a commit (docs/issues/018): agent token
  // Refused writes (docs/issues/130): a resource reports one with its agent token. Reading them shows the current lease, so it is a read like GET state.
  "POST write-refused": "report_refusal",
  "GET write-refused": "read",
};

/**
 * One Coordinator per workspace (a repository or a team). Every request for that
 * workspace is handled here, one at a time, from any machine. That single authority
 * is what a local, file-based lock directory cannot provide off-box.
 */
export class Coordinator extends DurableObject<Env> {
  // Not readonly: a purge (docs/issues/071) replaces them with fresh ones over the emptied storage.
  private engine!: CoordinationEngine;
  private store!: SqlStore;
  /** Per-token and per-workspace request limits (docs/issues/011). In memory: a guard, not a safety property. */
  private limiter = new RateLimiter();
  /** Single-use tickets for the dashboard socket (docs/issues/079). In memory: a lost one is asked for again. */
  private liveTickets = new LiveTickets();
  private operatorHashCache?: { token: string; hash: string };
  /** GitHub merge check state (docs/issues/007): watched pull requests, posted from the alarm. */
  private github!: GitHubWatcher;
  /** The tenant that owns this workspace (docs/issues/049), kept in storage so it survives eviction. Unset until the first request or bindTenant. */
  private tenant?: TenantBinding;
  /** Set by a purge, in memory only: the Worker may still route to the deleted workspace for a few seconds (docs/issues/072). */
  private purged?: { tenantId: string; until: number };
  /** Point-in-time restore (docs/issues/078): says when this workspace is stopped for one. */
  private readonly restore: WorkspaceRestore;
  /** When the alarm may next try to complete the token history, if it still is not. In memory: opening the object tries too. */
  private historyRetryAt = 0;
  /** After a fault in deleting old reports of refused writes: not again before this. In memory, so that it cannot spin the alarm. */
  private refusalRetryAt = 0;
  /** The run that is sending messages about waiting agents, if one is (docs/issues/144). In memory: after a restart the alarm starts another. */
  private noticeRun?: object;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.open();
    this.restore = new WorkspaceRestore(ctx, env, {
      store: () => this.store,
      engine: () => this.engine,
      github: () => this.github,
      tenantId: () => this.tenant?.tenantId,
      bind: (tenantId, suspended) => this.setBinding({ tenantId, suspended }),
    });
    // Nothing is answered, and no alarm runs, before the registry has said whether a restore is unfinished (docs/issues/078).
    void ctx.blockConcurrencyWhile(async () => {
      await this.restore.start();
      await this.planHistoryRetry();
    });
  }

  /** Builds the in-memory state from storage: at start, and again after a purge has emptied it. */
  private open(): void {
    this.store = new SqlStore(this.ctx.storage);
    this.engine = new CoordinationEngine(this.store, Date.now, undefined, { allowLocalProbes: allowLocalProbes(this.env), onWaitFault: (err) => this.noteWaitFault(err) });
    this.tenant = this.ctx.storage.kv.get<TenantBinding>(TENANT_KEY);
    if (this.tenant) this.engine.bindTenant(this.tenant.tenantId);
    this.github = new GitHubWatcher(this.ctx.storage, this.engine, this.env, {}, this.ctx.id.name);
    this.buildTokenHistory();
    this.limiter = new RateLimiter();
    this.liveTickets = new LiveTickets();
    this.noticeRun = undefined; // a run over the storage that was emptied stops
  }

  /**
   * A workspace from before docs/issues/129 gets its token history from its ledger, once, and its merge checks run again
   * with it. All or nothing, so an interrupted run starts from the beginning. After a fault the workspace works without
   * it: leases are not affected, and the merge check fails every change of a recognised agent. The alarm tries again
   * every HISTORY_RETRY_MS until it succeeds, and so does the next open. The first failure in a row makes every merge
   * check run again too, so that no pass posted before it stays up.
   */
  private buildTokenHistory(): void {
    this.historyRetryAt = Date.now() + HISTORY_RETRY_MS;
    try {
      this.ctx.storage.transactionSync(() => {
        if (replayLedger(this.store)) this.github.recheckAll();
        if (this.store.getMeta(BUILD_FAILED)) this.store.putMeta(BUILD_FAILED, 0);
      });
    } catch (err) {
      console.error("lease history: building it from the ledger failed, will retry", errorFields(err));
      this.recheckAfterFailedBuild();
    }
  }

  /**
   * Once for each run of failures. The marker is stored, because an idle object is reopened for every attempt, and in one
   * transaction with the recheck, so one that fails is made up for at the next failed attempt. Never throws: the object
   * must open, and the alarm must be armed.
   */
  private recheckAfterFailedBuild(): void {
    try {
      this.ctx.storage.transactionSync(() => {
        if (this.store.getMeta(BUILD_FAILED)) return;
        this.github.recheckAll();
        this.store.putMeta(BUILD_FAILED, 1);
      });
    } catch (err) {
      console.error("lease history: checking pull requests again after the failed build failed", errorFields(err));
    }
  }

  /** The waiting code failed (docs/design.md "Waiting agents"). The engine has undone it and carried on, so this is only for the log. */
  private noteWaitFault(err: unknown): void {
    console.error("waiting agents: a fault was undone; no lease is affected", errorFields(err));
  }

  /** When the alarm is next to try again, or undefined once the history is complete. A fault here must not stop the alarm from being armed. */
  private nextHistoryRetryAt(): number | undefined {
    try {
      return historyComplete(this.store) ? undefined : this.historyRetryAt;
    } catch (err) {
      console.error("planning the lease history build failed", errorFields(err));
      return undefined;
    }
  }

  /** After an open whose build failed: nothing else may happen in the workspace to arm the alarm. Never throws: the object must start. */
  private async planHistoryRetry(): Promise<void> {
    if (this.nextHistoryRetryAt() === undefined) return;
    try {
      await this.armAlarm(await this.ctx.storage.getAlarm(), false);
    } catch (err) {
      console.error("arming the alarm for the lease history failed", errorFields(err));
    }
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const route = url.pathname.replace(/^\/+/, "");
    const key = `${request.method} ${route}`;
    const op = ROUTES[key];
    if (!op) return json({ error: "not_found" }, 404);
    if (await this.restore.stopped()) return restoring();
    // Tenant isolation, second layer (docs/issues/049): this workspace belongs to one tenant, and a request
    // stamped with another is refused before anything is read. The Worker stamps it; a client cannot (it is stripped).
    const refusal = this.checkTenant(request.headers.get(TENANT_HEADER), "http");
    if (refusal) return refusal;
    // Agent text is marked in every reply's headers, cleaned, and wrapped in the body on request (docs/issues/011, issue 156).
    const wrap = url.searchParams.get("untrusted") === "wrap";
    const reply = (data: unknown) => json(wrap ? quoteUntrusted(data) : cleanUntrusted(data), 200, UNTRUSTED_HEADER);
    /** Set when this request's contact made an unseen, dark or signed-off agent reachable: the alarm must be re-planned. */
    let replan = false;

    try {
      // Every await happens first. From authenticate() to the end of the operation the
      // code is synchronous, so a revocation cannot land between the check and the change.
      // The one exception, a takeover that calls probes, authenticates again after them.
      // The Worker verified a tenant administrator against the registry and removed its credential from the request.
      const adminOf = request.headers.get(TENANT_ADMIN_HEADER);
      let credential: Credential =
        adminOf !== null ? { kind: "tenant_admin", tenantId: adminOf } : await readCredential(request.headers.get("authorization"), this.env.API_TOKEN);
      const text = request.method === "POST" ? await readBoundedText(request) : "";
      const minted = key === "POST agents" || key === "POST tokens" ? await mintToken() : key === "POST live/ticket" ? await mintToken(TICKET_PREFIX) : undefined;
      const operatorHash = await this.operatorHash();
      if (this.store.frozen) return restoring(); // stopped for a restore while the request was being read
      // A dashboard ticket stands for the credential that asked for it, which is authenticated as it is now.
      if (key === "GET live" && credential.kind === "token") credential = this.liveTickets.redeem(credential.hash, Date.now()) ?? credential;

      const principal = this.engine.authenticate(credential);
      // Only authenticated requests count, so callers without a valid token cannot use up a workspace's budget.
      const limited = this.limiter.take(rateKey(principal));
      if (!limited.ok) return rateLimited(limited);
      // Any authenticated request from an agent is contact (reachability, docs/issues/019).
      if (principal.role === "agent") replan = this.noteContact(principal.agentId, op);
      const body = parseBody(text);
      const { agentId } = this.engine.authorize(principal, op, body.agentId);
      if (principal.role === "open" && agentId) replan = this.noteContact(agentId, op); // open mode: the body names the agent
      // A read normally writes nothing. When contact makes an unseen, dark or signed-off agent reachable (rare),
      // the alarm is re-planned and the dashboard told, as after any commit.
      const read = async (data: unknown) => {
        if (replan) await this.afterCommit(operatorHash);
        return reply(data);
      };

      let result: unknown;
      switch (key) {
        case "GET live":
          if (replan) await this.afterCommit(operatorHash);
          if (this.store.frozen) return restoring(); // the restore has closed the sockets already
          return acceptLiveSocket(this.ctx, request, this.engine, credential);
        case "POST live/ticket":
          return read({ ticket: minted!.token, ...this.liveTickets.issue(minted!.hash, credential, Date.now()) });
        case "GET state":
          return read(this.engine.state());
        case "GET ledger":
          return read(this.engine.ledger(Number(url.searchParams.get("since") ?? 0)));
        case "GET metrics":
          return read(this.engine.metrics(url.searchParams.get("days") ?? undefined));
        case "GET holders":
          return read(this.engine.holders(url.searchParams.get("key") ?? ""));
        case "GET verify": {
          // Read-only second opinion on the rules (docs/issues/075). A violation is also an ops_event, for log alerts.
          const report = verifyStore(this.store, Date.now());
          if (!report.ok) opsEvent("verify_result", { ok: false, violations: report.violationCount, invariants: [...new Set(report.violations.map((v) => v.invariant))].join(",") });
          return read(report);
        }
        case "POST fence":
          return read(this.engine.fence(body.key, body.fencingToken));
        case "GET settings":
          return read(this.engine.settings());
        case "GET reachability":
          return read(this.engine.reachability(url.searchParams.get("agentId") ?? undefined));
        case "POST settings":
          result = this.engine.updateSettings(
            { pathCase: body.pathCase, mergeGate: body.mergeGate, retention: body.retention, reachability: body.reachability, requireGithubBinding: body.requireGithubBinding, waiting: body.waiting, waitQueue: body.waitQueue },
            principal,
          );
          break;
        case "GET tokens":
          return read(this.engine.listTokens());
        case "POST tokens": {
          const info = this.engine.issueToken({ role: body.role, agentId: body.agentId, label: body.label, tokenHash: minted!.hash, expiresInSeconds: body.expiresInSeconds }, principal);
          result = { ...info, token: minted!.token };
          break;
        }
        case "POST revoke":
          if (body.tokenId) result = this.engine.revokeToken(String(body.tokenId), principal);
          else if (body.agentId) result = this.engine.revokeAgent(String(body.agentId), principal);
          else throw new Error("Give tokenId or agentId.");
          if (result === undefined) return json({ error: "not_found" }, 404);
          break;
        case "POST resources":
          result = this.engine.defineResource(body as any, principal);
          break;
        case "POST agents": {
          // The tenant's limit (docs/issues/072), stamped by the Worker. Still synchronous, so the count cannot go stale.
          if (this.tenant && this.tenant.tenantId !== DEFAULT_TENANT) {
            const limit = Number(request.headers.get(TENANT_AGENT_LIMIT_HEADER) ?? limitsFor().agentsPerWorkspace);
            checkAgentQuota(this.store.listAgents().filter((a) => a.revokedAt === undefined).length, limit);
          }
          const { agent, token } = this.engine.enrollAgent(body.name, body.meta, minted!.hash, body.label, principal, body.expiresInSeconds);
          result = { ...agent, token: minted!.token, tokenId: token.id, expiresAt: token.expiresAt };
          break;
        }
        case "POST claim":
          requireFields({ ...body, agentId }, ["agentId", "key", "nonce"]);
          result = this.engine.claim({ ...(body as any), agentId });
          break;
        case "POST claim/batch":
          requireFields({ ...body, agentId }, ["agentId", "keys", "nonce"]);
          result = this.engine.claimBatch({ agentId: agentId!, keys: body.keys, mode: body.mode, ttlMs: body.ttlMs, etaMs: body.etaMs, etaAt: body.etaAt, purpose: body.purpose, nonce: body.nonce, wait: body.wait });
          break;
        case "POST sort":
          return read(this.engine.sortKeys(body.keys));
        case "POST heartbeat":
          requireFields({ agentId }, ["agentId"]);
          result = this.engine.heartbeat(agentId!, { etaMs: body.etaMs, etaAt: body.etaAt });
          break;
        case "POST release":
          requireFields({ ...body, agentId }, ["agentId", "leaseId"]);
          result = { released: this.engine.release(agentId!, body.leaseId) };
          break;
        case "POST takeover": {
          requireFields({ ...body, agentId }, ["agentId", "leaseId", "nonce"]);
          const req = { agentId: agentId!, leaseId: body.leaseId, nonce: body.nonce, probeConfirmedFree: body.probeConfirmedFree === true };
          // Where a probe covers the key, the service asks it (docs/issues/016). The engine says which
          // probes; the outcomes come only from calling them, never from the request body.
          const plan = this.engine.planTakeover(req);
          let outcomes;
          if (plan) {
            outcomes = await runProbes(plan.probes, plan.secret, { lease: plan.lease, taker: req.agentId }, { allowLocal: allowLocalProbes(this.env) });
            // Requests ran while the probes were awaited, so check the credential again: a revocation
            // that landed meanwhile must still stop this takeover. From here on it is synchronous again.
            this.engine.authorize(this.engine.authenticate(credential), op, body.agentId);
          }
          result = this.engine.takeover(req, outcomes);
          break;
        }
        case "POST escalate":
          requireFields({ ...body, agentId }, ["agentId", "reason", "nonce"]);
          result = this.engine.escalate({ agentId: agentId!, reason: body.reason, ttlMs: body.ttlMs, etaMs: body.etaMs, etaAt: body.etaAt, nonce: body.nonce });
          break;
        case "POST wait/withdraw":
          requireFields({ ...body, agentId }, ["agentId", "waitId"]);
          result = this.engine.withdrawWait(agentId!, body.waitId);
          break;
        case "POST sign-off":
          requireFields({ agentId }, ["agentId"]);
          result = this.engine.signOff(agentId!, body.releaseLeaseIds);
          break;
        case "GET notice-address":
          return read({ address: this.engine.noticeAddress() ?? null });
        case "POST notice-address":
          result = { address: this.engine.setNoticeAddress(body, principal) };
          break;
        case "POST notice-address/remove":
          result = { removed: this.engine.removeNoticeAddress(principal) };
          break;
        case "GET probes":
          return read(this.engine.listProbes());
        case "POST probes":
          result = this.engine.defineProbe(body, principal);
          break;
        case "POST probes/remove":
          result = { removed: this.engine.removeProbe(body.prefix, principal) };
          break;
        case "POST probes/secret":
          result = this.engine.rotateProbeSecret(principal);
          break;
        case "GET grant-targets":
          return read(this.engine.listGrantTargets());
        case "POST grant-targets": {
          const workspace = this.ctx.id.name;
          if (workspace === undefined) throw new Error("This runtime does not say which workspace this is.");
          result = this.engine.defineGrantTarget(body, workspace, principal);
          break;
        }
        case "POST grant-targets/remove":
          result = { removed: this.engine.removeGrantTarget(body.resource, principal) };
          break;
        case "POST grant-targets/key":
          result = this.engine.issueGrantKey(body.resource, principal);
          break;
        case "POST grant-targets/key/activate":
          result = this.engine.activateGrantKey(body.resource, body.kid, principal);
          break;
        case "POST grant":
          // Decided, and in the ledger, before anything is awaited. Only the signature comes after.
          result = await signDecision(this.engine.decideGrant({ agentId, leaseId: body.leaseId, resource: body.resource, epoch: body.epoch }));
          break;
        case "POST gates":
          requireFields({ ...body, agentId }, ["agentId", "sha", "status"]);
          result = this.engine.recordGate(agentId!, body, principal);
          break;
        case "POST write-refused": {
          requireFields({ agentId }, ["agentId"]);
          // No lease changed, so nothing is swept or re-planned as after a commit: the ledger stays as it is.
          const { receipt, report } = this.engine.reportRefusedWrite(agentId!, body);
          if (report) await this.afterReport(report, operatorHash);
          return reply(receipt);
        }
        case "GET write-refused":
          return read(this.engine.refusedWrites({ before: url.searchParams.get("before"), limit: url.searchParams.get("limit") }));
      }
      await this.afterCommit(operatorHash);
      return reply(result);
    } catch (err) {
      if (replan) await this.afterCommit(await this.operatorHash()); // the contact committed even though the request failed
      if (err instanceof AccessError) {
        return json({ error: err.code, message: err.message }, err.code === "unauthorized" ? 401 : 403);
      }
      if (err instanceof TenantError && err.code === "tenant_limit") {
        return json({ error: err.code, limit: err.limit, message: err.message }, 429);
      }
      if (err instanceof InputError) {
        return json({ error: err.code, field: err.field, message: err.message }, err.code === "payload_too_large" ? 413 : 400);
      }
      if (err instanceof ResourceHeldError) {
        return json({ error: err.code, message: err.message, key: err.key, rank: err.rank, requestedRank: err.requestedRank, holders: err.holders }, 409);
      }
      if (err instanceof WorkspaceFrozenError) return restoring(); // stopped while the request was being read
      return json({ error: "bad_request", message: (err as Error).message }, 400);
    }
  }

  /**
   * Alarm (docs/issues/002): reclaim lapsed leases, re-arm, then tell the dashboard.
   * Safe to retry: expiry is one idempotent transaction, and each socket is only sent events
   * past its cursor. The alarm is re-armed even when expiry throws; then the error is logged
   * and rethrown so the platform retries, with the re-armed alarm as a backstop.
   * The sweep also lapses the waits of agents that stopped asking (docs/issues/143). Messages about waiting agents
   * that are due begin to be sent, and nothing here waits for them (docs/issues/144).
   * It also records agents that have gone dark (docs/issues/019), which never touches a lease,
   * tries again to complete the token history if it is not (docs/issues/129), and posts the merge
   * checks that are due (docs/issues/007). Posting never throws: GitHub failures are kept and
   * retried with their own backoff.
   */
  async alarm(info?: AlarmInvocationInfo): Promise<void> {
    if (await this.restore.stopped()) {
      await this.ctx.storage.setAlarm(Date.now() + EXPIRY_RETRY_MS);
      return;
    }
    let failure: unknown;
    try {
      this.engine.expireStale();
    } catch (err) {
      failure = err;
      console.error("alarm: expiry failed, will retry", { retryCount: info?.retryCount ?? 0, ...errorFields(err) });
    }
    try {
      this.engine.markDarkAgents();
    } catch (err) {
      failure ??= err; // the backstop alarm then holds the retry off, so a persistent fault cannot spin
      console.error("alarm: recording dark agents failed, will retry", { retryCount: info?.retryCount ?? 0, ...errorFields(err) });
    }
    const retryAt = this.nextHistoryRetryAt();
    if (retryAt !== undefined && retryAt <= Date.now()) this.buildTokenHistory(); // before pruning, which deletes rows it reads
    this.noteLeaseChanges(); // an expiry can unblock a pull request
    this.pruneRetention(); // after the cursor is current, so unread rows stay
    this.pruneRefusedWrites();
    // Inside the handler the alarm that fired is cleared on success, so always write the plan.
    await this.armAlarm(undefined, failure !== undefined);
    // Sockets are re-checked against the operator secret as it is now (docs/issues/011).
    broadcastLedger(this.ctx, this.engine, await this.operatorHash());
    this.sendNotices();
    if (this.github.nextDueAt() !== undefined) {
      let postFailed = false;
      try {
        await this.github.flush();
      } catch (err) {
        postFailed = true; // flush handles GitHub errors itself; this is a storage or code fault
        console.error("alarm: posting merge checks failed", errorFields(err));
      }
      this.noteLeaseChanges(); // leases may have changed while posting
      // Still inside the handler, so write the plan again, from the state as it is now. After a
      // failed post the due checks wait EXPIRY_RETRY_MS, so a persistent fault cannot spin the alarm.
      await this.armAlarm(undefined, failure !== undefined, postFailed ? Date.now() + EXPIRY_RETRY_MS : undefined);
    }
    // Not `failure` itself: the platform logs an uncaught error's message, which can quote stored text (docs/issues/079).
    if (failure !== undefined) throw new Error("The alarm failed and will be retried; the cause is logged above.");
  }

  /**
   * Starts sending the messages about waiting agents that are due (docs/issues/144), unless a run is under way: that one
   * takes them. From the alarm only, never a request. Not awaited: a second alarm cannot run before the first has
   * returned, so an address that hangs would hold up the next expiry and merge check. The object stays in memory while a
   * request is open, and if it restarts all the same, the alarm already set starts another run.
   */
  private sendNotices(): void {
    if (this.noticeRun) return;
    const run = (this.noticeRun = {});
    const name = this.ctx.id.name;
    const done = deliverNotices(this.engine, {
      allowLocal: allowLocalProbes(this.env),
      ...(name !== undefined ? { workspace: name.slice(name.indexOf(":") + 1) } : {}), // the reader knows their tenant
      current: () => this.noticeRun === run && !this.store.frozen,
      suspended: () => this.tenant?.suspended === true,
      committed: async () => this.afterCommit(await this.operatorHash()),
    })
      .catch((err) => {
        console.error("waiting agents: a delivery run failed", errorFields(err));
      })
      .finally(() => {
        if (this.noticeRun === run) this.noticeRun = undefined;
      });
    this.ctx.waitUntil(done);
  }

  // GitHub merge check (docs/issues/007). RPC only: the Worker calls these after verifying a
  // webhook's signature. They are not HTTP routes, so no API client can reach them.

  /**
   * Records a pull request to check. The check run is posted from the alarm. `tenantId` is the tenant
   * the Worker resolved for the installation; a workspace of another tenant refuses it (docs/issues/049).
   * `maxWatches` is that tenant's limit: "tenant_limit" when a new pull request does not fit (docs/issues/072).
   * The alarm then posts a failing check on it, so no earlier pass stands (docs/issues/116).
   */
  async githubTrack(request: TrackRequest, tenantId: string = DEFAULT_TENANT, maxWatches?: number): Promise<boolean | "tenant_limit"> {
    await this.refuseWhileStopped();
    if (!this.acceptsTenant(tenantId)) return false;
    const tracked = this.github.track(request, maxWatches);
    await this.afterCommit(await this.operatorHash());
    return tracked || "tenant_limit";
  }

  /** Stops watching a closed pull request. One refused at the limit takes its place; `maxWatches` is the tenant's (docs/issues/116). */
  async githubForget(repoId: number, number: number, tenantId: string = DEFAULT_TENANT, maxWatches?: number): Promise<boolean> {
    await this.refuseWhileStopped();
    if (!this.acceptsTenant(tenantId)) return false;
    this.github.forget(repoId, number, maxWatches);
    await this.afterCommit(await this.operatorHash());
    return true;
  }

  /**
   * Forgets the watches of an installation that was removed, or only those of `repoIds` when repositories were
   * removed from it (docs/issues/076). Returns how many, or false for another tenant's workspace. A suspended
   * tenant's are forgotten too. A workspace never used has none, and is left untouched.
   */
  async githubForgetInstallation(installationId: number, repoIds: number[] | undefined, tenantId: string = DEFAULT_TENANT): Promise<number | false> {
    await this.refuseWhileStopped();
    if (!this.tenant) return 0;
    const refusal = this.checkTenant(tenantId === DEFAULT_TENANT ? null : tenantId, "rpc");
    if (refusal && !this.tenant.suspended) return false;
    if (this.tenant.tenantId !== tenantId) return false;
    const forgotten = this.github.forgetInstallation(installationId, repoIds);
    await this.afterCommit(await this.operatorHash());
    return forgotten;
  }

  /** Compares one repository's open pull requests, as GitHub lists them, with the watches (docs/issues/076). `maxWatches` is the tenant's limit (docs/issues/072). False for another tenant's workspace. */
  async githubResync(request: ResyncRequest, tenantId: string = DEFAULT_TENANT, maxWatches?: number): Promise<ResyncResult | false> {
    await this.refuseWhileStopped();
    // Nothing open and never used: do not bring a default-tenant workspace into being for it.
    if (!this.tenant && tenantId === DEFAULT_TENANT && request.pulls.length === 0) return { tracked: 0, refreshed: 0, skipped: 0 };
    if (!this.acceptsTenant(tenantId)) return false;
    const result = this.github.resync(request, maxWatches);
    await this.afterCommit(await this.operatorHash());
    return result;
  }

  // Tenancy (docs/issues/049). RPC only, like the GitHub calls: the registry binds a workspace when it is created.

  /**
   * Binds this workspace to a tenant, once. Refuses (false) a different tenant, or one that does not match
   * the Durable Object's own name. Idempotent. A refusal is a value, not a throw: it is a normal answer.
   */
  async bindTenant(tenantId: string): Promise<boolean> {
    if (!this.nameAgrees(tenantId)) return false;
    if (this.tenant && this.tenant.tenantId !== tenantId) return false;
    if (!this.tenant) this.setBinding({ tenantId, suspended: false });
    return true;
  }

  /** The Durable Object's name says which tenant it was made for. It must agree with the tenant asked for. Unknown names (a runtime that hides them) are left to the binding. */
  private nameAgrees(tenantId: string): boolean {
    const name = this.ctx.id.name;
    return name === undefined || tenantOfDoName(name) === tenantId;
  }

  /**
   * Suspension (docs/issues/049): the workspace refuses every request, and its dashboard sockets close.
   * The alarm still runs, so leases still lapse: a suspended tenant never leaves a stuck lock (invariant 3).
   */
  async setTenantSuspended(suspended: boolean): Promise<void> {
    if (!this.tenant) return; // never used: nothing to refuse, and bindTenant has not run
    if (this.tenant.suspended === suspended) return;
    this.setBinding({ ...this.tenant, suspended });
    if (suspended) for (const ws of this.ctx.getWebSockets()) closeSuspended(ws);
  }

  private setBinding(binding: TenantBinding): void {
    this.ctx.storage.kv.put(TENANT_KEY, binding);
    this.tenant = binding;
    this.engine.bindTenant(binding.tenantId);
  }

  /**
   * Checks the tenant a request is stamped with against the one this workspace belongs to. No stamp means
   * the default tenant. An unbound workspace is a default-tenant workspace that existed before tenants, and is
   * bound on its first request; it can be bound to a named tenant only by the registry (bindTenant).
   */
  private checkTenant(stamp: string | null, source: "http" | "rpc"): Response | undefined {
    const wanted = stamp ?? DEFAULT_TENANT;
    // Every refusal below is a security_event (docs/issues/075): a request reached a workspace that is not its tenant's.
    const refuse = (reason: string): Response => {
      securityEvent("tenant_refused", { source, reason, stamped: wanted, bound: this.tenant?.tenantId, object: this.ctx.id.toString() });
      return json({ error: "not_found" }, 404);
    };
    if (!this.nameAgrees(wanted)) return refuse("name_mismatch");
    if (!this.tenant) {
      // Just deleted, and the Worker's cached route has not run out: an unknown token's answer, not a routing fault.
      if (this.purged?.tenantId === wanted && Date.now() < this.purged.until) return json({ error: "unauthorized", message: "Invalid or revoked token." }, 401);
      if (wanted !== DEFAULT_TENANT) return refuse("unbound_workspace");
      this.setBinding({ tenantId: DEFAULT_TENANT, suspended: false });
    } else if (this.tenant.tenantId !== wanted) {
      return refuse("tenant_mismatch");
    }
    if (this.tenant!.suspended) return json({ error: "tenant_suspended", message: "This tenant is suspended." }, 403);
    return undefined;
  }

  // Deletion (docs/issues/071). RPC only: the registry calls it when a tenant administrator deletes the workspace,
  // or the tenant is deleted. It is not an HTTP route, so no API client can reach it.

  /**
   * Deletes everything this workspace stores: the alarm, then all storage (`deleteAll`: leases, tokens, the ledger,
   * probes and their secret, merge-check watches, contacts, settings and the tenant binding). Dashboard sockets are
   * closed (1008) and the in-memory state is rebuilt over the empty storage, so nothing of the old workspace
   * survives in this instance either. Returns the rows left, which is zero.
   *
   * Refused (purged: false) for the default tenant, and for a tenant that is not this workspace's: by its stored
   * binding or by its Durable Object name. Safe to repeat: a purged workspace has no binding, so a second call for
   * the same tenant purges an empty store again.
   */
  async purge(tenantId: string): Promise<{ purged: boolean; rows: number }> {
    const mismatch = tenantId === DEFAULT_TENANT ? "default_tenant" : !this.nameAgrees(tenantId) ? "name_mismatch" : this.tenant && this.tenant.tenantId !== tenantId ? "tenant_mismatch" : undefined;
    if (mismatch) {
      securityEvent("tenant_refused", { source: "rpc", reason: `purge_${mismatch}`, stamped: tenantId, bound: this.tenant?.tenantId, object: this.ctx.id.toString() });
      return { purged: false, rows: this.storedRows() };
    }
    for (const ws of this.ctx.getWebSockets()) closeSocket(ws, "workspace deleted");
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
    this.open();
    this.purged = { tenantId, until: Date.now() + 2 * RESOLVE_CACHE_MS };
    // The registry's workspace_deleted event is the record of the purge; the reply carries the proof.
    return { purged: true, rows: this.storedRows() };
  }

  /** Rows in every table this workspace stores, plus its key-value entries: what a purge must bring to zero. */
  storedRows(): number {
    const sql = this.ctx.storage.sql;
    const tables = sql.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\'").toArray();
    let rows = 0;
    for (const { name } of tables) rows += Number(sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM "${name.replace(/"/g, '""')}"`).one().n);
    for (const _ of this.ctx.storage.kv.list()) rows++;
    return rows;
  }

  // Point-in-time restore (docs/issues/078). RPC only: the registry calls these in order for the operator
  // (src/do/restore.ts). They are not HTTP routes, so no API client can reach them.

  /** Stops the workspace and returns the bookmark to restore to and what must survive the restore. */
  async prepareRestore(id: string, tenantId: string, from: { at: number } | { bookmark: string }): Promise<PrepareReply> {
    return this.restore.prepare(id, tenantId, from);
  }

  /** Goes on as before: nothing was changed. */
  async cancelRestore(id: string): Promise<void> {
    this.restore.cancel(id);
  }

  /** Asks the platform to restore the storage when this object next starts. Returns the bookmark that undoes it. */
  async armRestore(id: string, bookmark: string): Promise<string> {
    return this.restore.arm(id, bookmark);
  }

  /** Restarts this object. The call itself always fails. */
  async restartForRestore(id: string): Promise<void> {
    this.restore.restart(id);
  }

  async restoreOutcome(id: string): Promise<{ leasesEnded: number; fence: number } | undefined> {
    return this.restore.outcome(id);
  }

  /** A webhook delivery or a resync that arrives during a restore fails, so GitHub shows it failed; the hourly resync recovers it. */
  private async refuseWhileStopped(): Promise<void> {
    if (await this.restore.stopped()) throw new WorkspaceFrozenError();
  }

  /** For RPC calls: whether this workspace belongs to `tenantId` and is not suspended. */
  private acceptsTenant(tenantId: string): boolean {
    return this.checkTenant(tenantId === DEFAULT_TENANT ? null : tenantId, "rpc") === undefined;
  }

  // Live dashboard sockets (WebSocket Hibernation API). Handling lives in src/dashboard/live.ts.
  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (await this.restore.stopped()) return this.restore.closeSockets();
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
   * After a commit: sweep, note lease changes for merge checks, move the alarm only if the
   * engine or a due merge check says so, then tell the dashboard. The request's own change has
   * already committed, so a failure here is logged, not returned: a lapsed lease blocks nobody,
   * and the next request or alarm sweeps it.
   */
  private async afterCommit(operatorHash: string | undefined): Promise<void> {
    if (this.store.frozen) return; // stopped for a restore since the change committed: the restart plans the alarm
    let failed = false;
    try {
      this.engine.expireStale();
    } catch (err) {
      failed = true;
      console.error("expiry after request failed", errorFields(err));
    }
    this.noteLeaseChanges();
    try {
      await this.armAlarm(await this.ctx.storage.getAlarm(), failed);
    } catch (err) {
      console.error("re-arming the alarm after request failed", errorFields(err));
    }
    broadcastLedger(this.ctx, this.engine, operatorHash); // live dashboard: push what just committed
  }

  /**
   * One small batch of retention work (docs/issues/020), from the alarm only, so no request waits
   * on it. A failure is logged and never stops the sweep or the re-arm: the plan brings the next
   * run forward again, after a pause.
   */
  private pruneRetention(): void {
    try {
      const { historyDropped } = this.engine.pruneRetention({
        unreadFrom: this.github.unreadFrom(),
        keepGateShas: this.github.watchedHeadShas(),
        watched: this.github.watchedChanges(),
      });
      if (historyDropped) this.github.recheckAll();
    } catch (err) {
      console.error("alarm: retention pruning failed", errorFields(err));
      try {
        this.engine.deferPruning(EXPIRY_RETRY_MS);
      } catch {
        // The alarm still re-arms; a persistent fault shows in the log.
      }
    }
  }

  /** After a new report of a refused write (docs/issues/130): plan its deletion, and show it. It is stored already, so a fault is only logged. */
  private async afterReport(report: RefusedWrite, operatorHash: string | undefined): Promise<void> {
    try {
      const due = this.nextRefusalPruneAt();
      const current = await this.ctx.storage.getAlarm();
      if (this.store.frozen) return; // stopped for a restore meanwhile
      if (due !== undefined && (current === null || due < current)) await this.ctx.storage.setAlarm(due);
    } catch (err) {
      console.error("arming the alarm after a refused write report failed", errorFields(err));
    }
    broadcastRefusal(this.ctx, this.engine, operatorHash, report);
  }

  /** Deletes reports of refused writes past their age, from the alarm. Logged, never thrown. */
  private pruneRefusedWrites(): void {
    try {
      this.engine.pruneRefusedWrites();
    } catch (err) {
      this.refusalRetryAt = Date.now() + EXPIRY_RETRY_MS;
      console.error("alarm: deleting old refused write reports failed", errorFields(err));
    }
  }

  /** When the oldest report is due to go, or undefined. A fault here must not stop the alarm from being armed. */
  private nextRefusalPruneAt(): number | undefined {
    try {
      const at = this.engine.nextRefusalPruneAt();
      return at === undefined ? undefined : Math.max(at, this.refusalRetryAt);
    } catch (err) {
      console.error("planning the deletion of refused write reports failed", errorFields(err));
      return undefined;
    }
  }

  /**
   * Records an authenticated agent request as contact (docs/issues/019). Synchronous, so it runs in
   * the same step as authentication. True when the agent was unseen, dark or signed off until now, so the alarm
   * must be re-planned. A fault here is logged and never fails the request: contact is information only.
   */
  private noteContact(agentId: string, op: Operation): boolean {
    try {
      return this.engine.recordContact(agentId, op).reachable;
    } catch (err) {
      console.error("recording agent contact failed", errorFields(err));
      return false;
    }
  }

  /** Marks watched pull requests due after lease changes (docs/issues/007). Logged, never thrown: the alarm must still be armed. */
  private noteLeaseChanges(): void {
    try {
      this.github.noteCommits();
    } catch (err) {
      console.error("noting lease changes for merge checks failed", errorFields(err));
    }
  }

  /** When retention work is next due, or undefined. A fault here must not stop the alarm from being armed. */
  private nextPruneAt(): number | undefined {
    try {
      return this.engine.nextPruneAt();
    } catch (err) {
      console.error("planning retention pruning failed", errorFields(err));
      return undefined;
    }
  }

  /**
   * Applies the engine's alarm plan, brought forward to the next due merge check, retention work (of the ledger or of
   * the reports of refused writes) or token history build if that is sooner (docs/issues/007). An alarm already set early enough is kept. The plan is computed
   * after the last await, so it sees every commit so far. `githubNotBefore` holds merge checks
   * back after a failed post.
   */
  private async armAlarm(current: number | null | undefined, afterFailure: boolean, githubNotBefore?: number): Promise<void> {
    const plan = this.engine.planAlarm(current, { afterFailure });
    let due = this.github.nextDueAt();
    if (due !== undefined && githubNotBefore !== undefined) due = Math.max(due, githubNotBefore);
    for (const other of [this.nextPruneAt(), this.nextRefusalPruneAt(), this.nextHistoryRetryAt()]) {
      if (other !== undefined && (due === undefined || other < due)) due = other;
    }
    if (due !== undefined) {
      // When the object wakes for leases if nothing more is written.
      const wake = plan.action === "set" ? plan.at : plan.action === "keep" && typeof current === "number" ? current : undefined;
      if (wake === undefined || due < wake) {
        if (typeof current === "number" && current <= due) return; // the alarm already set wakes in time
        await this.ctx.storage.setAlarm(due);
        return;
      }
    }
    if (plan.action === "set") await this.ctx.storage.setAlarm(plan.at);
    else if (plan.action === "delete") await this.ctx.storage.deleteAlarm();
  }
}

/** The workspace is stopped for a restore, or cannot yet tell whether one is unfinished (docs/issues/078). */
function restoring(): Response {
  return json({ error: "restoring", message: "The workspace is being restored. Retry in a few seconds. Afterwards, claim again: its leases have ended." }, 503, { "retry-after": "5" });
}

/** What a workspace remembers about its tenant. Written by the registry (bindTenant) or, for a pre-tenant workspace, on its first request. */
interface TenantBinding {
  tenantId: string;
  suspended: boolean;
}

const TENANT_KEY = "alm:tenant";

/** How long after a failed build of the token history the alarm tries again (docs/issues/129). */
const HISTORY_RETRY_MS = 5 * 60_000;
/** Meta: 1 from the first failed build of the token history until one succeeds. */
const BUILD_FAILED = "token_history_failed";

function closeSuspended(ws: WebSocket): void {
  closeSocket(ws, "tenant suspended");
}

function closeSocket(ws: WebSocket, reason: string): void {
  try {
    ws.close(1008, reason);
  } catch {
    // Already closing.
  }
}

function allowLocalProbes(env: Env): boolean {
  return env.ALLOW_LOCAL_PROBES === "true" || env.ALLOW_LOCAL_PROBES === "1";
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
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new Error("The body is not valid JSON."); // the parser's own message quotes the body, which can hold a secret
  }
  if (body === null || typeof body !== "object" || Array.isArray(body)) throw new InputError("body", "The body must be a JSON object.");
  return body as Record<string, any>;
}

/** Names the fields whose values agents wrote; add `?untrusted=wrap` to get them wrapped as `{ "untrusted_text": ... }`. */
const UNTRUSTED_HEADER = { "x-untrusted-fields": UNTRUSTED_FIELDS.join(", ") };

function requireFields(body: Record<string, unknown>, fields: string[]) {
  const missing = fields.filter((f) => body[f] === undefined || body[f] === "");
  if (missing.length) throw new Error(`Missing field(s): ${missing.join(", ")}`);
}

/** Keys keep their exact value. A hidden character in one, stored before issue 156, is written as its JSON escape. */
export function json(data: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(visibleJson(data), { status, headers: { "content-type": "application/json", ...headers } });
}
