// The probe webhook protocol (docs/issues/016, docs/design.md "Probes").
//
// Before it grants a takeover of a resource that has a probe configured, the service POSTs a
// signed request to the probe's URL and reads a signed answer. This file is the wire format and
// the signing, for both sides: the Coordinator uses it to call probes, and a probe uses it to
// check requests and sign answers.
//
// It imports nothing, and uses only Web Crypto, so it runs in Workers and browsers, and Node 22.18
// or newer can load it directly (`import ... from ".../probe-protocol.ts"`).
//
// Request:  POST <probe url>
//   content-type: application/json
//   x-alm-probe-id: <probeId>                       the same value as in the body
//   x-alm-probe-timestamp: <ms since the epoch>     the service clock when it signed
//   x-alm-probe-signature: sha256=<hex>             HMAC-SHA256(secret, "<timestamp>.<body>")
//   body: ProbeRequestBody as JSON
//
// Answer:   2xx, at most 4 KiB, no redirects
//   content-type: application/json
//   x-alm-probe-signature: sha256=<hex>             HMAC-SHA256(secret, "<body>"), over the bytes sent
//   body: {"probeId": "<the request's probeId>", "free": true | false, "note"?: "<one line>"}
//
// The secret is the workspace's probe secret, shown once when it is issued. A probe should refuse a
// request whose signature does not verify or whose timestamp is more than 5 minutes off its own clock.

export const PROBE_PROTOCOL_VERSION = 1;

export const PROBE_HEADERS = {
  id: "x-alm-probe-id",
  timestamp: "x-alm-probe-timestamp",
  signature: "x-alm-probe-signature",
} as const;

/** How far a request's timestamp may be from the probe's clock before `verifyProbeRequest` refuses it. */
export const PROBE_MAX_SKEW_MS = 5 * 60_000;

/** What the service sends a probe. Everything here is the service's own data; no agent text. */
export interface ProbeRequestBody {
  version: typeof PROBE_PROTOCOL_VERSION;
  /** Unique per takeover attempt. The answer must echo it. */
  probeId: string;
  /** The configured probe prefix that matched the lease's key. */
  prefix: string;
  /** The key of the lease to be taken over. */
  key: string;
  leaseId: string;
  /** Agent id of the holder whose heartbeat is stale. */
  holder: string;
  /** Agent id of the agent asking to take over. */
  taker: string;
  /** The holder's fencing token. */
  fencingToken: number;
  /** The holder's last heartbeat, service clock. */
  heartbeatAt: number;
  /** When the service built this request, service clock. */
  requestedAt: number;
}

/** What a probe answers. */
export interface ProbeAnswerBody {
  probeId: string;
  /** True only if the probe checked that nothing is using the resource. */
  free: boolean;
  /** Optional, one line, shown to agents as untrusted text. */
  note?: string;
}

const encoder = new TextEncoder();

/** HMAC-SHA256 as hex. Also signs the tenant security webhook (webhook-protocol.ts). */
export async function hmacHex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, encoder.encode(message));
  return [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Constant-time comparison. */
export function sameText(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** The `x-alm-probe-signature` value for a request: HMAC-SHA256 over "<timestamp>.<body>". */
export async function signProbeRequest(secret: string, timestamp: string, body: string): Promise<string> {
  return `sha256=${await hmacHex(secret, `${timestamp}.${body}`)}`;
}

/** The `x-alm-probe-signature` value for an answer: HMAC-SHA256 over the answer body as sent. */
export async function signProbeAnswer(secret: string, body: string): Promise<string> {
  return `sha256=${await hmacHex(secret, body)}`;
}

/** True if an answer's signature header matches its body. Constant-time comparison. */
export async function verifyProbeAnswer(secret: string, body: string, signature: string | null | undefined): Promise<boolean> {
  if (!signature) return false;
  return sameText(signature.trim().toLowerCase(), await signProbeAnswer(secret, body));
}

/**
 * For a probe: true if a request is signed with the workspace's probe secret and its timestamp is
 * within `maxSkewMs` of `now`. Pass the body exactly as received.
 */
export async function verifyProbeRequest(
  secret: string,
  request: { timestamp: string | null | undefined; signature: string | null | undefined; body: string },
  now: number = Date.now(),
  maxSkewMs: number = PROBE_MAX_SKEW_MS,
): Promise<boolean> {
  const { timestamp, signature, body } = request;
  if (!timestamp || !signature || !/^\d{1,16}$/.test(timestamp)) return false;
  if (Math.abs(now - Number(timestamp)) > maxSkewMs) return false;
  return sameText(signature.trim().toLowerCase(), await signProbeRequest(secret, timestamp, body));
}

/** For a probe: the body and headers of a signed answer to the request `probeId`. */
export async function probeAnswer(
  secret: string,
  probeId: string,
  free: boolean,
  note?: string,
): Promise<{ body: string; headers: Record<string, string> }> {
  const answer: ProbeAnswerBody = note === undefined ? { probeId, free } : { probeId, free, note };
  const body = JSON.stringify(answer);
  return { body, headers: { "content-type": "application/json", [PROBE_HEADERS.signature]: await signProbeAnswer(secret, body) } };
}
