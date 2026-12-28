import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { CoordinationEngine } from "../src/core/engine";
import { MemoryStore } from "../src/core/store";
import type { LedgerEvent, NoticeOutcome } from "../src/core/types";
import { WAIT_LIMITS } from "../src/core/waiting";
import { deliverNotices, type DeliveryHost } from "../src/do/notices";
import { startFakeSlack, type SlackRequest } from "./slack-fake";

// Delivery (docs/issues/144) in Node: the real engine on a test clock, the real sender, and a fake Slack that is a real
// HTTP server on loopback. Through the Worker and the alarm: tests/runtime/notices.test.ts.

const MIN = 60_000;
let slack: Awaited<ReturnType<typeof startFakeSlack>>;
let channels = 0;
beforeAll(async () => void (slack = await startFakeSlack()));
afterAll(() => slack.close());

let logged: string;
beforeEach(() => {
  logged = "";
  for (const m of ["log", "info", "warn", "error", "debug"] as const) vi.spyOn(console, m).mockImplementation((...args) => void (logged += JSON.stringify(args)));
});
afterEach(() => {
  vi.restoreAllMocks();
});

/** b has waited for what a holds for as long as it takes, and Slack answers as `answers` says. */
function scene(answers: string) {
  const channel = `s3cr3t-${++channels}`;
  const url = `${slack.origin}/services/${channel}/${answers}`;
  const clock = { now: 1_700_000_000_000 };
  const store = new MemoryStore();
  const engine = new CoordinationEngine(store, () => clock.now, undefined, { allowLocalProbes: true, defaultTtlMs: 600 * MIN });
  engine.defineResource({ key: "db", rank: 1 });
  const [a, b] = ["a", "b"].map((name) => engine.registerAgent(name).id);
  let n = 0;
  const claim = (agentId: string) => engine.claim({ agentId, key: "db", nonce: `n${++n}`, wait: {} });
  const got = claim(a);
  if (got.status !== "granted") throw new Error(got.status);
  engine.setNoticeAddress({ kind: "slack", url });
  claim(b);
  const pass = (ms: number) => {
    for (const end = clock.now + ms; clock.now < end; ) {
      clock.now = Math.min(end, clock.now + MIN);
      claim(b);
    }
  };
  pass(5 * MIN);
  const outcomes: NoticeOutcome[] = [];
  const settle = engine.settleNotice.bind(engine);
  engine.settleNotice = (id, kind, outcome) => (outcomes.push(outcome), settle(id, kind, outcome));
  const host = { allowLocal: true, workspace: "main", timeoutMs: 300, current: () => true, suspended: () => false, committed: async () => {} } satisfies DeliveryHost;
  const run = (more: Partial<DeliveryHost> = {}) => deliverNotices(engine, { ...host, ...more });
  const seen = async () => (await (await fetch(`${slack.origin}/seen/${channel}`)).json()) as SlackRequest[];
  const ledger = (...names: LedgerEvent["event"][]) => store.readLedger(0, 10_000).filter((e) => names.includes(e.event)).map((e) => e.detail);
  /** The URL is in nothing that anyone but the sender can read. */
  const secret = () => {
    for (const text of [logged, JSON.stringify([store.readLedger(0, 10_000), engine.state(), engine.settings(), engine.noticeAddress()])]) {
      expect(text).not.toContain(channel);
      expect(text).not.toContain("/services/");
    }
  };
  return { url, clock, engine, a, b, lease: got.lease, claim, pass, outcomes, run, seen, ledger, secret };
}

describe("an attempt", () => {
  it("posts the ping as JSON, once, and the resolved message once it is over", async () => {
    const s = scene("200");
    await s.run();
    await s.run();
    expect(await s.seen()).toEqual([{ path: new URL(s.url).pathname, method: "POST", contentType: "application/json; charset=utf-8", body: expect.objectContaining({ text: "An agent has been stuck for 5 min. Open Slack to see which." }) }]);
    s.engine.release(s.a, s.lease.id);
    expect(s.claim(s.b).status).toBe("granted");
    await s.run();
    await s.run();
    expect((await s.seen()).map((r) => r.body.text)).toEqual([expect.stringContaining("stuck"), "An agent is no longer waiting. Open Slack to see which."]);
    expect(s.ledger("notice_delivered")).toEqual(["ping: attempt 1", "resolved: attempt 1"]);
    s.secret();
  });

  it.each<[string, NoticeOutcome]>([
    ["hang", { ok: false, error: "timeout", retry: true }],
    ["400", { ok: false, error: "http_status", status: 400, retry: false }],
    ["404", { ok: false, error: "http_status", status: 404, retry: false }],
    ["410", { ok: false, error: "http_status", status: 410, retry: false }],
    ["404-30", { ok: false, error: "http_status", status: 404, retry: false }],
    ["429", { ok: false, error: "http_status", status: 429, retry: true }],
    ["429-30", { ok: false, error: "http_status", status: 429, retry: true, retryAfterMs: 30_000 }],
    ["500", { ok: false, error: "http_status", status: 500, retry: true }],
    ["503-90", { ok: false, error: "http_status", status: 503, retry: true, retryAfterMs: 90_000 }],
    ["redirect", { ok: false, error: "redirect", status: 302, retry: false }],
  ])("that Slack answers with %s", async (answer, outcome) => {
    const s = scene(answer);
    await s.run();
    expect(s.outcomes).toEqual([outcome]);
    expect(await s.seen()).toHaveLength(1); // a redirect is not followed
    expect(s.ledger("notice_failed")).toHaveLength(outcome.ok || outcome.retry ? 0 : 1);
    const { error, status } = outcome as Extract<NoticeOutcome, { ok: false }>;
    expect(s.engine.noticeAddress()).toMatchObject({ undelivered: (outcome as { retry: boolean }).retry ? 0 : 1, lastFailure: { error, ...(status ? { status } : {}) } });
    s.secret();
  });

  it("that cannot connect is tried again, five times in all", async () => {
    const s = scene("200");
    s.engine.setNoticeAddress({ kind: "slack", url: "http://127.0.0.1:1/services/s3cr3t-closed" });
    for (const wait of [0, ...WAIT_LIMITS.retryDelaysMs, 60 * MIN]) {
      s.pass(wait);
      await s.run();
    }
    expect(s.outcomes).toEqual(Array(5).fill({ ok: false, error: "network", retry: true }));
    expect(s.ledger("notice_failed")).toEqual(["ping: network after 5 attempt(s)"]);
    expect(s.engine.noticeAddress()).toMatchObject({ undelivered: 1 });
    s.secret();
  });

  it("is not made to an address that the rules no longer allow", async () => {
    const s = scene("200");
    await s.run({ allowLocal: false });
    expect(s.outcomes).toEqual([{ ok: false, error: "blocked_url", retry: false }]);
    expect(await s.seen()).toEqual([]);
  });

  it("is not made while the tenant is suspended, and is made once it is not", async () => {
    const s = scene("200");
    await s.run({ suspended: () => true });
    expect(s.outcomes).toEqual([{ ok: false, error: "suspended", retry: true }]);
    expect(await s.seen()).toEqual([]);
    s.pass(WAIT_LIMITS.retryDelaysMs[0]);
    await s.run();
    expect(await s.seen()).toHaveLength(1);
  });

  it("that fails inside the sender is logged without the text or the address, and tried again", async () => {
    const s = scene("200");
    await s.run({ fetch: (() => { throw Object.assign(new TypeError(`cannot load ${s.url}`)); }) as never });
    expect(s.outcomes).toEqual([{ ok: false, error: "network", retry: true }]);
    s.secret();
  });
});

describe("Retry-After", () => {
  it("holds back every message for as long as Slack asks, up to 30 minutes", async () => {
    for (const [answer, ms] of [["429-120,200", 2 * MIN], ["429-999999,200", 30 * MIN]] as const) {
      const s = scene(answer);
      await s.run();
      s.pass(ms - 1);
      await s.run();
      expect(await s.seen(), answer).toHaveLength(1);
      s.pass(1);
      await s.run();
      expect(await s.seen(), answer).toHaveLength(2);
    }
  });

  it("given as a date or as nonsense counts for nothing", async () => {
    for (const header of ["Wed, 21 Oct 2099 07:28:00 GMT", "-5", "1e9", "", "soon"]) {
      const s = scene("200");
      await s.run({ fetch: async () => new Response(null, { status: 429, headers: { "retry-after": header } }) });
      expect(s.outcomes, header).toEqual([{ ok: false, error: "http_status", status: 429, retry: true }]);
    }
  });
});

describe("a run", () => {
  it("starts the request in the same step as it takes the message, so the address cannot change in between", async () => {
    const s = scene("200");
    const order: string[] = [];
    const take = s.engine.takeNotice.bind(s.engine);
    s.engine.takeNotice = () => {
      const m = take();
      if (m) {
        order.push("taken");
        void Promise.resolve().then(() => order.push("later"));
      }
      return m;
    };
    await s.run({ fetch: async () => (order.push("sent"), new Response("ok")), committed: async () => void order.push("committed") });
    expect(order.slice(0, 2)).toEqual(["taken", "sent"]);
    expect(order.filter((x) => x === "committed")).toHaveLength(2); // after the take, and after the settlement
  });

  it("settles nothing once the workspace is gone or stopped, and takes nothing", async () => {
    const s = scene("200");
    let current = true;
    await s.run({ current: () => current, fetch: async () => ((current = false), new Response("ok")) });
    expect(s.outcomes).toEqual([]);
    await s.run({ current: () => false });
    expect(s.ledger("notice_opened")).toHaveLength(1);
  });

  it("does nothing more to an address that was removed or changed while the message was on its way", async () => {
    for (const change of ["remove", "replace"] as const) {
      const s = scene("500,200");
      const other = `${slack.origin}/services/other-${channels}/200`;
      let first = true;
      const swap: DeliveryHost["fetch"] = async (url, init) => {
        const res = await fetch(url, init);
        if (first) change === "remove" ? s.engine.removeNoticeAddress() : s.engine.setNoticeAddress({ kind: "slack", url: other });
        first = false;
        return res;
      };
      await s.run({ fetch: swap });
      s.pass(10 * MIN);
      await s.run();
      expect(await s.seen(), change).toHaveLength(1);
      // The new one hears of the wait that is still open, as if for the first time.
      const heard = (await (await fetch(`${slack.origin}/seen/other-${channels}`)).json()) as SlackRequest[];
      expect(heard, change).toHaveLength(change === "remove" ? 0 : 1);
      s.secret();
    }
  });
});

describe("a restart", () => {
  it("between the take and the send: sent at the next attempt, and counted as one that may have arrived", async () => {
    const s = scene("200");
    expect(s.engine.takeNotice()?.attempt).toBe(1); // and the object is gone
    await s.run();
    expect(await s.seen()).toEqual([]);
    s.pass(WAIT_LIMITS.retryDelaysMs[0]);
    await s.run();
    expect(await s.seen()).toHaveLength(1);
    expect(s.ledger("notice_delivered")).toEqual(["ping: attempt 2"]);
  });

  it("between the send and the settlement: the message arrives twice, and no more than that", async () => {
    const s = scene("200");
    let current = true;
    await s.run({ current: () => current, fetch: async (url, init) => { const res = await fetch(url, init); current = false; return res; } });
    s.pass(WAIT_LIMITS.retryDelaysMs[0]);
    await s.run();
    s.pass(60 * MIN);
    await s.run();
    expect(await s.seen()).toHaveLength(2);
    expect(s.ledger("notice_delivered")).toEqual(["ping: attempt 2"]);
  });

  it("when the wait ended meanwhile: the resolved message is still sent, because the ping may have arrived", async () => {
    const s = scene("200");
    s.engine.takeNotice();
    s.engine.release(s.a, s.lease.id);
    s.claim(s.b);
    s.clock.now += WAIT_LIMITS.retryDelaysMs[0];
    await s.run();
    expect((await s.seen()).map((r) => r.body.text)).toEqual(["An agent is no longer waiting. Open Slack to see which."]);
  });
});
