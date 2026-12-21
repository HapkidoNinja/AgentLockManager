// The demo's probe endpoint (docs/demo.md, beat 5 part 3; docs/issues/016).
//
// A real probe checks the resource itself: is a migration process running, is the deploy slot's
// pipeline idle, are there uncommitted changes. The demo's probe answers from a switch the
// presenter flips (`alm-demo probe busy` / `alm-demo probe free`), so the audience can watch the
// service refuse a takeover that the client swears is safe.
//
// Pure: no Node or Cloudflare imports, so the unit tests and the runtime tests call it directly.
// alm-demo.ts serves it over node:http. The protocol helpers are the service's own
// (src/core/probe-protocol.ts), which imports nothing and runs in Node as is.

import { PROBE_HEADERS, probeAnswer, verifyProbeRequest, type ProbeRequestBody } from "../../src/core/probe-protocol.ts";

export interface DemoProbeReply {
  status: number;
  headers: Record<string, string>;
  body: string;
  /** One line for the probe window, without the secret or any signature. */
  log: string;
}

/**
 * Answers one probe request. Refuses (401) a request that is not signed with the workspace's
 * probe secret or is more than 5 minutes old, and (400) one it cannot read. Otherwise answers
 * `free: !busy`, signed.
 */
export async function answerDemoProbe(input: {
  secret: string;
  busy: boolean;
  headers: Record<string, string | undefined>;
  body: string;
  now?: number;
}): Promise<DemoProbeReply> {
  const header = (name: string) => input.headers[name] ?? input.headers[name.toLowerCase()];
  const signed = await verifyProbeRequest(input.secret, { timestamp: header(PROBE_HEADERS.timestamp), signature: header(PROBE_HEADERS.signature), body: input.body }, input.now);
  if (!signed) return { status: 401, headers: { "content-type": "text/plain" }, body: "bad signature", log: "refused a request with a bad or stale signature" };
  let request: ProbeRequestBody;
  try {
    request = JSON.parse(input.body) as ProbeRequestBody;
    if (typeof request.probeId !== "string" || typeof request.key !== "string") throw new Error("shape");
  } catch {
    return { status: 400, headers: { "content-type": "text/plain" }, body: "bad request", log: "refused a request it could not read" };
  }
  const note = input.busy ? "demo probe: switched to busy (alm-demo probe busy)" : "demo probe: nothing is using it (alm-demo probe free)";
  const answer = await probeAnswer(input.secret, request.probeId, !input.busy, note);
  return {
    status: 200,
    headers: answer.headers,
    body: answer.body,
    log: `${request.key} (lease ${request.leaseId}, holder ${request.holder}, asked for ${request.taker}): ${input.busy ? "busy" : "free"}`,
  };
}
