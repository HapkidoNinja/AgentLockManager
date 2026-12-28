// What a Slack channel is sent about waiting agents (docs/issues/144, docs/design.md "Delivery"), and where to.
//
// Agents write names, keys and purposes, so none of that text may become a mention, a link or formatting (invariant 9).
// It goes only into rich text `text` elements, which Slack shows as they are: there, a mention or a link is an element
// of its own, not something written in the text. The top-level `text`, which Slack does parse, is ours alone.
//
// No Cloudflare imports: unit tests run this in Node.

import { visibleText } from "./limits";
import { isLoopbackHost, probeUrlProblem } from "./probes";
import type { NoticeHolder, NoticeWaiter, WaitNotice } from "./types";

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
  /** Characters shown of a name, and of a purpose or a further key. The key in the first line is never cut. */
  name: 64,
  text: 200,
} as const;

export type SlackText = { type: "text"; text: string; style?: { bold?: true; code?: true } };
export type SlackLink = { type: "link"; url: string; text: string };
type Inline = SlackText | SlackLink;
type Section = { type: "rich_text_section"; elements: Inline[] };
/** Small print. Slack does not parse a `plain_text`. */
type Context = { type: "context"; elements: { type: "plain_text"; text: string; emoji: false }[] };

export interface SlackMessage {
  /** For notifications, and all that a phone's shows. Never holds text from outside. */
  text: string;
  blocks: ({ type: "rich_text"; elements: Section[] } | Context)[];
  unfurl_links: false;
  unfurl_media: false;
}

/** `workspace` is its name, when it is known. */
export function slackMessage(notice: WaitNotice, workspace?: string): SlackMessage {
  const lines = notice.kind === "ping" ? ping(notice) : resolved(notice);
  if (notice.dashboardUrl) lines.push([{ type: "link", url: notice.dashboardUrl, text: "Open the dashboard" }]);
  const elements = lines.flatMap((line, i) => (i > 0 ? [say("\n"), ...line] : line));
  return {
    text: notice.kind === "ping" ? `An agent has been stuck for ${lasted(notice.waiters[0]?.waitedMs ?? 0)}. Open Slack to see which.` : "An agent is no longer waiting. Open Slack to see which.",
    blocks: [
      { type: "rich_text", elements: [{ type: "rich_text_section", elements }] },
      ...(workspace === undefined ? [] : [{ type: "context" as const, elements: [{ type: "plain_text" as const, text: `Workspace ${visibleText(workspace)}`, emoji: false as const }] }]),
    ],
    unfurl_links: false,
    unfurl_media: false,
  };
}

type Line = Inline[];
type Agent = { agentId: string; name?: string };

/** The first line is about the longest wait, which comes first in a ping. */
function ping(n: WaitNotice): Line[] {
  const [first, ...others] = n.waiters.slice(0, SLACK_LIMITS.listed);
  if (!first) return [[bold("An agent is waiting for "), ...quote(short(n.key))]];
  const holders = n.holders.slice(0, SLACK_LIMITS.listed);
  const call = namer([first, ...others, ...holders]);
  const stuck = new Set(n.waiters.map((w) => w.agentId)).size - 1 + n.moreWaiters;
  const waited = lasted(first.waitedMs);
  const alone = n.holders.length + n.moreHolders === 1;
  return [
    [...call(first), bold(stuck > 0 ? ` and ${stuck} ${stuck > 1 ? "others" : "other"} have waited up to ${waited} for ` : ` has waited ${waited} for `), ...quote(short(first.key))],
    ...holders.flatMap((h): Line[] => {
      const state = [...call(h), say(" has "), ...it(h.key, first.key), say(contact(h, n.at, alone))];
      if (h.purpose === undefined) return [state];
      const doing = quote(h.purpose, SLACK_LIMITS.text);
      return alone ? [state, [...call(h), say(" is doing: "), ...doing]] : [[...state, say(" Doing: "), ...doing]];
    }),
    ...rest(n.holders.length + n.moreHolders, "in the way"),
    ...(first.purpose === undefined ? [] : [[...call(first), say(" needs it for: "), ...quote(first.purpose, SLACK_LIMITS.text)]]),
    ...others.map((w): Line => [
      ...call(w), say(` has waited ${lasted(w.waitedMs)}`), ...(w.key === first.key ? [] : [say(" for "), ...quote(short(w.key), SLACK_LIMITS.text)]),
      ...(w.purpose === undefined ? [say(".")] : [say(" and needs it for: "), ...quote(w.purpose, SLACK_LIMITS.text)]),
    ]),
    ...rest(n.waiters.length + n.moreWaiters, "waiting"),
  ];
}

/** `alone`: nobody else is in the way, so the end of this lease frees what is waited for. */
function contact(h: NoticeHolder, now: number, alone: boolean): string {
  const heard = h.lastContactAt === undefined ? undefined : lasted(now - h.lastContactAt);
  if (!h.silent) return heard === undefined ? "." : ` and was active ${heard} ago.`;
  const ends = Number.isFinite(h.leaseEndsAt) ? ` ${alone ? "It frees up" : "Its lease ends"} in ${lasted(h.leaseEndsAt - now)}.` : "";
  return ` but has ${heard === undefined ? "gone silent" : `been silent for ${heard}`}.${ends}`;
}

/** The first line is about the longest wait again. The notice has them in the order they ended. */
function resolved(n: WaitNotice): Line[] {
  const [first, ...others] = [...n.waiters].sort((a, b) => b.waitedMs - a.waitedMs).slice(0, SLACK_LIMITS.listed);
  if (!first) return [[bold("No agent is waiting any more for "), ...quote(short(n.key))]];
  const call = namer([first, ...others]);
  const how = (w: NoticeWaiter) => (w.ended?.how === "granted" ? " got " : " stopped waiting for ");
  const after = (w: NoticeWaiter) => say(` after ${lasted(w.waitedMs)}.`);
  return [
    [...call(first), bold(how(first)), ...quote(short(first.key)), after(first)],
    ...others.map((w): Line => [...call(w), say(how(w)), ...it(w.key, first.key), after(w)]),
    ...rest(n.waiters.length + n.moreWaiters, "no longer waiting"),
  ];
}

/** Counts those that are not listed. */
const rest = (all: number, doing: string): Line[] => (all > SLACK_LIMITS.listed ? [[say(`${all - SLACK_LIMITS.listed} more ${all - SLACK_LIMITS.listed > 1 ? "are" : "is"} ${doing}.`)]] : []);

/** "it" is what the first line names. Another key, such as a directory that holds the file, is written out. */
const it = (key: string, first: string): Inline[] => (key === first ? [say("it")] : quote(short(key), SLACK_LIMITS.text));

/** People know a file by its path. Other kinds of key keep their prefix. */
const short = (key: string): string => key.replace(/^path:/, "");

const say = (text: string): SlackText => ({ type: "text", text });
const bold = (text: string): SlackText => ({ type: "text", text, style: { bold: true } });

/** Text from outside, as data. This is the only way any gets into a message, apart from the admin's link. */
function quote(text: string, max = Infinity): SlackText[] {
  const chars = [...visibleText(text)];
  const shown: SlackText = { type: "text", text: chars.slice(0, max).join("") || " ", style: { code: true } }; // Slack refuses an empty text
  return chars.length > max ? [shown, say(" (cut short)")] : [shown];
}

/** What to call each of the agents in a message: by name, with the start of the id where two of them look the same. */
function namer(agents: Agent[]): (a: Agent) => Inline[] {
  const look = (a: Agent) => (a.name === undefined ? undefined : JSON.stringify(quote(a.name, SLACK_LIMITS.name)));
  return (a) => {
    const id = quote([...a.agentId].slice(0, 8).join(""));
    if (a.name === undefined) return [say("Agent "), ...id];
    const shared = agents.some((b) => b.agentId !== a.agentId && look(b) === look(a));
    return [...quote(a.name, SLACK_LIMITS.name), ...(shared ? [say(" ("), ...id, say(")")] : [])];
  };
}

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
