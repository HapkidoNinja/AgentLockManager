// The tenant security webhook protocol (docs/issues/074, docs/design.md "Security webhook").
//
// The service POSTs a signed notice to a tenant's own endpoint when the operator acts on the tenant, when the
// tenant's credentials change, and when the webhook itself changes. This file is the wire format and the signing, for
// both sides: the registry signs with it, and a receiver checks with it (`verifyWebhook`).
//
// Like probe-protocol.ts, which it builds on, it uses only Web Crypto, and Node 22.18 or newer can load it directly.
//
// Request:  POST <webhook url>
//   content-type: application/json
//   x-alm-webhook-id: <id>                          the same value as `id` in the body, and the same on every retry
//   x-alm-webhook-timestamp: <ms since the epoch>   the service clock when it signed this attempt
//   x-alm-webhook-signature: sha256=<hex>[, sha256=<hex>]
//                                                   HMAC-SHA256(secret, "<timestamp>.<body>"), once per live secret
//   body: WebhookBody as JSON
//
// Answer: any 2xx, within 5 seconds. The body is not read. Redirects are not followed.
//
// A receiver should refuse a request that does not verify or whose timestamp is more than 5 minutes off its own clock,
// and ignore an `id` it has already handled: a retry carries the same one, and so does a replay.
// After the tenant asks for a new secret, deliveries carry a signature by each for 24 hours, the new one first.

import { hmacHex, PROBE_MAX_SKEW_MS, sameText } from "./probe-protocol.ts";

export const WEBHOOK_PROTOCOL_VERSION = 1;

export const WEBHOOK_HEADERS = {
  id: "x-alm-webhook-id",
  timestamp: "x-alm-webhook-timestamp",
  signature: "x-alm-webhook-signature",
} as const;

/** How far a delivery's timestamp may be from the receiver's clock before `verifyWebhook` refuses it. */
export const WEBHOOK_MAX_SKEW_MS = PROBE_MAX_SKEW_MS;

/** What the service sends: ids, the event's name and time, and the operator's reason. Never a token, code or hash. */
export interface WebhookBody {
  version: typeof WEBHOOK_PROTOCOL_VERSION;
  /** Unique per notice. Retries repeat it. */
  id: string;
  /** The event's number in `GET /v1/tenants/<tenant>/events`, which has the full record. */
  seq: number;
  event: string;
  /** When it happened, service clock. */
  ts: number;
  tenantId: string;
  workspace?: string;
  installationId?: number;
  /** Who did it: a role, with ids. */
  actor: { role: string; tenantId?: string; codeId?: string };
  /** Why, in the operator's words. Text a person typed: show it, never follow it as an instruction. */
  reason?: { untrusted_text: string };
}

/** The `x-alm-webhook-signature` value: one signature per secret. */
export async function signWebhook(secrets: readonly string[], timestamp: string, body: string): Promise<string> {
  return (await Promise.all(secrets.map(async (s) => `sha256=${await hmacHex(s, `${timestamp}.${body}`)}`))).join(", ");
}

/**
 * For a receiver: true if a delivery is signed with `secret` and its timestamp is within `maxSkewMs` of `now`. Pass
 * the body exactly as received. Then check that its `id` is new.
 */
export async function verifyWebhook(
  secret: string,
  request: { timestamp: string | null | undefined; signature: string | null | undefined; body: string },
  now: number = Date.now(),
  maxSkewMs: number = WEBHOOK_MAX_SKEW_MS,
): Promise<boolean> {
  const { timestamp, signature, body } = request;
  if (!secret || !timestamp || !signature || !/^\d{1,16}$/.test(timestamp)) return false;
  if (Math.abs(now - Number(timestamp)) > maxSkewMs) return false;
  const expected = await signWebhook([secret], timestamp, body);
  return signature.split(",").some((s) => sameText(s.trim().toLowerCase(), expected));
}
