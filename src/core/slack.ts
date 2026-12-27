// What a Slack channel is sent about waiting agents (docs/issues/144, docs/design.md "Delivery"), and where to.
//
// Agents write names, keys and purposes, so none of that text may become a mention, a link or formatting (invariant 9).
// It goes only into rich text `text` elements, which Slack shows as they are: there, a mention or a link is an element
// of its own, not something written in the text. The top-level `text`, which Slack does parse, is ours alone.
//
// No Cloudflare imports: unit tests run this in Node.

import { visibleText } from "./limits";
import { isLoopbackHost, probeUrlProblem } from "./probes";
import type { NoticeHolder, NoticeWaiter, WaitEnd, WaitNotice } from "./types";

export const SLACK_HOST = "hooks.slack.com";

/** Why this is not the URL of a Slack incoming webhook, or undefined. Loopback, any port, only with `allowLocal` (development and tests). */
export function slackUrlProblem(url: unknown, allowLocal = false): string | undefined {
  const problem = probeUrlProblem(url as string, allowLocal);
  if (problem) return problem;
  const { host, hostname } = new URL(url as string);
  if (host === SLACK_HOST || (allowLocal && isLoopbackHost(hostname))) return undefined;
  return `url must be a Slack incoming webhook, https://${SLACK_HOST}/...`;
}

export const SLACK_LIMITS = {
  /** Holders, and waiters, shown. A person decides from the first few, and the dashboard has the rest. */
  listed: 5,
  /** Characters shown of a name, and of a purpose or a key in a list. The key in the heading is never cut. */
  name: 64,
  text: 200,
} as const;

export type SlackText = { type: "text"; text: string; style?: { bold?: true; code?: true } };
export type SlackLink = { type: "link"; url: string; text: string };
type Inline = SlackText | SlackLink;
type Section = { type: "rich_text_section"; elements: Inline[] };
type List = { type: "rich_text_list"; style: "bullet"; elements: Section[] };

export interface SlackMessage {
  /** For notifications, and all that a phone's shows. Never holds text from outside. */
  text: string;
  blocks: { type: "rich_text"; elements: (Section | List)[] }[];
  unfurl_links: false;
  unfurl_media: false;
}

/** `workspace` is its name, when it is known. */
export function slackMessage(notice: WaitNotice, workspace?: string): SlackMessage {
  const place = workspace === undefined ? [] : [say(" in workspace "), ...quote(workspace)];
  const { text, elements } = notice.kind === "ping" ? ping(notice, place) : resolved(notice, place);
  if (notice.dashboardUrl) elements.push(section({ type: "link", url: notice.dashboardUrl, text: "Open the dashboard" }));
  return { text, blocks: [{ type: "rich_text", elements }], unfurl_links: false, unfurl_media: false };
}

type Parts = { text: string; elements: (Section | List)[] };

function ping(n: WaitNotice, place: Inline[]): Parts {
  const longest = lasted(Math.max(0, ...n.waiters.map((w) => w.waitedMs)));
  return {
    text: `Agent Lock Manager: an agent has waited ${longest} for something another agent holds.`,
    elements: [
      section(bold(`Waiting for ${longest}: `), ...quote(n.key), ...place),
      ...list("Held by", n.holders, n.moreHolders, (h) => holder(h, n)),
      ...list("Waiting", n.waiters, n.moreWaiters, (w) => [
        ...agent(w), say(` for ${lasted(w.waitedMs)}, last asked ${lasted(n.at - w.askedAt)} ago`), ...wanted(w, n), say("."), ...purpose(w.purpose),
      ]),
    ],
  };
}

function holder(h: NoticeHolder, n: WaitNotice): Inline[] {
  const heard = h.lastContactAt === undefined ? "never" : `${lasted(n.at - h.lastContactAt)} ago`;
  const contact = h.silent ? `It has gone silent (last heard from: ${heard}) and may be gone, but it keeps the lease until that ends.` : `Last heard from: ${heard}.`;
  const ends = Number.isFinite(h.leaseEndsAt) ? `ends in ${lasted(h.leaseEndsAt - n.at)} unless the agent is heard from` : "has no end";
  return [...agent(h), say(" holds "), ...quote(h.key, SLACK_LIMITS.text), say(`${h.mode === "shared" ? " (shared)" : ""}. The lease ${ends}. ${contact}`), ...purpose(h.purpose)];
}

const ENDED: Record<WaitEnd, string> = {
  granted: "got it",
  withdrawn: "stopped waiting",
  lapsed: "stopped asking",
  revoked: "was cut off (revoked, or the workspace was restored)",
};

function resolved(n: WaitNotice, place: Inline[]): Parts {
  return {
    text: "Agent Lock Manager: a long wait is over.",
    elements: [
      section(bold("No longer waited for: "), ...quote(n.key), ...place, say(`. This was open for ${lasted(n.at - n.openedAt)}.`)),
      ...list("Who waited", n.waiters, n.moreWaiters, (w) => [...agent(w), say(` ${w.ended ? ENDED[w.ended.how] : "stopped"} after ${lasted(w.waitedMs)}`), ...wanted(w, n), say(".")]),
    ],
  };
}

/** A heading and its bullets, or nothing: Slack refuses an empty list. */
function list<T>(title: string, items: T[], more: number, line: (item: T) => Inline[]): (Section | List)[] {
  if (items.length === 0) return [];
  const rest = more + Math.max(0, items.length - SLACK_LIMITS.listed);
  const lines = items.slice(0, SLACK_LIMITS.listed).map((item) => section(...line(item)));
  if (rest > 0) lines.push(section(say(`and ${rest} more`)));
  return [section(bold(title)), { type: "rich_text_list", style: "bullet", elements: lines }];
}

const section = (...elements: Inline[]): Section => ({ type: "rich_text_section", elements });
const say = (text: string): SlackText => ({ type: "text", text });
const bold = (text: string): SlackText => ({ type: "text", text, style: { bold: true } });

/** Text from outside, as data. This is the only way any gets into a message, apart from the admin's link. */
function quote(text: string, max = Infinity): SlackText[] {
  const chars = [...visibleText(text)];
  const shown: SlackText = { type: "text", text: chars.slice(0, max).join("") || " ", style: { code: true } }; // Slack refuses an empty text
  return chars.length > max ? [shown, say(" (cut short)")] : [shown];
}

/** The name is the agent's own and need not be unique, so the start of its id goes with it. */
function agent(a: { agentId: string; name?: string }): Inline[] {
  const id = quote([...a.agentId].slice(0, 8).join(""));
  return a.name === undefined ? [say("agent "), ...id] : [...quote(a.name, SLACK_LIMITS.name), say(" ("), ...id, say(")")];
}

const purpose = (text: string | undefined): Inline[] => (text === undefined ? [] : [say(" Purpose, in the agent's words: "), ...quote(text, SLACK_LIMITS.text)]);

/** What this agent asked for, where that is not what the heading says. */
const wanted = (w: NoticeWaiter, n: WaitNotice): Inline[] => (w.key === n.key ? [] : [say(", for "), ...quote(w.key, SLACK_LIMITS.text)]);

/** A duration to read at a glance: its two largest units. */
export function lasted(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s} s`;
  const min = Math.floor(s / 60);
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  const two = (a: string, b: number, unit: string) => (b > 0 ? `${a} ${b} ${unit}` : a);
  return h < 24 ? two(`${h} h`, min % 60, "min") : two(`${Math.floor(h / 24)} d`, h % 24, "h");
}
