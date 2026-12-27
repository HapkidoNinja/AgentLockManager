// Sends one message about waiting agents to a Slack incoming webhook (docs/issues/144). I/O only: the text and the rule for
// the URL are in src/core/slack.ts. The URL is a secret, so nothing here logs it, and Slack's answer is not read.
//
// No Cloudflare imports: the unit tests run this file in Node.

import { slackMessage, slackUrlProblem } from "../core/slack";
import type { NoticeSender } from "./notices";
import { postOnce } from "./outbound";

export const sendSlack: NoticeSender = async ({ notice, address }, { allowLocal, workspace, timeoutMs, fetch: fetchFn }) => {
  // Checked again at each attempt: the rule or ALLOW_LOCAL_PROBES may have changed since the address was set.
  if (slackUrlProblem(address.url, allowLocal)) return { ok: false, error: "blocked_url", retry: false };
  const result = await postOnce(fetchFn, address.url, {
    headers: { "content-type": "application/json; charset=utf-8", "user-agent": "agent-lock-manager-notice/1" },
    body: JSON.stringify(slackMessage(notice, workspace)),
    timeoutMs,
  });
  if (result.ok) return { ok: true };
  const { status } = result;
  const error = result.error === "too_large" ? "network" : result.error; // no answer is read, so it cannot be
  // Another 4xx means that the webhook is gone or refuses the message, so the same again would fail too.
  const retry = error === "timeout" || error === "network" || (error === "http_status" && (status === 429 || status! >= 500));
  const retryAfterMs = retry ? pauseOf(result.retryAfter) : undefined;
  return { ok: false, error, ...(status !== undefined ? { status } : {}), retry, ...(retryAfterMs !== undefined ? { retryAfterMs } : {}) };
};

/** Retry-After in seconds, as Slack sends it. A date is ignored: only the service's clock counts (invariant 6). The engine bounds it. */
function pauseOf(header: string | undefined): number | undefined {
  return header !== undefined && /^\d{1,12}$/.test(header) ? Number(header) * 1000 : undefined;
}
