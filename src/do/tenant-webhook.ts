// Sends the notices of tenants' security webhooks (docs/issues/074, docs/design.md "Security webhook"). I/O only: what
// is sent, to whom, in which order and how often is decided in src/core (tenancy.ts, tenant-webhook.ts).
//
// The registry's alarm runs this, never a request, so an action does not wait for the webhook that reports it. Several
// tenants are served at once and each tenant one request at a time, so a tenant whose endpoint hangs delays only itself.
//
// No Cloudflare imports: the unit tests run this file in Node with a fake fetch.

import { probeUrlProblem } from "../core/probes";
import { signingSecrets, WEBHOOK_LIMITS, type DeliveryOutcome, type WebhookDelivery } from "../core/tenant-webhook";
import type { TenantDirectory } from "../core/tenancy";
import { signWebhook, WEBHOOK_HEADERS } from "../core/webhook-protocol";
import { opsEvent } from "../ops/events";
import { postOnce, type FetchLike } from "./outbound";

/** Requests under way at once: as many as the platform lets one invocation have open. */
export const WEBHOOK_LANES = 6;
/** A run begins no new request after this. What is left waits for the next alarm, which follows at once. */
export const WEBHOOK_RUN_MS = 30_000;
/** While requests are under way, how often to look for a notice queued meanwhile: it must not wait for one that hangs. */
const LOOK_AGAIN_MS = 500;

export interface SendOptions {
  /** ALLOW_LOCAL_PROBES: loopback URLs are allowed (local development only). */
  allowLocal: boolean;
  /** Defaults to the global fetch, looked up at call time. */
  fetch?: FetchLike;
  now?: () => number;
}

/** Sends every notice that is due, and those that come due or are queued meanwhile, until none is left or the run is over. */
export async function deliverDue(directory: Pick<TenantDirectory, "takeDelivery" | "settleDelivery">, options: SendOptions): Promise<void> {
  const now = options.now ?? Date.now;
  const until = now() + WEBHOOK_RUN_MS;
  const busy = new Map<string, Promise<void>>();
  for (;;) {
    while (busy.size < WEBHOOK_LANES && now() < until) {
      const next = directory.takeDelivery(new Set(busy.keys()));
      if (!next) break;
      const tenantId = next.body.tenantId;
      busy.set(tenantId, deliver(directory, next, options).finally(() => busy.delete(tenantId)));
    }
    if (busy.size === 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([...busy.values(), new Promise<void>((resolve) => (timer = setTimeout(resolve, LOOK_AGAIN_MS)))]);
    clearTimeout(timer);
  }
}

async function deliver(directory: Pick<TenantDirectory, "settleDelivery">, d: WebhookDelivery, options: SendOptions): Promise<void> {
  const outcome = await send(d, options);
  if (directory.settleDelivery(d.body.id, outcome) === "gave_up" && !outcome.ok) {
    // Ids and fixed words only: never the URL or its host, and never the reason.
    opsEvent("tenant_webhook_failed", { tenantId: d.body.tenantId, noticeId: d.body.id, event: d.body.event, error: outcome.error, status: outcome.status, attempts: d.attempts });
  }
}

/** One attempt, signed afresh so that its timestamp is current. Never throws. */
export async function send(d: WebhookDelivery, options: SendOptions): Promise<DeliveryOutcome> {
  // Checked again at call time: the rules or ALLOW_LOCAL_PROBES may have changed since the URL was set.
  if (probeUrlProblem(d.target.url, options.allowLocal)) return { ok: false, error: "blocked_url", retry: false };
  const fetchFn: FetchLike = options.fetch ?? ((input, init) => fetch(input, init));
  const now = (options.now ?? Date.now)();
  const timestamp = String(now);
  const body = JSON.stringify(d.body);
  const result = await postOnce(fetchFn, d.target.url, {
    headers: {
      "content-type": "application/json",
      "user-agent": "agent-lock-manager-webhook/1",
      [WEBHOOK_HEADERS.id]: d.body.id,
      [WEBHOOK_HEADERS.timestamp]: timestamp,
      [WEBHOOK_HEADERS.signature]: await signWebhook(signingSecrets(d.target, now), timestamp, body),
    },
    body,
    timeoutMs: WEBHOOK_LIMITS.timeoutMs,
  });
  if (result.ok) return { ok: true };
  // An endpoint that answers 4xx may only be waiting for its owner to install the secret, so that is retried too.
  const error = result.error === "too_large" ? "network" : result.error;
  return { ok: false, error, ...(result.status !== undefined ? { status: result.status } : {}), retry: error !== "redirect" };
}
