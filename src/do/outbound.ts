// One guarded POST to an address a user configured: a takeover probe (docs/issues/016) or a tenant's security webhook
// (docs/issues/074). The caller checks the URL first (checkProbeUrl, probeUrlProblem in src/core/probes.ts) and decides
// what to retry. This file makes sure that whatever answers cannot redirect the request, hold it open or flood it.
//
// No Cloudflare imports: the unit tests run this file in Node with a fake fetch.

import { InputError, readBoundedBytes } from "../core/limits";

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface OutboundPost {
  headers: Record<string, string>;
  body: string;
  /** A hard deadline for the request and for reading the answer. */
  timeoutMs: number;
  /** Most of the answer to read. Absent: it is not read at all. */
  answerBytes?: number;
}

export type PostResult =
  | { ok: true; status: number; headers: Headers; text: string }
  | { ok: false; error: "timeout" | "network" | "redirect" | "http_status" | "too_large"; status?: number; /** The Retry-After header of an HTTP error, as sent. */ retryAfter?: string };

/** Sends it once. Redirects are never followed, and anything but a 2xx is a failure. Never throws. */
export async function postOnce(fetchFn: FetchLike, url: string, post: OutboundPost): Promise<PostResult> {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, post.timeoutMs);
  // The deadline stands whether or not the runtime aborts the request or the body stream.
  const deadline = new Promise<never>((_, reject) => controller.signal.addEventListener("abort", () => reject(new Error("timeout")), { once: true }));
  deadline.catch(() => {}); // it may fire when nothing is waiting any more
  try {
    let res: Response;
    try {
      const sent = fetchFn(url, { method: "POST", headers: post.headers, body: post.body, redirect: "manual", signal: controller.signal });
      sent.catch(() => {}); // settled by the race below; never an unhandled rejection
      res = await Promise.race([sent, deadline]);
    } catch {
      return { ok: false, error: timedOut ? "timeout" : "network" };
    }
    const status = res.status;
    const fine = status >= 200 && status < 300;
    if (!fine || post.answerBytes === undefined) {
      void res.body?.cancel().catch(() => {});
      if (fine) return { ok: true, status, headers: res.headers, text: "" };
      if (status >= 300 && status < 400) return { ok: false, error: "redirect", status };
      const retryAfter = res.headers.get("retry-after");
      return { ok: false, error: "http_status", status, ...(retryAfter !== null ? { retryAfter } : {}) };
    }
    try {
      const read = readBoundedBytes(res, post.answerBytes);
      read.catch(() => {});
      return { ok: true, status, headers: res.headers, text: new TextDecoder().decode(await Promise.race([read, deadline])) };
    } catch (err) {
      if (timedOut) void res.body?.cancel().catch(() => {});
      if (err instanceof InputError && err.code === "payload_too_large") return { ok: false, error: "too_large", status };
      return { ok: false, error: timedOut ? "timeout" : "network", status };
    }
  } finally {
    clearTimeout(timer);
  }
}
