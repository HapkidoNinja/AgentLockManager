// The tenant security webhook (docs/issues/074, docs/design.md "Security webhook"): which tenant events are sent, what
// a notice says, and the bounds on retries and the queue. The tenant directory (tenancy.ts) applies these rules and
// queues a notice in the transaction that writes its event; src/do/tenant-webhook.ts only sends what is due.
//
// No Cloudflare imports: unit tests run this in Node.

import type { TenantEvent, TenantEventName } from "./tenancy";
import { WEBHOOK_PROTOCOL_VERSION, type WebhookBody } from "./webhook-protocol";

export const WEBHOOK_SECRET_PREFIX = "almhook_";

export const WEBHOOK_LIMITS = {
  /** Per attempt. The answer's body is not read. */
  timeoutMs: 5_000,
  /** Waits after the first, second, ... failed attempt: five attempts, over about 36 minutes. */
  retryDelaysMs: [10_000, 60_000, 5 * 60_000, 30 * 60_000],
  /** A notice still waiting after this is dropped, whatever stopped it from being sent. */
  maxAgeMs: 60 * 60_000,
  /** Notices one tenant may have waiting. */
  maxQueued: 100,
  /** How long deliveries are also signed with the secret that was replaced. */
  secretGraceMs: 24 * 60 * 60_000,
} as const;

/**
 * The tenant events that are sent: what the operator did, what happened to the tenant's credentials, and changes to the
 * webhook itself. A tenant that is being created or enrolled has no webhook yet, so those events are not here.
 */
export const WEBHOOK_EVENTS: ReadonlySet<TenantEventName> = new Set<TenantEventName>([
  "tenant_suspended",
  "tenant_resumed",
  "tenant_limits_changed",
  "installation_bound",
  "installation_unbound",
  "workspace_restored",
  "tenant_deletion_started",
  "tenant_deleted",
  "tenant_credential_rotated",
  "tenant_credential_recovered",
  "tenant_recovery_code_issued",
  "tenant_enrollment_refused",
  "webhook_set",
  "webhook_secret_rotated",
  "webhook_removed",
]);

/** Where notices go and what signs them. */
export interface WebhookTarget {
  /** New whenever the URL is set, so a waiting notice is never sent on to an address it was not meant for. */
  id: string;
  /** Checked when it is set and again before every attempt. May itself be a secret: never listed or logged. */
  url: string;
  secret: string;
  secretIssuedAt: number;
  previousSecret?: string;
  previousSecretExpiresAt?: number;
}

export interface WebhookRecord extends WebhookTarget {
  tenantId: string;
  setAt: number;
  lastDeliveredAt?: number;
  /** Notices given up on or dropped since the URL was set. */
  undelivered: number;
  /** The latest attempt that failed. */
  lastFailure?: { at: number; error: DeliveryError; status?: number };
}

export type DeliveryError = "timeout" | "network" | "http_status" | "redirect" | "blocked_url" | "expired" | "queue_full";
export type DeliveryOutcome = { ok: true } | { ok: false; error: DeliveryError; status?: number; retry: boolean };

/** One notice waiting to be sent. */
export interface WebhookDelivery {
  body: WebhookBody;
  /** The webhook as it was when the event happened: used if it has been replaced or removed since, or the tenant deleted. */
  target: WebhookTarget;
  /** The operator did it. These are sent first, and dropped last. */
  operator: boolean;
  createdAt: number;
  /** Attempts begun. Counted before the request goes out, so a crash cannot repeat one for ever. */
  attempts: number;
  nextAt: number;
}

/** What the tenant's administrator sees. No URL beyond its host, and no secret. */
export interface WebhookInfo {
  host: string;
  setAt: number;
  secretIssuedAt: number;
  /** While the replaced secret still signs too: until when. */
  previousSecretExpiresAt?: number;
  pending: number;
  undelivered: number;
  lastDeliveredAt?: number;
  lastFailure?: WebhookRecord["lastFailure"];
}

/** Ids, the name and time of the event, and the reason. `detail` stays out: it is in the event itself. */
export function webhookBody(id: string, seq: number, e: TenantEvent): WebhookBody {
  return {
    version: WEBHOOK_PROTOCOL_VERSION,
    id,
    seq,
    event: e.event,
    ts: e.ts,
    tenantId: e.tenantId,
    ...(e.workspace !== undefined ? { workspace: e.workspace } : {}),
    ...(e.installationId !== undefined ? { installationId: e.installationId } : {}),
    actor: e.actor,
    ...(e.reason !== undefined ? { reason: { untrusted_text: e.reason } } : {}),
  };
}

/** The secrets a delivery is signed with at `now`, the current one first. */
export function signingSecrets(t: WebhookTarget, now: number): string[] {
  return t.previousSecret && t.previousSecretExpiresAt !== undefined && now < t.previousSecretExpiresAt ? [t.secret, t.previousSecret] : [t.secret];
}

/** Which notice goes first: one never tried before a retry, the operator's before others, then the older. */
export function deliveryOrder(a: WebhookDelivery, b: WebhookDelivery): number {
  return Number(a.attempts > 0) - Number(b.attempts > 0) || Number(b.operator) - Number(a.operator) || a.body.seq - b.body.seq;
}
