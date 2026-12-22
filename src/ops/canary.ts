// Canary (docs/issues/075, docs/design.md "Monitoring"): a scheduled client of the service, run from the staging
// Worker's cron. It does what an agent does (claim, fence, heartbeat, release, then verify the workspace), through
// the tenant route, so the registry lookup and both tenant layers are in the path. It records availability and
// latency in Workers Analytics Engine and posts an alert to a webhook when any step fails.
//
// The canary points at CANARY_TARGET_URL, which is how "stopping the target" is noticed: staging watches the
// deployment under test from outside it. With no target it calls its own Worker's handler (no network), which
// checks the logic but cannot see an outage of the Worker itself.
//
// No Cloudflare runtime imports: unit tests run this in Node with a fake fetch.

import { errorFields, opsEvent } from "./events";

/** Settings and bindings of the canary. Under `env.staging` in wrangler.jsonc only; the production config has none of them. */
export interface CanaryEnv {
  /** Base URL of the deployment to probe, e.g. https://alm.example.workers.dev. Unset: this Worker itself. */
  CANARY_TARGET_URL?: string;
  /** Tenant of the canary workspace. Unset: the default tenant. */
  CANARY_TENANT?: string;
  /** Canary workspace name. Default "canary". */
  CANARY_WORKSPACE?: string;
  /** Secret: an agent token of the canary workspace. Without it the cron does nothing. */
  CANARY_TOKEN?: string;
  /** Secret: https URL that receives `{ text, ... }` JSON when a run fails. Without it a failure is only logged and counted. */
  ALERT_WEBHOOK_URL?: string;
  /** Workers Analytics Engine dataset for availability and latency. Optional. */
  CANARY_METRICS?: { writeDataPoint(point: { indexes?: string[]; blobs?: string[]; doubles?: number[] }): void };
}

export type FetchFn = (request: Request) => Promise<Response>;

export interface StepResult {
  name: string;
  ok: boolean;
  ms: number;
  /** A short reason, made from status codes and field names only. */
  error?: string;
}

export interface CanaryResult {
  ok: boolean;
  /** Name of the first step that failed. */
  failed?: string;
  steps: StepResult[];
  totalMs: number;
  target: string;
}

export interface CanaryOptions {
  /** Where requests go: the target's network fetch, or the Worker's own handler. */
  fetchFn: FetchFn;
  /** Base URL requests are built on. */
  baseUrl: string;
  tenant?: string;
  workspace?: string;
  token: string;
  now?: () => number;
  /** Per-request time limit. */
  timeoutMs?: number;
  /** Claim key suffix, for tests. */
  id?: string;
}

const STEP_TIMEOUT_MS = 10_000;

/** Runs one canary pass. Never throws: every failure is a step result. */
export async function runCanary(opts: CanaryOptions): Promise<CanaryResult> {
  const now = opts.now ?? Date.now;
  const started = now();
  const prefix = opts.tenant ? `/v1/tenants/${opts.tenant}/workspaces/${opts.workspace ?? "canary"}` : `/v1/workspaces/${opts.workspace ?? "canary"}`;
  const key = `path:canary/${opts.id ?? crypto.randomUUID()}`;
  const steps: StepResult[] = [];

  const call = async (name: string, method: "GET" | "POST", route: string, body: unknown, check: (data: any) => string | undefined): Promise<any | undefined> => {
    const t0 = now();
    let error: string | undefined;
    let data: any;
    try {
      const request = new Request(new URL(`${prefix}/${route}`, opts.baseUrl), {
        method,
        headers: { authorization: `Bearer ${opts.token}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(opts.timeoutMs ?? STEP_TIMEOUT_MS),
      });
      const response = await opts.fetchFn(request);
      if (!response.ok) {
        error = `HTTP ${response.status}`;
        await response.body?.cancel();
      } else {
        data = await response.json();
        error = check(data);
      }
    } catch (err) {
      error = (err as Error)?.name === "TimeoutError" ? "timeout" : "request failed";
    }
    steps.push({ name, ok: error === undefined, ms: now() - t0, ...(error ? { error } : {}) });
    return error === undefined ? data : undefined;
  };

  const granted = await call("claim", "POST", "claim", { key, mode: "exclusive", ttlMs: 60_000, purpose: "canary", nonce: crypto.randomUUID() }, (d) =>
    d?.status === "granted" && typeof d.lease?.id === "string" && Number.isSafeInteger(d.lease.fencingToken) ? undefined : `claim ${String(d?.status)}`,
  );
  if (granted) {
    const lease = granted.lease as { id: string; fencingToken: number };
    await call("fence", "POST", "fence", { key, fencingToken: lease.fencingToken }, (d) => (d?.valid === true ? undefined : "fence not valid for a held lease"));
    await call("heartbeat", "POST", "heartbeat", {}, () => undefined);
    await call("release", "POST", "release", { leaseId: lease.id }, (d) => (d?.released === true ? undefined : "release refused"));
    // After release the same token must no longer authorize a write.
    await call("fence_after_release", "POST", "fence", { key, fencingToken: lease.fencingToken }, (d) => (d?.valid === false ? undefined : "released lease still valid"));
  }
  await call("verify", "GET", "verify", undefined, (d) =>
    d?.ok === true ? undefined : `invariants violated: ${[...new Set((d?.violations ?? []).map((v: { invariant?: string }) => String(v.invariant)))].join(",") || "unknown"}`,
  );

  const failed = steps.find((s) => !s.ok);
  return { ok: !failed, ...(failed ? { failed: failed.name } : {}), steps, totalMs: now() - started, target: new URL(opts.baseUrl).host };
}

/** Writes availability and latency: one point per run, tagged by target. Blobs: result, failed step. Doubles: ok (1/0), total ms. */
export function recordMetrics(env: Pick<CanaryEnv, "CANARY_METRICS">, result: CanaryResult): void {
  try {
    env.CANARY_METRICS?.writeDataPoint({
      indexes: [result.target],
      blobs: [result.ok ? "ok" : "fail", result.failed ?? ""],
      doubles: [result.ok ? 1 : 0, result.totalMs, ...result.steps.map((s) => s.ms)],
    });
  } catch {
    // Metrics are a convenience; the log line and the alert still go out.
  }
}

/** Posts the alert. Returns whether it was delivered. Needs an https URL, so a mistyped setting fails loudly in the log. */
export async function sendAlert(env: Pick<CanaryEnv, "ALERT_WEBHOOK_URL">, text: string, fetchFn: FetchFn = (r) => fetch(r)): Promise<boolean> {
  const url = env.ALERT_WEBHOOK_URL;
  if (!url) return false;
  try {
    if (!url.startsWith("https://")) {
      opsEvent("canary_alert_failed", { error: "not_https" });
      return false;
    }
    const response = await fetchFn(new Request(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text }), signal: AbortSignal.timeout(STEP_TIMEOUT_MS) }));
    await response.body?.cancel();
    if (response.ok) return true;
    opsEvent("canary_alert_failed", { error: "http_status", status: response.status });
    return false;
  } catch (err) {
    // Never the message: a fetch error can quote the webhook URL, which is a secret (docs/issues/079).
    opsEvent("canary_alert_failed", { ...errorFields(err) });
    return false;
  }
}

export function alertText(result: CanaryResult): string {
  const failing = result.steps.filter((s) => !s.ok).map((s) => `${s.name}: ${s.error ?? "failed"}`).join("; ");
  return `Agent Lock Manager canary FAILED against ${result.target} (${failing}). Total ${result.totalMs} ms.`;
}

/**
 * The scheduled handler's body: run, record, log, alert on failure. `selfFetch` is the Worker's own handler,
 * used when no target URL is set. Returns the result so tests and callers can look.
 */
export async function runScheduledCanary(env: CanaryEnv, selfFetch: FetchFn, networkFetch: FetchFn = (r) => fetch(r)): Promise<CanaryResult | undefined> {
  if (!env.CANARY_TOKEN) {
    opsEvent("canary_result", { ok: false, failed: "not_configured", reason: "CANARY_TOKEN is not set" });
    return undefined;
  }
  const baseUrl = env.CANARY_TARGET_URL || "https://canary.invalid";
  const result = await runCanary({
    fetchFn: env.CANARY_TARGET_URL ? networkFetch : selfFetch,
    baseUrl,
    tenant: env.CANARY_TENANT,
    workspace: env.CANARY_WORKSPACE,
    token: env.CANARY_TOKEN,
  });
  recordMetrics(env, result);
  opsEvent("canary_result", { ok: result.ok, failed: result.failed, totalMs: result.totalMs, target: result.target });
  if (!result.ok) await sendAlert(env, alertText(result), networkFetch);
  return result;
}
