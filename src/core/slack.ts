// What a Slack channel is sent about waiting agents (docs/issues/144, docs/design.md "Delivery"), and where to.
//
// Agents write names, keys and purposes, so none of that text may become a mention, a link or formatting (invariant 9).
// It goes only into rich text `text` elements, which Slack shows as they are: there, a mention or a link is an element
// of its own, not something written in the text. The top-level `text`, which Slack does parse, is ours alone.
//
// No Cloudflare imports: unit tests run this in Node.

import { cutText, isBlank, markedKey, visibleText } from "./limits";
import { isLoopbackHost, probeUrlProblem } from "./probes";
import type { NoticeHolder, NoticeWaiter, WaitEstimate, WaitNotice, WaitUnknown } from "./types";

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
  /** All that a phone's notification shows; one on a desktop may use the blocks. Never holds text from outside. */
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
  if (!first) return [[bold("An agent is waiting for "), ...quoteKey(n.key)]];
  const holders = n.holders.slice(0, SLACK_LIMITS.listed);
  const call = namer([first, ...others, ...holders, ...[first, ...others].flatMap((w) => w.keptFor ?? []), ...(n.next ? [n.next] : [])]);
  // An agent can have several waits, and whose the left out ones are is not known.
  const besides = new Set(n.waiters.map((w) => w.agentId)).size - 1;
  const waited = lasted(first.waitedMs);
  const alone = n.holders.length + n.moreHolders === 1;
  const kept = first.keptFor;
  const nobody = n.holders.length === 0;
  // Not if it is the only one that waits, or if the line before says that the key is kept for it.
  const next = n.next && (besides > 0 || n.next.agentId !== first.agentId) && n.next.agentId !== kept?.agentId ? n.next : undefined;
  return [
    [...call(first), bold(besides > 0 ? ` and ${n.moreWaiters > 0 ? "at least " : ""}${besides} ${besides > 1 ? "others" : "other"} have waited up to ${waited} for ` : ` has waited ${waited} for `), ...quoteKey(first.key), ...more(first, bold)],
    ...(kept ? [[...(nobody ? [say("Nobody has ")] : []), ...quoteKey(kept.key, SLACK_LIMITS.text), say(nobody ? ", but it is kept for " : " is kept for "), ...call(kept), say(`, which has waited ${lasted(kept.waitedMs)}.`)]] : []),
    ...holders.flatMap((h): Line[] => {
      const state = [...call(h), say(" has "), ...it(h.key, first.key), say(contact(h, n.at, alone))];
      if (h.purpose === undefined) return [state];
      const doing = quote(h.purpose, SLACK_LIMITS.text);
      return alone ? [state, [...call(h), say(" is doing: "), ...doing]] : [[...state, say(" Doing: "), ...doing]];
    }),
    ...rest(n.holders.length + n.moreHolders, "lease"),
    ...(next ? [[say("Next in line: "), ...call(next), say(".")]] : []),
    // Of one holder, its own line says it, or that its lease ends.
    ...(n.estimate && !(alone && (holders[0]?.silent || holders[0]?.etaAt !== undefined)) ? [turn(call(first), n.estimate, n.at)] : []),
    ...(first.purpose === undefined ? [] : [[...call(first), say(` needs ${first.moreKeys ? "them" : "it"} for: `), ...quote(first.purpose, SLACK_LIMITS.text)]]),
    ...others.map((w): Line => [
      ...call(w), say(` has waited ${lasted(w.waitedMs)}`),
      ...(w.key === first.key && !w.moreKeys && !w.keptFor ? [] : [say(" for "), ...(w.moreKeys ? quoteKey(w.key, SLACK_LIMITS.text) : it(w.key, first.key)), ...more(w)]),
      ...(w.keptFor ? [say(w.moreKeys ? ", and " : ", which"), ...(w.moreKeys ? quoteKey(w.keptFor.key, SLACK_LIMITS.text) : []), say(" is kept for "), ...call(w.keptFor)] : []),
      ...(w.purpose === undefined ? [say(".")] : [say(`${w.keptFor ? "," : ""} and needs ${w.moreKeys ? "them" : "it"} for: `), ...quote(w.purpose, SLACK_LIMITS.text)]),
    ]),
    ...rest(n.waiters.length + n.moreWaiters, "wait"),
  ];
}

/** `alone`: no other lease is in the way, so the end of this lease frees what is waited for. */
function contact(h: NoticeHolder, now: number, alone: boolean): string {
  const heard = h.lastContactAt === undefined ? undefined : lasted(now - h.lastContactAt);
  if (!h.silent) return `${heard === undefined ? "." : ` and was active ${heard} ago.`}${estimate(h, now)}`;
  const ends = Number.isFinite(h.leaseEndsAt) ? ` ${alone ? "It frees up" : "Its lease ends"} in ${lasted(h.leaseEndsAt - now)}.` : "";
  return ` but has ${heard === undefined ? "gone silent" : `been silent for ${heard}`}.${ends}`;
}

/** Why nobody knows when an agent gets its turn, for a person to read. The dashboard says the same. */
export const NOT_KNOWN: Record<WaitUnknown, string> = {
  no_finish_time: "a holder did not say when it will be done",
  overdue: "a holder is overdue",
  others_first: "those that go first do not say how long they need",
};

/** When the first of the waiting agents may be served, as far as the holders said when they will be done. */
function turn(who: Line, estimate: WaitEstimate, now: number): Line {
  const why = "unknown" in estimate ? estimate.unknown : Math.min(estimate.at, estimate.goodUntil ?? estimate.at) < now ? "overdue" : undefined;
  if (why || "unknown" in estimate) return [say("When "), ...who, say(` gets its turn is not known: ${NOT_KNOWN[why!]}.`)];
  return [...who, say(` can expect its turn ${estimate.notBefore ? "not before" : "in"} about ${lasted(estimate.at - now)}${estimate.notBefore ? " from now" : ""}, by what the holders said.`)];
}

/** What the holder itself said about when it will be done. Not used for a silent one: then the end of its lease is what counts. */
function estimate(h: NoticeHolder, now: number): string {
  if (h.etaAt === undefined) return "";
  return h.etaAt >= now ? ` It expects to be done in ${lasted(h.etaAt - now)}.` : ` It expected to be done ${lasted(now - h.etaAt)} ago.`;
}

/** The first line is about the longest wait again. The notice has them in the order they ended. */
function resolved(n: WaitNotice): Line[] {
  const [first, ...others] = [...n.waiters].sort((a, b) => b.waitedMs - a.waitedMs).slice(0, SLACK_LIMITS.listed);
  if (!first) return [[bold("No agent is waiting any more for "), ...quoteKey(n.key)]];
  const call = namer([first, ...others]);
  const how = (w: NoticeWaiter) => (w.ended?.how === "granted" ? " got " : " stopped waiting for ");
  const after = (w: NoticeWaiter) => say(` after ${lasted(w.waitedMs)}.`);
  return [
    [...call(first), bold(how(first)), ...quoteKey(first.key), ...more(first, bold), after(first)],
    ...others.map((w): Line => [...call(w), say(how(w)), ...it(w.key, first.key), ...more(w), after(w)]),
    ...rest(n.waiters.length + n.moreWaiters, "wait"),
  ];
}

/** Counts the leases or waits that are not listed. Not agents: one can have several. */
function rest(all: number, what: "lease" | "wait"): Line[] {
  const more = all - SLACK_LIMITS.listed;
  return more > 0 ? [[say(`${more} more ${what}${more > 1 ? "s" : ""}.`)]] : [];
}

/** "it" is what the first line names. Another key, such as a directory that holds the file, is written out. */
const it = (key: string, first: string): Inline[] => (key === first ? [say("it")] : quoteKey(key, SLACK_LIMITS.text));

/** What else a wait is for. All of it or nothing, so one count will do: the key that is named is the one that was refused. */
const more = (w: NoticeWaiter, as = say): Inline[] => (w.moreKeys ? [as(` and ${w.moreKeys} more ${w.moreKeys > 1 ? "keys" : "key"}`)] : []);

const say = (text: string): SlackText => ({ type: "text", text });
const bold = (text: string): SlackText => ({ type: "text", text, style: { bold: true } });

/** Text from outside, as data. This is the only way any gets into a message, apart from the admin's link. */
function quote(text: string, max = Infinity): SlackText[] {
  const all = visibleText(text);
  const cut = cutText(all, max);
  const shown: SlackText = { type: "text", text: cut || " ", style: { code: true } }; // Slack refuses an empty text
  return cut.length < all.length ? [shown, say(" (cut short)")] : [shown];
}

/** A key as people know it: a file by its path, other kinds with their prefix. What is hidden in it shows as codes, and that is said. */
function quoteKey(key: string, max = Infinity): SlackText[] {
  const path = key.replace(/^path:/, "");
  const cut = cutText(path, max);
  const marked = markedKey(cut);
  return [...quote(marked), ...(cut.length < path.length ? [say(" (cut short)")] : []), ...(marked !== cut ? [say(" (hidden characters shown as codes)")] : [])];
}

/** Characters that may be shown as nothing at all, such as a soft hyphen. Names can have some of them. */
const UNSEEN = /\p{Default_Ignorable_Code_Point}/gu;

/** What to call each of the agents in a message: by name, with the start of the id where two of them look the same. */
function namer(agents: Agent[]): (a: Agent) => Inline[] {
  const seen = (text: string) => text.replace(UNSEEN, "");
  const shown = (name: string) => seen(quote(name, SLACK_LIMITS.name).map((e) => e.text).join(""));
  // Whole as well: an unseen character moves the place where a long name is cut.
  const alike = (a: string, b: string) => shown(a) === shown(b) || seen(a) === seen(b);
  return (a) => {
    const id = quote([...a.agentId].slice(0, 8).join(""));
    const { name } = a;
    if (name === undefined || isBlank(name)) return [say("Agent "), ...id];
    const shared = agents.some((b) => b.agentId !== a.agentId && b.name !== undefined && alike(b.name, name));
    return [...quote(name, SLACK_LIMITS.name), ...(shared ? [say(" ("), ...id, say(")")] : [])];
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
