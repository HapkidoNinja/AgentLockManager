// Structured operational logs (docs/issues/075, docs/design.md "Monitoring"). One JSON object per line on
// console.log, so Workers Logs can filter on `type`. Two kinds:
//   security_event  a refusal or anomaly a security reviewer would want: every layer-2 tenant refusal, a run of
//                   webhook signature failures (docs/issues/076).
//   ops_event       a canary result, a verify result, a failed alert delivery, a merge check that keeps failing,
//                   a GitHub resync, an installation change (docs/issues/076), a tenant's webhook notice given up on (074).
// Fields are a closed set of scalars chosen by the caller from ids and counts the service itself made. A bearer
// token, a request body or agent-written text is never passed in (agent text is data and never logged here).
//
// Every other console.* call in src/ follows the same rule (docs/issues/079, docs/design.md "Logs"): a fixed message,
// then ids, counts and errorFields(err). Never err.message, which can quote a stored row, a URL or GitHub's reply.

export type EventType = "security_event" | "ops_event";

export type SecurityEventName = "tenant_refused" | "github_signature_failures";
export type OpsEventName = "canary_result" | "canary_alert_failed" | "verify_result" | "merge_check_stuck" | "github_resync" | "github_installation" | "tenant_webhook_failed";

/** Values an event may carry. Objects and arrays are refused at the type level, so a request cannot be dumped into a log. */
export type EventFields = Record<string, string | number | boolean | null | undefined>;

/** Longest string kept in a field, so a long value cannot flood a log line. */
const MAX_FIELD = 200;

export interface StructuredEvent {
  type: EventType;
  name: string;
  /** The service's own time. */
  ts: number;
  [field: string]: string | number | boolean | null | undefined;
}

export function buildEvent(type: EventType, name: string, fields: EventFields, now: number = Date.now()): StructuredEvent {
  const event: StructuredEvent = { type, name, ts: now };
  for (const [k, v] of Object.entries(fields)) {
    if (k === "type" || k === "name" || k === "ts" || v === undefined) continue;
    event[k] = typeof v === "string" && v.length > MAX_FIELD ? v.slice(0, MAX_FIELD) + "…" : v;
  }
  return event;
}

export function securityEvent(name: SecurityEventName, fields: EventFields, sink: (line: string) => void = defaultSink): void {
  sink(JSON.stringify(buildEvent("security_event", name, fields)));
}

export function opsEvent(name: OpsEventName, fields: EventFields, sink: (line: string) => void = defaultSink): void {
  sink(JSON.stringify(buildEvent("ops_event", name, fields)));
}

function defaultSink(line: string): void {
  console.log(line);
}

/** What a log line may say about an error: its class, a status or SQLite code, and where in our code it was thrown. */
export interface ErrorFields {
  error: string;
  status?: number;
  code?: string;
  at?: string;
}

/**
 * Describes an error without its message, which can hold customer data or a secret: a JSON error quotes the text it
 * could not parse, a fetch error the URL, a GitHub error the repository and GitHub's own words (docs/issues/079).
 * The stack frames are function names and positions in the bundle, never values.
 */
export function errorFields(err: unknown): ErrorFields {
  if (!(err instanceof Error)) return { error: typeof err };
  const fields: ErrorFields = { error: /^[A-Za-z]{1,40}$/.test(err.name) ? err.name : "Error" };
  const status = (err as { status?: unknown }).status;
  if (typeof status === "number") fields.status = status;
  const code = err.message.match(/\bSQLITE_[A-Z_]{1,40}\b/)?.[0];
  if (code) fields.code = code;
  const at = framesOf(err);
  if (at) fields.at = at;
  return fields;
}

/** The first three stack frames. A stack starts with the message, so it is cut off first; if it is not where expected, there are no frames. */
function framesOf(err: Error): string | undefined {
  const stack = typeof err.stack === "string" ? err.stack : "";
  const start = stack.indexOf(err.message);
  if (start < 0) return undefined;
  const frames = stack
    .slice(start + err.message.length)
    .split("\n")
    .map((l) => l.match(/^\s+at ([\w$.<> ]{0,80}?) ?\(?(?:[^()\s]*[\\/])?([\w$.-]{1,80}:\d+:\d+)\)?$/))
    .filter((m) => m !== null)
    .slice(0, 3)
    .map((m) => (m[1] ? `${m[1]} (${m[2]})` : m[2]));
  return frames.length ? frames.join(" < ").slice(0, MAX_FIELD) : undefined;
}
