// Server-side probes (docs/issues/016, docs/design.md "Probes").
//
// A takeover needs two signals: a stale heartbeat and a probe confirming that the resource is free
// (invariant 4). Where a workspace admin has configured a probe for a resource, the service calls it
// itself and the client's assertion does not count. This file holds the rules: what a probe
// configuration may be (including which URLs the service will call), which probes cover a key, how
// an answer is read, and how several answers combine. The engine applies them; the Durable Object
// only does the I/O (src/do/prober.ts).
//
// No Cloudflare imports: the unit tests run this file in Node.

import { checkKey, InputError, textProblem, visibleText } from "./limits";
import { isPathKey, parsePathKey, pathsOverlap, samePathKey, ALL_PATHS, type PathOptions } from "./paths";
import type { ProbeCheck, ProbeEvidence, ProbeOutcome, ProbeSpec, ProbeVerdict } from "./types";

export const PROBE_LIMITS = {
  /** Probes per workspace. A takeover calls every probe that covers the key, each with retries. */
  maxProbes: 20,
  url: 2048,
  /** Per attempt, including reading the answer. */
  minTimeoutMs: 500,
  maxTimeoutMs: 10_000,
  defaultTimeoutMs: 3_000,
  /** Extra attempts after a timeout, a network error, a 429 or a 5xx. */
  maxRetries: 2,
  defaultRetries: 1,
  /** Pause before a retry; doubles each time. */
  retryDelayMs: 250,
  /** Largest answer body read. */
  answerBytes: 4096,
  /** A probe's note is cut to this length. */
  note: 200,
} as const;

export type { ProbeCheck, ProbeErrorCode, ProbeEvidence, ProbeInfo, ProbeOutcome, ProbeSpec, ProbeVerdict } from "./types";

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

/** A probe prefix: any valid key; a `path:` prefix must also be a valid path key. */
export function checkProbePrefix(prefix: unknown, opts: PathOptions = {}): string {
  const key = checkKey(prefix);
  if (isPathKey(key)) {
    const parsed = parsePathKey(key, opts);
    if (!parsed.ok) throw new InputError("prefix", `Invalid path key: ${parsed.reason}.`);
  }
  return key;
}

function checkWhole(field: string, value: unknown, min: number, max: number, fallback: number): number {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new InputError(field, `${field} must be a whole number from ${min} to ${max}.`);
  }
  return value;
}

export const checkProbeTimeout = (v: unknown) => checkWhole("timeoutMs", v, PROBE_LIMITS.minTimeoutMs, PROBE_LIMITS.maxTimeoutMs, PROBE_LIMITS.defaultTimeoutMs);
export const checkProbeRetries = (v: unknown) => checkWhole("retries", v, 0, PROBE_LIMITS.maxRetries, PROBE_LIMITS.defaultRetries);

/** Ports Workers can reach over HTTPS. Any other explicit port is refused. */
const HTTPS_PORTS = new Set(["", "443", "2053", "2083", "2087", "2096", "8443"]);
/** Names that only mean something inside a private network. */
const PRIVATE_SUFFIXES = [".localhost", ".local", ".internal", ".intranet", ".lan", ".home", ".corp", ".home.arpa", ".localdomain"];

/**
 * Why the service will not call `url`, or undefined if it will. Guards against server-side
 * request forgery: https only, no credentials in the URL, no IP literal outside public unicast
 * space, no single-label or private-use host names, and only the ports Workers can reach.
 * Host names are judged as written; Cloudflare's network does not route Workers' fetches to
 * private addresses, so a public name that resolves to one is not reachable either.
 *
 * `allowLocal` (the ALLOW_LOCAL_PROBES setting, for local development only) also permits
 * http and https to loopback hosts (localhost, 127.0.0.1, [::1]) on any port.
 */
export function probeUrlProblem(url: string, allowLocal = false): string | undefined {
  if (typeof url !== "string" || url.length === 0) return "url must be a non-empty string";
  if (url.length > PROBE_LIMITS.url) return `url is longer than ${PROBE_LIMITS.url} characters`;
  if (textProblem(url) || /\s/.test(url)) return "url must be one line of visible characters";
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return "url is not a valid absolute URL";
  }
  if (u.username || u.password) return "url must not contain credentials";
  const host = u.hostname.toLowerCase();
  if (allowLocal && isLoopbackHost(host) && (u.protocol === "https:" || u.protocol === "http:")) return undefined;
  if (u.protocol !== "https:") return "url must use https";
  if (!HTTPS_PORTS.has(u.port)) return "url port must be 443, 2053, 2083, 2087, 2096 or 8443";
  if (host.startsWith("[")) return ipv6Problem(host.slice(1, -1));
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) return ipv4Problem(host);
  const name = host.endsWith(".") ? host.slice(0, -1) : host;
  if (name === "localhost" || PRIVATE_SUFFIXES.some((s) => name.endsWith(s))) return "url host is a local or private name";
  if (!name.includes(".")) return "url host must be a fully qualified domain name";
  return undefined;
}

/** `host` as URL.hostname gives it. */
export function isLoopbackHost(host: string): boolean {
  return host === "localhost" || host.endsWith(".localhost") || /^127\.\d+\.\d+\.\d+$/.test(host) || host === "[::1]";
}

/** IPv4 literals: only public unicast. The URL parser has already normalised forms like 0x7f.1 or 2130706433. */
function ipv4Problem(host: string): string | undefined {
  const [a, b, c] = host.split(".").map(Number);
  const blocked =
    a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0 && (c === 0 || c === 2)) ||
    (a === 198 && (b === 18 || b === 19)) ||
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113);
  return blocked ? "url host is a private, loopback or reserved address" : undefined;
}

/**
 * IPv6 literals: only global unicast (2000::/3), without the ranges that embed an IPv4 address or
 * are reserved for documentation (6to4 2002::/16, Teredo 2001::/32, 2001:db8::/32). Loopback,
 * unique-local, link-local, multicast, IPv4-mapped and NAT64 addresses all fall outside 2000::/3.
 */
function ipv6Problem(addr: string): string | undefined {
  const first = addr.split(":")[0] ?? "";
  const lead = parseInt(first || "0", 16);
  const global = first.length === 4 && lead >= 0x2000 && lead <= 0x3fff;
  if (!global) return "url host is a private, loopback or reserved address";
  const second = addr.split(":")[1] ?? "";
  if (first === "2002" || (first === "2001" && (second === "" || second === "0" || second === "db8"))) {
    return "url host is a private, loopback or reserved address";
  }
  return undefined;
}

/** A probe URL the service will call, or InputError("url"). */
export function checkProbeUrl(url: unknown, allowLocal = false): string {
  const problem = probeUrlProblem(url as string, allowLocal);
  if (problem) throw new InputError("url", `${problem}.`);
  return url as string;
}

/** The host of a probe URL, for results and the ledger. The rest of the URL is never shown to agents. */
export function probeHost(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return "invalid";
  }
}

// ---------------------------------------------------------------------------
// Matching
// ---------------------------------------------------------------------------

/** True if the probe with this prefix covers `key` (see ProbeSpec.prefix). */
export function probeCovers(prefix: string, key: string, opts: PathOptions = {}): boolean {
  if (isPathKey(prefix)) {
    if (!isPathKey(key)) return false;
    // Parsed with the workspace's path options, exactly as claims and fences parse keys
    // (canonicalPath: NFC, and case-folded in an insensitive workspace), so a probe and a
    // lease always agree about which paths they cover.
    const p = parsePathKey(prefix, opts);
    const k = parsePathKey(key, opts);
    // A stored key that does not parse is treated as covering every path, so it is probed too.
    return pathsOverlap(p.ok ? p.pattern : ALL_PATHS, k.ok ? k.pattern : ALL_PATHS);
  }
  return !isPathKey(key) && key.startsWith(prefix);
}

/** True if two probe prefixes name the same probe: equal, or the same path key under the workspace's options. */
export function sameProbePrefix(a: string, b: string, opts: PathOptions = {}): boolean {
  if (a === b) return true;
  return isPathKey(a) && isPathKey(b) && samePathKey(a, b, opts);
}

// ---------------------------------------------------------------------------
// Answers
// ---------------------------------------------------------------------------

/**
 * Reads a probe's answer body. It comes from outside the service, so it is parsed strictly:
 * a JSON object with the request's `probeId` and a boolean `free`. The optional `note` is made
 * visible (controls and invisible characters become spaces) and cut to 200 characters.
 */
export function readProbeAnswer(text: string, probeId: string): { ok: true; free: boolean; note?: string } | { ok: false } {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return { ok: false };
  }
  if (data === null || typeof data !== "object" || Array.isArray(data)) return { ok: false };
  const { probeId: id, free, note } = data as Record<string, unknown>;
  if (id !== probeId || typeof free !== "boolean") return { ok: false };
  if (note === undefined || note === null || typeof note !== "string" || note.trim() === "") return { ok: true, free };
  const clean = visibleText(note).trim();
  return { ok: true, free, note: clean.length > PROBE_LIMITS.note ? `${clean.slice(0, PROBE_LIMITS.note - 1)}…` : clean };
}

/**
 * Combines the outcomes of every probe configured for a key into one verdict. A configured probe
 * with no outcome for its current URL (added or changed while the takeover was checked) counts as
 * an error. Any `busy` makes the verdict busy; otherwise any error makes it an error; only all
 * `free` is free. Outcomes for probes no longer configured are ignored.
 */
export function combineProbeOutcomes(configured: ProbeSpec[], outcomes: ProbeOutcome[]): Extract<ProbeEvidence, { source: "server" }> {
  const checks = configured.map((spec): ProbeCheck => {
    const found = outcomes.find((o) => o.spec.prefix === spec.prefix && o.spec.url === spec.url);
    return found ? found.check : { prefix: spec.prefix, host: probeHost(spec.url), verdict: "error", latencyMs: 0, attempts: 0, error: "not_probed" };
  });
  const verdict: ProbeVerdict = checks.some((c) => c.verdict === "busy") ? "busy" : checks.some((c) => c.verdict === "error") ? "error" : "free";
  return { source: "server", verdict, latencyMs: Math.max(0, ...checks.map((c) => c.latencyMs)), checks };
}

/** A short ledger detail for a server probe verdict, from fields the service controls (never the note). */
export function describeServerProbe(evidence: Extract<ProbeEvidence, { source: "server" }>): string {
  const bad = evidence.checks.filter((c) => c.verdict === evidence.verdict);
  const which = bad.map((c) => (c.error ? `${c.prefix} ${c.error}${c.status ? ` ${c.status}` : ""}` : c.prefix)).join(", ");
  return `${evidence.verdict === "busy" ? "probe_busy" : "probe_failed"}: ${which}`;
}
