import { describe, expect, it } from "vitest";
import { lasted, slackMessage, slackUrlProblem, SLACK_LIMITS } from "../src/core/slack";
import type { NoticeHolder, NoticeWaiter, WaitNotice } from "../src/core/types";

// What Slack is sent (docs/issues/144): the rule for the address, and that text from agents stays text.

const T = 1_700_000_000_000;
const MIN = 60_000;
const HOLDER: NoticeHolder = { agentId: "4b8e45e7-aaaa", name: "west", key: "path:src/", mode: "exclusive", purpose: "rename the API", leaseEndsAt: T + 12 * MIN, reachability: "active", lastContactAt: T - 10_000, silent: false };
const WAITER: NoticeWaiter = { agentId: "99c1d2e3-bbbb", name: "east", key: "path:src/api/", mode: "exclusive", purpose: "add an endpoint", since: T - 5 * MIN, askedAt: T - 20_000, waitedMs: 5 * MIN };
const PING: WaitNotice = { id: "n1", kind: "ping", at: T, key: "path:src/api/", openedAt: T, holders: [HOLDER], moreHolders: 0, waiters: [WAITER], moreWaiters: 0 };
const ended = (how: "granted" | "withdrawn" | "lapsed" | "revoked"): NoticeWaiter => ({ ...WAITER, purpose: undefined, waitedMs: 7 * MIN, ended: { at: T + 2 * MIN, how } });
const RESOLVED: WaitNotice = { ...PING, kind: "resolved", at: T + 2 * MIN, holders: [], waiters: [ended("granted")] };

type Element = { type: string; text?: string; url?: string; style?: object; elements?: Element[] };
/** Every element that holds no other. */
const leaves = (e: Element | Element[]): Element[] => (Array.isArray(e) ? e.flatMap(leaves) : e.elements ? leaves(e.elements) : [e]);
const parts = (n: WaitNotice, ws?: string) => leaves(slackMessage(n, ws).blocks as Element[]);
/** The lines a person reads. */
const read = (n: WaitNotice, ws?: string) => (slackMessage(n, ws).blocks as Element[]).flatMap((b) => leaves(b).map((e) => e.text).join("").split("\n"));

describe("the address", () => {
  it("is on Slack's own webhook host, over https, on its port", () => {
    expect(slackUrlProblem("https://hooks.slack.com/services/T0/B0/x")).toBeUndefined();
    for (const url of [
      "http://hooks.slack.com/services/x", "https://hooks.slack.com:8443/x", "https://hooks.slack.com./x", "https://slack.com/x", "https://evil-hooks.slack.com/x",
      "https://hooks.slack.com.example.com/x", "https://example.com/hooks.slack.com", "https://hooks.slack.com@example.com/x", "https://user:pw@hooks.slack.com/x",
      "http://127.0.0.1:9/x", "https://localhost/x", "https://10.0.0.1/x", "not a url", "", undefined, null, 7, {},
    ]) {
      expect(slackUrlProblem(url), String(url)).toEqual(expect.any(String));
    }
  });

  it("may be on loopback only when local addresses are allowed, and then nowhere else either", () => {
    for (const url of ["http://127.0.0.1:9/x", "http://localhost:9/x", "http://[::1]:9/x"]) {
      expect(slackUrlProblem(url, true), url).toBeUndefined();
      expect(slackUrlProblem(url, false), url).toEqual(expect.any(String));
    }
    for (const url of ["https://example.com/x", "http://hooks.slack.com/x", "http://10.0.0.1/x", "http://127.0.0.1.example.com/x"]) expect(slackUrlProblem(url, true), url).toEqual(expect.any(String));
  });

  it("is not repeated in the reason", () => {
    expect(slackUrlProblem("https://example.com/s3cr3t")).not.toMatch(/s3cr3t|example/);
  });
});

const LINK = "https://alm.example.com/dashboard/main";
const third: NoticeWaiter = { ...WAITER, agentId: "77aa88bb-cccc", name: "north", purpose: "fix a typo", waitedMs: 3 * MIN };

describe("a ping", () => {
  it("says who is stuck on what, who has it, and what each is doing, in their own words", () => {
    expect(read({ ...PING, holders: [{ ...HOLDER, key: PING.key }], dashboardUrl: LINK }, "main")).toEqual([
      "east has waited 5 min for src/api/",
      "west has it and was active 10 s ago.",
      "west is doing: rename the API",
      "east needs it for: add an endpoint",
      "Open the dashboard",
      "Workspace main",
    ]);
  });

  it("says when a silent holder's lease frees the resource", () => {
    const silent = { ...HOLDER, key: PING.key, purpose: undefined, silent: true, reachability: "dark" as const, lastContactAt: T - 6 * MIN, leaseEndsAt: T + 9 * MIN };
    const line = (h: Partial<NoticeHolder>, more: Partial<WaitNotice> = {}) => read({ ...PING, holders: [{ ...silent, ...h }], ...more })[1];
    expect(line({})).toBe("west has it but has been silent for 6 min. It frees up in 9 min.");
    expect(line({ leaseEndsAt: Infinity })).toBe("west has it but has been silent for 6 min.");
    expect(line({ lastContactAt: undefined })).toBe("west has it but has gone silent. It frees up in 9 min.");
    expect(line({}, { moreHolders: 1 })).toBe("west has it but has been silent for 6 min. Its lease ends in 9 min."); // the other one may keep it longer
  });

  it("says when the holder expects to be done, by its own estimate, unless it is silent (docs/issues/014)", () => {
    const line = (h: Partial<NoticeHolder>) => read({ ...PING, holders: [{ ...HOLDER, key: PING.key, purpose: undefined, ...h }] })[1];
    expect(line({})).toBe("west has it and was active 10 s ago.");
    expect(line({ etaAt: T + 12 * MIN })).toBe("west has it and was active 10 s ago. It expects to be done in 12 min.");
    expect(line({ etaAt: T - 5 * MIN })).toBe("west has it and was active 10 s ago. It expected to be done 5 min ago.");
    expect(line({ etaAt: T + 12 * MIN, lastContactAt: undefined })).toBe("west has it. It expects to be done in 12 min.");
    const silent = { silent: true, reachability: "dark" as const, lastContactAt: T - 6 * MIN, leaseEndsAt: T + 9 * MIN };
    expect(line({ ...silent, etaAt: T + 2 * MIN })).toBe(line(silent));
  });

  it("says who is next in line, if more than one waits or it is somebody else (docs/issues/014)", () => {
    const [east, north] = [WAITER, third].map(({ agentId, name }) => ({ agentId, name }));
    const holders = [{ ...HOLDER, key: PING.key, purpose: undefined }];
    const next = (more: Partial<WaitNotice>) => read({ ...PING, holders, ...more }).filter((l) => l.startsWith("Next"));
    expect(next({ next: east })).toEqual([]); // it is the only one
    expect(next({ next: east, waiters: [WAITER, third] })).toEqual(["Next in line: east."]);
    expect(next({ next: north })).toEqual(["Next in line: north."]);
    expect(next({ waiters: [WAITER, third] })).toEqual([]); // the queue is off
    const keptFor = { ...north, key: PING.key, waitedMs: 6 * MIN };
    expect(next({ holders: [], next: north, waiters: [{ ...WAITER, keptFor }] })).toEqual([]); // the line before says so
    // A name is text from an agent, and one that looks like another gets its id.
    const twin = { agentId: "0badcafe-dddd", name: "<!channel> east" };
    expect(parts({ ...PING, next: twin })).toContainEqual({ type: "text", text: "<!channel> east", style: { code: true } });
    expect(next({ next: { agentId: "0badcafe-dddd", name: "east" } })).toEqual(["Next in line: east (0badcafe)."]);
  });

  it("says when the first may have its turn, unless the holder's own line does (docs/issues/014)", () => {
    const one = { ...HOLDER, key: PING.key, purpose: undefined };
    const turn = (estimate: WaitNotice["estimate"], holders: NoticeHolder[], more: Partial<WaitNotice> = {}) => read({ ...PING, waiters: [{ ...WAITER, purpose: undefined }], holders, estimate, ...more }).filter((l) => /turn/.test(l));
    const soon = { at: T + 12 * MIN };
    expect(turn(soon, [{ ...one, etaAt: T + 12 * MIN }])).toEqual([]);
    expect(turn({ unknown: "overdue" }, [{ ...one, etaAt: T - MIN }])).toEqual([]);
    expect(turn({ unknown: "no_finish_time" }, [{ ...one, silent: true, reachability: "dark" }])).toEqual([]); // that says when its lease ends
    expect(turn({ unknown: "no_finish_time" }, [one])).toEqual(["When east gets its turn is not known: a holder did not say when it will be done."]);
    const two = [{ ...one, etaAt: T + 5 * MIN }, { ...one, agentId: "h2", etaAt: T + 12 * MIN }];
    expect(turn({ ...soon, goodUntil: T + 5 * MIN }, two)).toEqual(["east can expect its turn in about 12 min, by what the holders said."]);
    expect(turn({ ...soon, notBefore: true }, two)).toEqual(["east can expect its turn not before about 12 min from now, by what the holders said."]);
    expect(turn({ ...soon, notBefore: true }, [])).toEqual(["east can expect its turn not before about 12 min from now, by what the holders said."]);
    expect(turn({ ...soon, goodUntil: T - 1 }, two)).toEqual(["When east gets its turn is not known: a holder is overdue."]);
    expect(turn({ unknown: "others_first" }, [])).toEqual(["When east gets its turn is not known: those that go first do not say how long they need."]);
    expect(turn(undefined, two)).toEqual([]);
  });

  it("names the key a holder has, or a waiter wants, where it is not the one in the first line", () => {
    const lines = read({ ...PING, waiters: [WAITER, { ...third, key: "db:schema", purpose: undefined }] });
    expect(lines[1]).toBe("west has src/ and was active 10 s ago.");
    expect(lines).toContain("north has waited 3 min for db:schema.");
  });

  it("counts the other keys that an agent waits for at once (docs/issues/013)", () => {
    const lines = read({ ...PING, holders: [{ ...HOLDER, key: PING.key }], waiters: [{ ...WAITER, moreKeys: 2 }, { ...third, moreKeys: 1 }, { ...third, agentId: "w3", name: "up", key: "db", moreKeys: 1, purpose: undefined }] });
    expect(lines).toEqual([
      "east and 2 others have waited up to 5 min for src/api/ and 2 more keys",
      "west has it and was active 10 s ago.",
      "west is doing: rename the API",
      "east needs them for: add an endpoint",
      "north has waited 3 min for src/api/ and 1 more key and needs them for: fix a typo",
      "up has waited 3 min for db and 1 more key.",
    ]);
    const ended = { at: T, how: "granted" as const };
    expect(read({ ...PING, kind: "resolved", holders: [], waiters: [{ ...WAITER, moreKeys: 2, ended }, { ...third, moreKeys: 1, ended }] })).toEqual(["east got src/api/ and 2 more keys after 5 min.", "north got it and 1 more key after 3 min."]);
  });

  it("says for whom a key is kept from an agent that is only behind other waits (docs/issues/013)", () => {
    const keptFor = { agentId: "77aa88bb-cccc", name: "north", key: PING.key, waitedMs: 6 * MIN };
    const behind: NoticeWaiter = { ...WAITER, purpose: undefined, keptFor };
    expect(read({ ...PING, holders: [], waiters: [behind] })).toEqual(["east has waited 5 min for src/api/", "Nobody has src/api/, but it is kept for north, which has waited 6 min."]);
    const holder = { ...HOLDER, key: "db", purpose: undefined };
    // The one ahead waits for a lease, and is in the message too.
    const first: NoticeWaiter = { ...third, key: "db", moreKeys: 1, purpose: undefined, waitedMs: 6 * MIN };
    expect(read({ ...PING, key: "db", holders: [holder], waiters: [first, { ...behind, purpose: "add an endpoint" }, { ...behind, key: "docs", moreKeys: 2 }] })).toEqual([
      "north and 1 other have waited up to 6 min for db and 1 more key",
      "west has it and was active 10 s ago.",
      "east has waited 5 min for src/api/, which is kept for north, and needs it for: add an endpoint",
      "east has waited 5 min for docs and 2 more keys, and src/api/ is kept for north.",
    ]);
    // Or it is not, because it is in another one.
    expect(read({ ...PING, holders: [holder], waiters: [behind, { ...third, purpose: undefined, keptFor }] })).toEqual([
      "east and 1 other have waited up to 5 min for src/api/",
      "src/api/ is kept for north, which has waited 6 min.",
      "west has db and was active 10 s ago.",
      "north has waited 3 min for it, which is kept for north.",
    ]);
    const same = { ...keptFor, name: "east" }; // two agents with one name
    expect(read({ ...PING, holders: [], waiters: [{ ...behind, keptFor: same }] })).toEqual(["east (99c1d2e3) has waited 5 min for src/api/", "Nobody has src/api/, but it is kept for east (77aa88bb), which has waited 6 min."]);
  });

  it("starts with the longest wait, and has one line for each of several", () => {
    const lines = read({ ...PING, holders: [{ ...HOLDER, key: PING.key }, { ...HOLDER, agentId: "h2", name: "south", purpose: undefined }], waiters: [WAITER, third, { ...third, agentId: "w3", name: "up", purpose: undefined, waitedMs: MIN }] });
    expect(lines).toEqual([
      "east and 2 others have waited up to 5 min for src/api/",
      "west has it and was active 10 s ago. Doing: rename the API",
      "south has src/ and was active 10 s ago.",
      "east needs it for: add an endpoint",
      "north has waited 3 min and needs it for: fix a typo",
      "up has waited 1 min.",
    ]);
    expect(read({ ...PING, waiters: [WAITER, third] })[0]).toBe("east and 1 other have waited up to 5 min for src/api/");
    expect(read({ ...PING, waiters: [WAITER, { ...WAITER, key: "path:src/ui/" }] })[0]).toBe("east has waited 5 min for src/api/"); // one agent, two waits
  });

  it("shows an id only for agents that look the same", () => {
    const lines = read({ ...PING, holders: [{ ...HOLDER, name: "east" }], waiters: [WAITER, third] });
    expect(lines[0]).toBe("east (99c1d2e3) and 1 other have waited up to 5 min for src/api/");
    expect(lines[1]).toBe("east (4b8e45e7) has src/ and was active 10 s ago.");
    expect(lines.filter((l) => l.includes("north"))).toEqual(["north has waited 3 min and needs it for: fix a typo"]);
    const long = "n".repeat(SLACK_LIMITS.name); // they differ only where the name is cut
    expect(read({ ...PING, holders: [{ ...HOLDER, name: `${long}a` }], waiters: [{ ...WAITER, name: `${long}b` }] })[0]).toContain("(99c1d2e3)");
    expect(read(PING).join()).not.toMatch(/4b8e45e7|99c1d2e3/);
  });

  it("shows the ids of agents whose names differ only in what nobody sees", () => {
    const pair = (a: string, b: string) => read({ ...PING, holders: [{ ...HOLDER, name: a, purpose: undefined }], waiters: [{ ...WAITER, name: b, purpose: undefined }] }).join();
    const n = "n".repeat(SLACK_LIMITS.name - 1);
    for (const c of ["\u00ad", "\u3164", "\u115f", "\u034f", "\ufe0f", "\u{e0001}"]) {
      for (const [a, b] of [["east", `ea${c}st`], ["east", `${c}east`], ["east", `east${c}${c}`], [`${n}n`, `${c}${n}n`], [`${c}${n}a`, `${c}${n}b`]]) {
        for (const text of [pair(a, b), pair(b, a)]) expect(text, JSON.stringify([a, b])).toMatch(/\(99c1d2e3\).*\(4b8e45e7\)/);
      }
    }
    expect(pair("east", "eastt")).not.toMatch(/4b8e45e7|99c1d2e3/);
  });

  it("calls an agent by its id if its name shows as nothing", () => {
    for (const name of ["\u3164", "\u00ad\ufe0f", "\u2800", "\u2800 \u3164"]) {
      expect(read({ ...PING, holders: [{ ...HOLDER, name, purpose: undefined }], waiters: [{ ...WAITER, name, purpose: undefined }] })).toEqual(["Agent 99c1d2e3 has waited 5 min for src/api/", "Agent 4b8e45e7 has src/ and was active 10 s ago."]);
    }
  });

  it("never shows a key as another one: what is hidden in it shows as codes, and our own words say so", () => {
    const note = " (hidden characters shown as codes)";
    const ping = { ...PING, holders: [{ ...HOLDER, key: "path:src\u3164/", purpose: undefined }], waiters: [{ ...WAITER, key: "path:src/a\u00ad.ts", purpose: undefined }] };
    expect(read(ping)).toEqual([`east has waited 5 min for src/a<U+00AD>.ts${note}`, `west has src<U+3164>/${note} and was active 10 s ago.`]);
    expect(parts(ping).filter((e) => e.text === note)).toEqual([{ type: "text", text: note }, { type: "text", text: note }]); // not in code style, so no key can fake it
    expect(read({ ...ping, holders: [], waiters: [{ ...WAITER, key: "path:src/a<U+00AD>.ts", purpose: undefined }] })).toEqual(["east has waited 5 min for src/a<U+00AD>.ts"]);
    expect(read({ ...RESOLVED, waiters: [{ ...ended("granted"), key: "db\u00adx" }] })).toEqual([`east got db<U+00AD>x${note} after 7 min.`]);
  });

  it("shows the first few of many and counts the rest, also those the notice left out", () => {
    const many = <A extends { agentId: string; name?: string }>(a: A, count: number) => Array.from({ length: count }, (_, i) => ({ ...a, agentId: `${a.name}-${i}`, name: `${a.name}-${i}` }));
    const lines = read({ ...PING, holders: many(HOLDER, 20), moreHolders: 3, waiters: many(WAITER, 6), moreWaiters: 2 });
    expect(lines[0]).toBe("east-0 and at least 5 others have waited up to 5 min for src/api/");
    expect(lines.filter((l) => l.startsWith("west-"))).toHaveLength(SLACK_LIMITS.listed);
    expect(lines).toContain("18 more leases.");
    expect(lines.filter((l) => l.startsWith("east-"))).toHaveLength(1 + SLACK_LIMITS.listed);
    expect(lines).toContain("3 more waits.");
  });

  it("counts agents in the first line, and waits and leases at the end of a list", () => {
    const waits = (w: NoticeWaiter, count: number) => Array.from({ length: count }, (_, i): NoticeWaiter => ({ ...w, key: i === 0 ? w.key : `${w.key}${i}` }));
    const ends = (waiters: NoticeWaiter[], moreWaiters = 0, more: Partial<WaitNotice> = {}) => {
      const lines = read({ ...PING, holders: [], waiters, moreWaiters, ...more });
      return [lines[0].replace(/ for .*/, ""), lines.at(-1)];
    };
    expect(ends(waits(WAITER, 6))).toEqual(["east has waited 5 min", "1 more wait."]);
    expect(ends(waits(WAITER, 8))).toEqual(["east has waited 5 min", "3 more waits."]);
    // More than a notice names: 20 of its waits, and the number of the others, which can be anyone's.
    expect(ends(waits(WAITER, 20), 5)).toEqual(["east has waited 5 min", "20 more waits."]);
    expect(ends([...waits(WAITER, 19), third], 5)).toEqual(["east and at least 1 other have waited up to 5 min", "20 more waits."]);
    expect(ends([...waits(WAITER, 7), ...waits(third, 3)])).toEqual(["east and 1 other have waited up to 5 min", "5 more waits."]);
    // One agent's leases.
    const leases = Array(6).fill({ ...HOLDER, purpose: undefined }) as NoticeHolder[];
    expect(read({ ...PING, holders: leases }).slice(5, 7)).toEqual(["west has src/ and was active 10 s ago.", "1 more lease."]);
    expect(read({ ...RESOLVED, waiters: Array(8).fill(ended("granted")) }).at(-1)).toBe("3 more waits.");
  });

  it("never cuts the key in the first line, and says when it cut anything else", () => {
    const key = `path:${"k".repeat(1019)}`;
    const lines = read({ ...PING, holders: [{ ...HOLDER, key: `${key}/`, purpose: "🙂".repeat(256) }], waiters: [{ ...WAITER, key }] });
    expect(lines[0]).toBe(`east has waited 5 min for ${"k".repeat(1019)}`);
    expect(lines[1]).toBe(`west has ${"k".repeat(SLACK_LIMITS.text)} (cut short) and was active 10 s ago.`);
    expect(lines[2]).toBe(`west is doing: ${"🙂".repeat(SLACK_LIMITS.text)} (cut short)`); // whole characters
  });

  it("leaves out what it does not know", () => {
    const bare = { name: undefined, purpose: undefined };
    expect(read({ ...PING, holders: [{ ...HOLDER, ...bare, key: PING.key, lastContactAt: undefined }], waiters: [{ ...WAITER, ...bare }] })).toEqual(["Agent 99c1d2e3 has waited 5 min for src/api/", "Agent 4b8e45e7 has it."]);
    expect(read({ ...PING, holders: [], waiters: [{ ...WAITER, ...bare }] })).toEqual(["Agent 99c1d2e3 has waited 5 min for src/api/"]);
    expect(read({ ...PING, holders: [], waiters: [] })).toEqual(["An agent is waiting for src/api/"]);
  });
});

describe("a resolved message", () => {
  it("says how the wait ended, and one time: how long that agent waited", () => {
    expect(read({ ...RESOLVED, dashboardUrl: LINK }, "main")).toEqual(["east got src/api/ after 7 min.", "Open the dashboard", "Workspace main"]);
    for (const how of ["withdrawn", "lapsed", "revoked"] as const) expect(read({ ...RESOLVED, waiters: [ended(how)] })).toEqual(["east stopped waiting for src/api/ after 7 min."]);
  });

  it("starts with the longest wait, and has one line for each of the others", () => {
    const other = (o: Partial<NoticeWaiter>, how: "granted" | "lapsed") => ({ ...ended(how), agentId: "77aa88bb", name: "north", ...o });
    expect(read({ ...RESOLVED, waiters: [other({ waitedMs: MIN }, "granted"), other({ agentId: "w3", name: "up", waitedMs: 2 * MIN, key: "path:src/" }, "lapsed"), ended("granted")], moreWaiters: 4 })).toEqual([
      "east got src/api/ after 7 min.",
      "up stopped waiting for src/ after 2 min.",
      "north got it after 1 min.",
      "2 more waits.",
    ]);
    expect(read({ ...RESOLVED, waiters: [] })).toEqual(["No agent is waiting any more for src/api/"]);
  });
});

describe("text from agents", () => {
  const NASTY = ["<!channel>", "<!here|x>", "<@U123>", "<#C123>", "<https://evil.example/|click>", "https://evil.example/x", "`code` ```block```", "*bold* _it_ ~no~", ":rotating_light:", "@channel", "&lt;!channel&gt;", '"}],"type":"link"', "{\"type\":\"broadcast\"}"];

  it.each(NASTY)("is shown as it is, and is no mention, link or formatting: %s", (text) => {
    const from = { name: text, purpose: text, key: `path:${text}` }; // people see it without the prefix
    const link = "https://alm.example.com/dashboard/main";
    for (const n of [
      { ...PING, holders: [{ ...HOLDER, ...from, agentId: text }], waiters: [{ ...WAITER, ...from }], dashboardUrl: link },
      { ...PING, holders: [{ ...HOLDER, ...from, key: text }, { ...HOLDER, ...from, silent: true }], waiters: [{ ...WAITER, ...from }, { ...WAITER, ...from, key: text, agentId: text }], dashboardUrl: link },
      { ...RESOLVED, waiters: [{ ...ended("granted"), ...from }], dashboardUrl: link },
      { ...RESOLVED, waiters: [{ ...ended("granted"), ...from }, { ...ended("lapsed"), ...from, key: text }], dashboardUrl: link },
    ] as WaitNotice[]) {
      const message = JSON.parse(JSON.stringify(slackMessage(n, "main"))) as ReturnType<typeof slackMessage>;
      // The one field Slack parses has none of it.
      expect(message.text).not.toContain(text);
      expect(message.text).toMatch(/^An agent (has been stuck for \d+ min|is no longer waiting)\. Open Slack to see which\.$/);
      const all = leaves(message.blocks as Element[]);
      const holding = all.filter((e) => e.text!.includes(text));
      expect(holding.length).toBeGreaterThanOrEqual(n.kind === "ping" ? 5 * n.waiters.length : 2 * n.waiters.length);
      for (const e of holding) expect(e).toEqual({ type: "text", text, style: { code: true } });
      // Nothing but plain text, and the admin's link.
      expect(all.filter((e) => e.type !== "text")).toEqual([{ type: "link", url: link, text: "Open the dashboard" }, { type: "plain_text", text: "Workspace main", emoji: false }]);
      expect(message.blocks.map((b) => b.type)).toEqual(["rich_text", "context"]);
    }
  });

  it("cannot start a line of its own or hide anything", () => {
    const shown = parts({ ...PING, holders: [{ ...HOLDER, purpose: "a\nb\u202ec\u200bd" }] }).map((e) => e.text);
    expect(shown).toContain("a b c d");
  });
});

it("durations are short", () => {
  expect([-5, 0, 59_400, 60_000, 59 * MIN, 60 * MIN, 125 * MIN, 24 * 60 * MIN, 25 * 60 * MIN].map(lasted)).toEqual(["0 s", "0 s", "59 s", "1 min", "59 min", "1 h", "2 h 5 min", "1 d", "1 d 1 h"]);
});
