// Structured operational logs (docs/issues/075, docs/design.md "Monitoring"). One JSON object per line on
// console.log, so Workers Logs can filter on `type`. Two kinds:
//   security_event  a refusal or anomaly a security reviewer would want: every layer-2 tenant refusal, a run of
//                   webhook signature failures (docs/issues/076).
//   ops_event       a canary result, a verify result, a failed alert delivery, a merge check that keeps failing,
//                   a GitHub resync, an installation change (docs/issues/076).
// Fields are a closed set of scalars chosen by the caller from ids and counts the service itself made. A bearer
// token, a request body or agent-written text is never passed in (agent text is data and never logged here).

export type EventType = "security_event" | "ops_event";

export type SecurityEventName = "tenant_refused" | "github_signature_failures";
export type OpsEventName = "canary_result" | "canary_alert_failed" | "verify_result" | "merge_check_stuck" | "github_resync" | "github_installation";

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
