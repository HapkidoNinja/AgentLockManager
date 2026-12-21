// When a run of webhook signature failures is worth an alert (docs/issues/076). Pure, for tests: the tenant
// registry keeps the state, because Worker isolates come and go and each sees only some deliveries.

/** More failures than this within an hour fire an alert, at most once an hour. */
export const MAX_SIGNATURE_FAILURES_PER_HOUR = 10;
export const HOUR_MS = 60 * 60 * 1000;

export interface SignatureFailures {
  /** When the latest failures happened: only as many as the rule needs. */
  times: number[];
  /** When the last alert went out. */
  alertedAt?: number;
}

/** Adds a failure. `alert` is true when the last hour holds more than the limit and no alert went out in it. */
export function addSignatureFailure(state: SignatureFailures | undefined, now: number): { state: SignatureFailures; alert: boolean } {
  const times = [...(state?.times ?? []), now].filter((t) => now - t < HOUR_MS).slice(-(MAX_SIGNATURE_FAILURES_PER_HOUR + 1));
  const quiet = state?.alertedAt !== undefined && now - state.alertedAt < HOUR_MS;
  return { state: { times, ...(quiet ? { alertedAt: state!.alertedAt } : {}) }, alert: times.length > MAX_SIGNATURE_FAILURES_PER_HOUR && !quiet };
}
