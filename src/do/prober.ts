// Calls probe webhooks for a takeover (docs/issues/016). I/O only: which probes to call, what a
// URL may be and what an answer means are decided in src/core (probes.ts, engine.ts); this file
// sends the signed request and reports what came back.
//
// - Each attempt has a hard deadline (the probe's timeoutMs) covering the request and reading the
//   answer. Timeouts, network errors, 429 and 5xx are retried up to the probe's `retries`, with a
//   short backoff. Other answers are final.
// - Redirects are never followed, and the answer is read up to 4 KiB.
// - The answer must be signed with the workspace's probe secret and echo the request's probeId.
// - The secret and signatures are never logged. Logs carry only the lease and probe ids and the error (docs/issues/079).
//
// No Cloudflare imports: the unit tests run this file in Node with a fake fetch.

import { InputError, readBoundedBytes } from "../core/limits";
import { PROBE_HEADERS, PROBE_PROTOCOL_VERSION, signProbeRequest, verifyProbeAnswer, type ProbeRequestBody } from "../core/probe-protocol";
import { PROBE_LIMITS, probeHost, probeUrlProblem, readProbeAnswer, type ProbeCheck, type ProbeErrorCode, type ProbeOutcome, type ProbeSpec } from "../core/probes";
import type { Lease } from "../core/types";

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface ProberOptions {
  /** ALLOW_LOCAL_PROBES: loopback probe URLs are allowed (local development only). */
  allowLocal: boolean;
  /** Defaults to the global fetch, looked up at call time. */
  fetch?: FetchLike;
  now?: () => number;
  newId?: () => string;
  sleep?: (ms: number) => Promise<void>;
}

/** What a takeover's probes are asked about. */
export interface ProbeSubject {
  lease: Lease;
  taker: string;
}

/** Calls every probe in parallel and returns their outcomes, in the same order. Never throws. */
export async function runProbes(probes: ProbeSpec[], secret: string | undefined, subject: ProbeSubject, options: ProberOptions): Promise<ProbeOutcome[]> {
  return Promise.all(
    probes.map(async (spec) => ({ spec: { prefix: spec.prefix, url: spec.url }, check: await callProbe(spec, secret, subject, options) })),
  );
}

/** Calls one probe, with its timeout and retries. Never throws: every failure is a ProbeCheck with an error. */
export async function callProbe(spec: ProbeSpec, secret: string | undefined, subject: ProbeSubject, options: ProberOptions): Promise<ProbeCheck> {
  const now = options.now ?? Date.now;
  const fetchFn: FetchLike = options.fetch ?? ((input, init) => fetch(input, init));
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const base = { prefix: spec.prefix, host: probeHost(spec.url) };
  const probeId = options.newId?.() ?? crypto.randomUUID();
  const fail = (error: ProbeErrorCode, attempts: number, latencyMs: number, status?: number): ProbeCheck => {
    console.warn("probe: no usable answer", { leaseId: subject.lease.id, probeId, error, status, attempts });
    return { ...base, verdict: "error", latencyMs, attempts, error, ...(status !== undefined ? { status } : {}) };
  };

  // Checked again at call time: the rules or ALLOW_LOCAL_PROBES may have changed since it was defined.
  if (probeUrlProblem(spec.url, options.allowLocal)) return fail("blocked_url", 0, 0);
  if (!secret) return fail("no_secret", 0, 0);

  const { lease, taker } = subject;
  const request: ProbeRequestBody = {
    version: PROBE_PROTOCOL_VERSION,
    probeId,
    prefix: spec.prefix,
    key: lease.key,
    leaseId: lease.id,
    holder: lease.agentId,
    taker,
    fencingToken: lease.fencingToken,
    heartbeatAt: lease.heartbeatAt,
    requestedAt: now(),
  };
  const body = JSON.stringify(request);
  const timestamp = String(request.requestedAt);
  const headers = {
    "content-type": "application/json",
    "user-agent": "agent-lock-manager-probe/1",
    [PROBE_HEADERS.id]: probeId,
    [PROBE_HEADERS.timestamp]: timestamp,
    [PROBE_HEADERS.signature]: await signProbeRequest(secret, timestamp, body),
  };

  const started = now();
  const attempts = 1 + spec.retries;
  let last: { error: ProbeErrorCode; status?: number } = { error: "network" };
  for (let attempt = 1; attempt <= attempts; attempt++) {
    if (attempt > 1) await sleep(PROBE_LIMITS.retryDelayMs * 2 ** (attempt - 2));
    const outcome = await attemptOnce(fetchFn, spec, headers, body, secret, probeId);
    if (outcome.kind === "answer") {
      return { ...base, verdict: outcome.free ? "free" : "busy", latencyMs: now() - started, attempts: attempt, status: outcome.status, ...(outcome.note ? { note: outcome.note } : {}) };
    }
    last = outcome;
    if (!outcome.retry) return fail(outcome.error, attempt, now() - started, outcome.status);
  }
  return fail(last.error, attempts, now() - started, last.status);
}

type Attempt =
  | { kind: "answer"; free: boolean; note?: string; status: number }
  | { kind: "error"; error: ProbeErrorCode; status?: number; retry: boolean };

async function attemptOnce(fetchFn: FetchLike, spec: ProbeSpec, headers: Record<string, string>, body: string, secret: string, probeId: string): Promise<Attempt> {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, spec.timeoutMs);
  try {
    let res: Response;
    try {
      res = await fetchFn(spec.url, { method: "POST", headers, body, redirect: "manual", signal: controller.signal });
    } catch {
      return { kind: "error", error: timedOut ? "timeout" : "network", retry: true };
    }
    const status = res.status;
    if (status >= 300 && status < 400) {
      await res.body?.cancel().catch(() => {});
      return { kind: "error", error: "redirect", status, retry: false };
    }
    if (status < 200 || status >= 300) {
      await res.body?.cancel().catch(() => {});
      return { kind: "error", error: "http_status", status, retry: status === 429 || status >= 500 };
    }
    let text: string;
    try {
      // The deadline covers reading the answer too, whether or not the runtime aborts the body stream.
      const deadline = new Promise<never>((_, reject) => {
        if (controller.signal.aborted) reject(new Error("timeout"));
        controller.signal.addEventListener("abort", () => reject(new Error("timeout")), { once: true });
      });
      const read = readBoundedBytes(res, PROBE_LIMITS.answerBytes);
      read.catch(() => {}); // settled by the race below; never an unhandled rejection
      text = new TextDecoder().decode(await Promise.race([read, deadline]));
    } catch (err) {
      if (timedOut) await res.body?.cancel().catch(() => {});
      if (err instanceof InputError && err.code === "payload_too_large") return { kind: "error", error: "too_large", status, retry: false };
      return { kind: "error", error: timedOut ? "timeout" : "network", status, retry: true };
    }
    if (!(await verifyProbeAnswer(secret, text, res.headers.get(PROBE_HEADERS.signature)))) return { kind: "error", error: "bad_signature", status, retry: false };
    const answer = readProbeAnswer(text, probeId);
    if (!answer.ok) return { kind: "error", error: "bad_response", status, retry: false };
    return { kind: "answer", free: answer.free, note: answer.note, status };
  } finally {
    clearTimeout(timer);
  }
}
