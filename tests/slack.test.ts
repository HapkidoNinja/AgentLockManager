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
const read = (n: WaitNotice, ws?: string) => parts(n, ws).map((e) => e.text).join("");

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

describe("a ping", () => {
  it("names the resource, who holds it and who waits, with their purposes as their own words", () => {
    expect(read({ ...PING, dashboardUrl: "https://alm.example.com/dashboard/main" }, "main")).toBe(
      "Waiting for 5 min: path:src/api/ in workspace main" +
        "Held by" + "west (4b8e45e7) holds path:src/. The lease ends in 12 min unless the agent is heard from. Last heard from: 10 s ago. Purpose, in the agent's words: rename the API" +
        "Waiting" + "east (99c1d2e3) for 5 min, last asked 20 s ago. Purpose, in the agent's words: add an endpoint" +
        "Open the dashboard",
    );
  });

  it("says when the holder has gone silent, and when a waiter wants another key than the heading's", () => {
    const text = read({ ...PING, holders: [{ ...HOLDER, mode: "shared", silent: true, reachability: "dark", lastContactAt: T - 4 * MIN }], waiters: [WAITER, { ...WAITER, key: "path:src/ui/", waitedMs: MIN }] });
    expect(text).toContain("holds path:src/ (shared). The lease ends in 12 min unless the agent is heard from. It has gone silent (last heard from: 4 min ago) and may be gone, but it keeps the lease until that ends.");
    expect(text).toContain("for 1 min, last asked 20 s ago, for path:src/ui/.");
  });

  it("shows the first few of many and counts the rest, also those the notice left out", () => {
    const text = read({ ...PING, holders: Array(20).fill(HOLDER), moreHolders: 3, waiters: Array(6).fill(WAITER) });
    expect(text.match(/west/g)).toHaveLength(SLACK_LIMITS.listed);
    expect(text).toContain("and 18 more");
    expect(text).toContain("and 1 more");
  });

  it("never cuts the key in the heading, and says when it cut anything else", () => {
    const key = `path:${"k".repeat(1019)}`;
    const text = read({ ...PING, key, holders: [{ ...HOLDER, key, purpose: "🙂".repeat(256) }] });
    expect(text.split(key)).toHaveLength(2);
    expect(text).toContain(`${"🙂".repeat(SLACK_LIMITS.text)} (cut short)`); // whole characters
  });

  it("needs no name, purpose, contact, workspace or dashboard", () => {
    const bare = { ...HOLDER, name: undefined, purpose: undefined, lastContactAt: undefined, leaseEndsAt: Infinity };
    expect(read({ ...PING, holders: [bare], waiters: [{ ...WAITER, name: undefined, purpose: undefined }] })).toBe(
      "Waiting for 5 min: path:src/api/Held byagent 4b8e45e7 holds path:src/. The lease has no end. Last heard from: never.Waitingagent 99c1d2e3 for 5 min, last asked 20 s ago.",
    );
    expect(JSON.stringify(slackMessage({ ...PING, holders: [] }))).not.toContain('"elements":[]'); // Slack refuses an empty list
  });
});

describe("a resolved message", () => {
  it("says that nobody waits any more, and how each wait ended", () => {
    expect(read(RESOLVED, "main")).toBe("No longer waited for: path:src/api/ in workspace main. This was open for 2 min.Who waitedeast (99c1d2e3) got it after 7 min.");
    const text = read({ ...RESOLVED, waiters: [ended("withdrawn"), ended("lapsed"), ended("revoked")] });
    for (const how of ["stopped waiting after 7 min", "stopped asking after 7 min", "was cut off (revoked, or the workspace was restored) after 7 min"]) expect(text).toContain(how);
  });
});

describe("text from agents", () => {
  const NASTY = ["<!channel>", "<!here|x>", "<@U123>", "<#C123>", "<https://evil.example/|click>", "https://evil.example/x", "`code` ```block```", "*bold* _it_ ~no~", ":rotating_light:", "@channel", "&lt;!channel&gt;", '"}],"type":"link"', "{\"type\":\"broadcast\"}"];

  it.each(NASTY)("is shown as it is, and is no mention, link or formatting: %s", (text) => {
    const from = { name: text, purpose: text, key: text };
    const link = "https://alm.example.com/dashboard/main";
    for (const n of [
      { ...PING, key: text, holders: [{ ...HOLDER, ...from, agentId: text }], waiters: [{ ...WAITER, ...from }], dashboardUrl: link },
      { ...RESOLVED, key: text, waiters: [{ ...ended("granted"), ...from }], dashboardUrl: link },
    ] as WaitNotice[]) {
      const message = JSON.parse(JSON.stringify(slackMessage(n, "main"))) as ReturnType<typeof slackMessage>;
      // The one field Slack parses has none of it.
      expect(message.text).not.toContain(text);
      expect(message.text).toMatch(/^[A-Za-z0-9 :.]+$/);
      const all = leaves(message.blocks as Element[]);
      const holding = all.filter((e) => e.text!.includes(text));
      expect(holding.length).toBeGreaterThanOrEqual(n.kind === "ping" ? 6 : 2);
      for (const e of holding) expect(e).toEqual({ type: "text", text, style: { code: true } });
      // Nothing but plain text elements, and the admin's link.
      expect(all.filter((e) => e.type !== "text")).toEqual([{ type: "link", url: link, text: "Open the dashboard" }]);
      expect(message.blocks.map((b) => b.type)).toEqual(["rich_text"]);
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
