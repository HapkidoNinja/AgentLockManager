// Input limits, text validation and rate limits (docs/issues/011).
//
// Agents read each other's keys, names, purposes and notes, so every one of those is a
// channel from one agent into another agent's context. The rules for what such text may
// look like live here, in one place. The engine applies them before any transaction, so
// nothing that fails them reaches storage or the ledger. Adapters (the Durable Object,
// MCP, the dashboard) only enforce the body cap and the rate limits, using these values.
//
// Runtime-agnostic: no Cloudflare imports, so the unit tests run this file in Node.

import type { LeaseMode } from "./types";

/** Upper bounds on every piece of client-supplied input. Lengths are in UTF-16 code units. */
export const LIMITS = {
  /** Largest request body the API or the MCP endpoint reads. */
  bodyBytes: 64 * 1024,
  /**
   * Largest GitHub webhook body the merge check reads (docs/issues/007). Pull request payloads
   * carry the description (up to 65,536 characters) and repository objects, so they need more
   * than an API request; they are authenticated by signature before they are parsed.
   */
  webhookBytes: 1024 * 1024,
  /** Resource keys, including `path:` keys. */
  key: 1024,
  /** Agent names. */
  name: 128,
  /** Lease purposes. */
  purpose: 512,
  /** Resource descriptions. */
  description: 512,
  /** Token labels. */
  label: 128,
  /** Agent metadata: entries, key length and value length. */
  metaEntries: 16,
  metaKey: 64,
  metaValue: 256,
  /** Idempotency nonces. */
  nonce: 200,
  /** Ids the service issued (agents, tokens, leases). */
  id: 128,
  /** Ledger `detail` is clamped to this length when written. */
  detail: 1024,
  /** Lease TTL bounds, in milliseconds. */
  minTtlMs: 1_000,
  maxTtlMs: 7 * 24 * 60 * 60_000,
} as const;

export type InputErrorCode = "invalid_input" | "payload_too_large";

/** Thrown for input that breaks a limit. Adapters map it to 400 (or 413 for the body cap). */
export class InputError extends Error {
  constructor(
    readonly field: string,
    message: string,
    readonly code: InputErrorCode = "invalid_input",
  ) {
    super(message);
    this.name = "InputError";
  }
}

// C0 and C1 controls (tab and newline included), DEL, and the Unicode line and paragraph separators.
const CONTROL = "\\u0000-\\u001F\\u007F-\\u009F\\u2028\\u2029";
// Characters that people do not see, which can hide text or make it read differently from what it is (issue 156): what
// Unicode says to show as nothing (zero-width characters, most bidi controls, tags, variation selectors), and the other
// format controls. The exceptions are signs that show, such as the Arabic number sign.
const HIDDEN = "[\\p{Default_Ignorable_Code_Point}\\p{Cf}]--[\\u0600-\\u0605\\u06DD\\u070F\\u0890\\u0891\\u08E2\\u{110BD}\\u{110CD}]";
const SURROGATE = "\\uD800-\\uDFFF"; // with the `v` flag, only an unpaired one
/** One refused character, or a black flag with the tags after it, which `isEmoji` looks at as a whole. */
const SUSPECT = `\\u{1F3F4}[\\u{E0020}-\\u{E007F}]+|[${CONTROL}${SURROGATE}[${HIDDEN}]]`;
const ANY_SUSPECT = new RegExp(SUSPECT, "gv");
const IS_CONTROL = new RegExp(`^[${CONTROL}]$`, "v");
const IS_SURROGATE = new RegExp(`^[${SURROGATE}]$`, "v");
// Unicode's own lists. The one of joined emoji is left out: joiners are refused (issue 162).
const EMOJI = new RegExp("^[\\p{Basic_Emoji}\\p{Emoji_Keycap_Sequence}\\p{RGI_Emoji_Tag_Sequence}]$", "v");
const META_KEY = /^[A-Za-z0-9._:-]+$/;

/** Whether a suspect at `at` is the unseen part of an ordinary emoji, such as the U+FE0F of a red heart or of a keycap. */
function isEmoji(suspect: string, at: number, text: string): boolean {
  if (suspect.startsWith("\u{1F3F4}")) return EMOJI.test(suspect);
  if (suspect !== "\uFE0F" || at === 0) return false;
  const pair = /[\uDC00-\uDFFF]/.test(text[at - 1]) && at > 1 ? 2 : 1;
  const before = text.slice(at - pair, at + 1);
  return EMOJI.test(before) || EMOJI.test(before + (text[at + 1] ?? ""));
}

/** `text` with every character that textProblem refuses replaced. */
function replaceRefused(text: string, by: (char: string) => string): string {
  return text.replace(ANY_SUSPECT, (suspect, at: number) => {
    if (isEmoji(suspect, at, text)) return suspect;
    const [first, ...tags] = suspect;
    return tags.length > 0 ? first + tags.map(by).join("") : by(suspect);
  });
}

const codePoint = (char: string): string => `U+${char.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}`;

/**
 * Why a string is not acceptable coordination text, or undefined if it is. All agent text is one line of visible
 * characters: no controls, nothing that people do not see except inside an ordinary emoji, valid UTF-16.
 */
export function textProblem(value: string): string | undefined {
  for (const m of value.matchAll(ANY_SUSPECT)) {
    if (isEmoji(m[0], m.index, value)) continue;
    const char = [...m[0]].at(m[0].startsWith("\u{1F3F4}") ? 1 : 0)!;
    if (IS_CONTROL.test(char)) return `control characters are not allowed (${codePoint(char)})`;
    if (IS_SURROGATE.test(char)) return "invalid Unicode (unpaired surrogate)";
    return `invisible or direction-changing characters are not allowed (${codePoint(char)})`;
  }
  return undefined;
}

/** Whether nothing of `text` can be seen: only spaces, the empty braille cell, or characters that textProblem refuses. */
export const isBlank = (text: string): boolean => /^[\s\u2800]*$/.test(visibleText(text));

interface TextRule {
  max: number;
  /** Refuse leading or trailing whitespace, so two values cannot differ only by it, and a value that shows as a blank. */
  trimmed?: boolean;
}

function checkString(field: string, value: unknown, rule: TextRule): string {
  if (typeof value !== "string") throw new InputError(field, `${field} must be a string.`);
  if (value.length === 0) throw new InputError(field, `${field} must not be empty.`);
  if (value.length > rule.max) throw new InputError(field, `${field} is longer than ${rule.max} characters.`);
  const problem = textProblem(value);
  if (problem) throw new InputError(field, `${field}: ${problem}.`);
  if (rule.trimmed && value.trim() !== value) throw new InputError(field, `${field} must not start or end with whitespace.`);
  if (rule.trimmed && isBlank(value)) throw new InputError(field, `${field} must have a character that people can see.`);
  return value;
}

/** An optional free-text field: undefined (or null) stays undefined; anything else must be valid text. */
function optionalText(field: string, value: unknown, max: number): string | undefined {
  if (value === undefined || value === null) return undefined;
  return checkString(field, value, { max });
}

export const checkKey = (key: unknown): string => checkString("key", key, { max: LIMITS.key, trimmed: true });
export const checkName = (name: unknown): string => checkString("name", name, { max: LIMITS.name, trimmed: true });
export const checkPurpose = (v: unknown) => optionalText("purpose", v, LIMITS.purpose);
export const checkDescription = (v: unknown) => optionalText("description", v, LIMITS.description);
export const checkLabel = (v: unknown) => optionalText("label", v, LIMITS.label);
export const checkNonce = (v: unknown): string => checkString("nonce", v, { max: LIMITS.nonce });
/** An escalation's reason (issue 017): required, one line, as long as a purpose. Stored as the lease's purpose. */
export const checkReason = (v: unknown): string => {
  if (v === undefined || v === null) throw new InputError("reason", "reason is required: say what destructive operation needs the workspace.");
  return checkString("reason", v, { max: LIMITS.purpose, trimmed: true });
};
/** Something shaped like one of the service's own secrets: its prefix and a long random part (mintToken makes 43 characters). */
const SECRET_SHAPE = /alm(?:t|enroll|recover|probe|grant|hook)?_[A-Za-z0-9_-]{32,}/;
/**
 * Why the operator does something to a tenant (issue 074): required on every such call, one line. The tenant reads it
 * in its events and its security webhook, so text that holds one of the service's secrets is refused.
 */
export const checkOperatorReason = (v: unknown): string => {
  if (v === undefined || v === null || (typeof v === "string" && v.trim() === "")) {
    throw new InputError("reason", 'reason is required: add "reason" to the JSON body and say why. The tenant sees it.');
  }
  const reason = checkString("reason", typeof v === "string" ? v.trim() : v, { max: LIMITS.purpose });
  if (SECRET_SHAPE.test(reason)) throw new InputError("reason", "reason seems to hold a token or code. The tenant sees it, so leave secrets out.");
  return reason;
};
/** A gate result's note (issue 018), such as a CI run link. One line, like a description. */
export const checkGateDetail = (v: unknown) => optionalText("detail", v, LIMITS.description);
/** A full git commit SHA: 40 hex digits (SHA-1) or 64 (SHA-256). Returned lowercase. */
export function checkSha(v: unknown): string {
  if (typeof v !== "string" || !/^(?:[0-9a-fA-F]{40}|[0-9a-fA-F]{64})$/.test(v)) {
    throw new InputError("sha", "sha must be a full commit SHA (40 or 64 hex digits).");
  }
  return v.toLowerCase();
}
/** An id the service issued (agent, token or lease). */
export const checkId = (field: string, v: unknown): string => checkString(field, v, { max: LIMITS.id, trimmed: true });

export function checkMeta(meta: unknown): Record<string, string> | undefined {
  if (meta === undefined || meta === null) return undefined;
  if (typeof meta !== "object" || Array.isArray(meta)) throw new InputError("meta", "meta must be an object of strings.");
  const entries = Object.entries(meta as Record<string, unknown>);
  if (entries.length > LIMITS.metaEntries) throw new InputError("meta", `meta has more than ${LIMITS.metaEntries} entries.`);
  const out: Record<string, string> = {};
  for (const [k, v] of entries) {
    if (k.length === 0 || k.length > LIMITS.metaKey || !META_KEY.test(k)) {
      throw new InputError("meta", `meta keys are 1-${LIMITS.metaKey} characters of A-Z a-z 0-9 . _ : -`);
    }
    out[k] = checkString(`meta.${k}`, v, { max: LIMITS.metaValue });
  }
  return out;
}

export function checkMode(mode: unknown): LeaseMode | undefined {
  if (mode === undefined || mode === null) return undefined;
  if (mode !== "exclusive" && mode !== "shared") throw new InputError("mode", "mode must be 'exclusive' or 'shared'.");
  return mode;
}

export function checkModes(modes: unknown): LeaseMode[] | undefined {
  if (modes === undefined || modes === null) return undefined;
  if (!Array.isArray(modes) || modes.length === 0 || modes.length > 2) {
    throw new InputError("modes", "modes must be a non-empty list of 'exclusive' and 'shared'.");
  }
  return [...new Set(modes.map((m) => checkMode(m)!))];
}

export function checkTtl(ttlMs: unknown): number | undefined {
  if (ttlMs === undefined || ttlMs === null) return undefined;
  if (typeof ttlMs !== "number" || !Number.isInteger(ttlMs) || ttlMs < LIMITS.minTtlMs || ttlMs > LIMITS.maxTtlMs) {
    throw new InputError("ttlMs", `ttlMs must be a whole number of milliseconds from ${LIMITS.minTtlMs} to ${LIMITS.maxTtlMs}.`);
  }
  return ttlMs;
}

/** An ETA is the client's estimate, shown to waiters; it never decides liveness. */
export function checkEta(etaAt: unknown): number | undefined {
  if (etaAt === undefined || etaAt === null) return undefined;
  if (typeof etaAt !== "number" || !Number.isFinite(etaAt) || etaAt < 0) {
    throw new InputError("etaAt", "etaAt must be a non-negative number of milliseconds since the epoch.");
  }
  return etaAt;
}

export function checkRank(rank: unknown): number {
  if (typeof rank !== "number" || !Number.isFinite(rank)) throw new InputError("rank", "rank must be a finite number.");
  return rank;
}

/**
 * Makes a ledger detail safe to store and show (`visibleDetail`), and cuts it to `LIMITS.detail`. Inputs are validated
 * before they get here, so this only matters for text the service composes from older, unvalidated values.
 */
export function clampDetail(detail: string | undefined): string | undefined {
  if (detail === undefined) return undefined;
  const clean = visibleDetail(detail);
  return clean.length > LIMITS.detail ? `${clean.slice(0, LIMITS.detail - 1)}…` : clean;
}

/** Free text, with every character textProblem refuses replaced by a space: for showing text from outside, such as GitHub's. */
export const visibleText = (text: string): string => replaceRefused(text, () => " ");

/** A ledger detail can name a key, so what is hidden in it is marked, not only taken out: no key then reads as another one. */
export const visibleDetail = (text: string): string => replaceRefused(text, (c) => (IS_CONTROL.test(c) ? " " : "\0")).replace(/\0+/g, "<hidden>");

/**
 * A key or a file name for people to read, with each refused character as its code, such as `<U+00AD>`. A key is never
 * cleaned: it would read as another one. Say next to it that codes are shown (`!== key`): a key can hold such text itself.
 */
export const markedKey = (key: string): string => replaceRefused(key, (c) => `<${codePoint(c)}>`);

/** JSON in which nothing is hidden: the characters textProblem refuses are escaped, so every value stays exactly the same. */
export function visibleJson(value: unknown): string {
  const escape = (c: string) => Array.from({ length: c.length }, (_, i) => `\\u${c.charCodeAt(i).toString(16).padStart(4, "0")}`).join("");
  return replaceRefused(JSON.stringify(value), escape);
}

/** The first `max` characters of `text`, or fewer: an emoji made of several is not cut in two. */
export function cutText(text: string, max: number): string {
  const chars = [...text];
  if (chars.length <= max) return text;
  let end = max;
  while (end > 0 && /^[\uFE0F\u20E3\u{E0020}-\u{E007F}\p{Emoji_Modifier}]$/u.test(chars[end])) end--;
  return chars.slice(0, end || max).join("");
}

/**
 * Reads a request body up to `max` bytes, or throws InputError("payload_too_large").
 * Checks Content-Length first, then counts bytes as they stream, so a body without a
 * length header is cut off too.
 */
export async function readBoundedText(request: Request, max: number = LIMITS.bodyBytes): Promise<string> {
  return new TextDecoder().decode(await readBoundedBytes(request, max));
}

/**
 * readBoundedText's bytes, undecoded: for a body that is verified byte for byte, such as a signed
 * webhook. Works on a Response too (a probe's answer, docs/issues/016).
 */
export async function readBoundedBytes(request: Pick<Request, "headers" | "body">, max: number = LIMITS.bodyBytes): Promise<Uint8Array> {
  const tooLarge = () => new InputError("body", `The request body is larger than ${max} bytes.`, "payload_too_large");
  const declared = Number(request.headers.get("content-length") ?? NaN);
  if (Number.isFinite(declared) && declared > max) throw tooLarge();
  if (!request.body) return new Uint8Array(0);
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => {});
      throw tooLarge();
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const c of chunks) {
    bytes.set(c, offset);
    offset += c.byteLength;
  }
  return bytes;
}

// ---------------------------------------------------------------------------
// Rate limits
// ---------------------------------------------------------------------------

/** A token bucket: up to `burst` requests at once, refilled at `perSecond`. */
export interface RateRule {
  burst: number;
  perSecond: number;
}

export interface RateLimits {
  /** Per credential: each workspace token, the operator secret, or open mode as one caller. */
  perToken: RateRule;
  /** Per workspace: every authenticated request to it, whoever sends it. */
  perWorkspace: RateRule;
}

/**
 * Generous enough for normal work (a heartbeat a minute, a claim per file) and for a
 * dashboard; tight enough that one runaway agent cannot flood a workspace with claims.
 */
export const DEFAULT_RATE_LIMITS: RateLimits = {
  perToken: { burst: 120, perSecond: 10 },
  perWorkspace: { burst: 1200, perSecond: 100 },
};

export type RateDecision = { ok: true } | { ok: false; scope: "token" | "workspace"; retryAfterMs: number };

interface Bucket {
  level: number;
  at: number;
}

/**
 * Token-bucket rate limiter for one workspace. It lives in that workspace's Durable Object,
 * which serializes every request, so its counts are exact for as long as the object is in
 * memory. Like the dashboard, it is a guard, not a safety property: after an eviction the
 * buckets start full again.
 */
export class RateLimiter {
  private readonly buckets = new Map<string, Bucket>();
  private workspace: Bucket | undefined;

  constructor(
    readonly limits: RateLimits = DEFAULT_RATE_LIMITS,
    private readonly now: () => number = Date.now,
    /** Most credentials tracked at once. The least recently seen are forgotten first. */
    private readonly maxTracked = 10_000,
  ) {}

  /** Charges one request to `caller` and to the workspace. If either is empty, neither is charged. */
  take(caller: string): RateDecision {
    const t = this.now();
    const mine = this.refill(this.buckets.get(caller), this.limits.perToken, t);
    const all = this.refill(this.workspace, this.limits.perWorkspace, t);
    if (mine.level < 1) return { ok: false, scope: "token", retryAfterMs: waitFor(mine, this.limits.perToken) };
    if (all.level < 1) return { ok: false, scope: "workspace", retryAfterMs: waitFor(all, this.limits.perWorkspace) };
    mine.level -= 1;
    all.level -= 1;
    this.workspace = all;
    this.buckets.delete(caller); // re-insert so Map order is least recently seen first
    this.buckets.set(caller, mine);
    while (this.buckets.size > this.maxTracked) this.buckets.delete(this.buckets.keys().next().value!);
    return { ok: true };
  }

  private refill(b: Bucket | undefined, rule: RateRule, t: number): Bucket {
    if (!b) return { level: rule.burst, at: t };
    const elapsed = Math.max(0, t - b.at) / 1000;
    return { level: Math.min(rule.burst, b.level + elapsed * rule.perSecond), at: t };
  }
}

function waitFor(b: Bucket, rule: RateRule): number {
  return Math.max(1, Math.ceil(((1 - b.level) / rule.perSecond) * 1000));
}
