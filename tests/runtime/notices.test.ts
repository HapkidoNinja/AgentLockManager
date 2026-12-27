import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, inject, it, vi } from "vitest";
import type { Lease } from "../../src/core/types";
import { WAIT_LIMITS } from "../../src/core/waiting";
import worker from "../../src/index";
import { captured } from "../log-guard";
import type { SlackRequest } from "../slack-fake";

// Messages about waiting agents (docs/issues/144) through the real Worker, the workspace's alarm and its SQLite, in open
// mode, to a fake Slack that is a real HTTP server on loopback (tests/slack-fake.ts). One attempt, and each way it can
// fail, is tests/notices.test.ts; suspension, deletion and the merge check are tests/runtime-operator/notices.test.ts.
//
// The object's engine runs on a clock that starts at the real time and only moves forward, so the runtime does not fire
// the alarm by itself: each test does.

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const SLACK = inject("slackOrigin");
let counter = 0;

afterEach(() => {
  vi.restoreAllMocks();
});

async function workspace(answers: string) {
  const name = `notices-${++counter}`;
  const channel = `s3cr3t-runtime-${counter}`;
  const url = `${SLACK}/services/${channel}/${answers}`;
  const stub = () => env.COORDINATOR.get(env.COORDINATOR.idFromName(name)); // a new one each time: a crash breaks it
  const clock = { now: Date.now() };
  /** What no reply may hold: every one is kept. */
  const replies: string[] = [];
  async function call(method: string, path: string, body?: unknown) {
    const init = { method, body: typeof body === "string" ? body : body === undefined ? undefined : JSON.stringify(body) };
    const res = await worker.fetch(new Request(`https://example.test/v1/workspaces/${name}/${path}`, init), env);
    const text = await res.text();
    replies.push(text);
    return { status: res.status, body: JSON.parse(text) as any };
  }
  const post = async (path: string, body: unknown) => (await call("POST", path, body)).body;
  const get = async (path: string) => (await call("GET", path)).body;
  /** After a start: allow loopback, as ALLOW_LOCAL_PROBES in .dev.vars would, and use the test's clock. */
  const prepare = () =>
    runInDurableObject(stub(), (instance) => {
      const o = instance as any;
      o.env = { ...env, ALLOW_LOCAL_PROBES: "true" };
      o.open();
      o.engine.now = () => clock.now;
    });
  await prepare();
  await post("settings", { reachability: { quietAfterMs: DAY, darkAfterMs: 2 * DAY } });
  for (const [key, rank] of [["db", 10], ["docs", 20], ["web", 30]] as const) await post("resources", { key, rank });
  const [a, b] = [(await post("agents", { name: "a" })).id as string, (await post("agents", { name: "b" })).id as string];
  const claim = (agentId: string, key: string, more: object = {}) => post("claim", { agentId, key, nonce: crypto.randomUUID(), ttlMs: 7 * DAY, ...more });
  const alarm = () => runDurableObjectAlarm(stub());
  const alarmAt = () => runInDurableObject(stub(), (_i, state) => state.storage.getAlarm());
  const seen = async () => (await (await fetch(`${SLACK}/seen/${channel}`)).json()) as SlackRequest[];
  const arrived = (n: number) => vi.waitFor(async () => expect(await seen()).toHaveLength(n), { timeout: 4_000, interval: 20 });
  const idle = () => vi.waitFor(() => runInDurableObject(stub(), (i) => expect((i as any).noticeRun).toBeUndefined()), { timeout: 8_000, interval: 20 });
  const letGo = () => fetch(`${SLACK}/release/${channel}`, { method: "POST" });
  const events = async (...names: string[]) => (await get("ledger?since=0")).filter((e: any) => names.includes(e.event)).map((e: any) => e.detail);
  /** a holds db, b waits for it, and the limit has passed. */
  const overdue = async () => {
    const { lease } = await claim(a, "db", { purpose: "migrate" });
    const { wait } = await claim(b, "db", { wait: { pingAfterMs: 30_000 }, purpose: "<!channel> add a column" });
    clock.now = wait.pingAt;
    return lease as Lease;
  };
  const noSecret = async () => {
    for (const path of ["state", "ledger?since=0", "settings", "notice-address", "metrics", "verify"]) await get(path);
    for (const text of [...replies, ...captured()]) expect(text.includes(channel), "the address is in a reply or a log line").toBe(false);
  };
  return { stub, clock, url, call, post, get, prepare, a, b, claim, alarm, alarmAt, seen, arrived, idle, letGo, events, overdue, noSecret };
}

describe("a declared wait that passes its limit", () => {
  it("sends one message, and one more once the resource was released and claimed", async () => {
    const w = await workspace("200");
    expect(await w.post("notice-address", { kind: "slack", url: w.url, dashboardUrl: "https://alm.example.com/dashboard/x" })).toMatchObject({ address: { kind: "slack", undelivered: 0 } });
    const lease = await w.overdue();
    expect(await w.seen()).toEqual([]); // nothing is sent from a request
    expect(await w.alarmAt()).toBe(w.clock.now);
    await w.alarm();
    await w.arrived(1);
    await w.idle();
    const [ping] = await w.seen();
    expect(ping.body.text).toBe("Agent Lock Manager: an agent has waited 30 s for something another agent holds.");
    const shown = JSON.stringify(ping.body.blocks);
    for (const part of ["db", `notices-${counter}`, "migrate", "<!channel> add a column", "https://alm.example.com/dashboard/x"]) expect(shown).toContain(part);
    expect((await w.claim(w.b, "db", { wait: {} })).wait.notifiedAt).toBe(w.clock.now);

    // However often the alarm fires, that was the one.
    for (let i = 0; i < 3; i++) {
      w.clock.now += MIN;
      await w.claim(w.b, "db", { wait: {} });
      await w.alarm();
      await w.idle();
    }
    expect(await w.seen()).toHaveLength(1);

    expect(await w.post("release", { agentId: w.a, leaseId: lease.id })).toEqual({ released: true });
    expect(await w.claim(w.b, "db")).toMatchObject({ status: "granted" });
    await w.alarm();
    await w.arrived(2);
    await w.idle();
    for (let i = 0; i < 3; i++) {
      w.clock.now += 40 * MIN;
      await w.alarm();
      await w.idle();
    }
    expect((await w.seen()).map((r) => r.body.text)).toEqual([ping.body.text, "Agent Lock Manager: a long wait is over."]);
    expect(await w.events("notice_delivered")).toEqual(["ping: attempt 1", "resolved: attempt 1"]);
    await w.noSecret();
  });
});

describe("a Slack that hangs", () => {
  it("holds up no claim and no expiry, in the same alarm or the next", async () => {
    const w = await workspace("hang");
    await w.post("notice-address", { kind: "slack", url: w.url });
    await w.claim(w.a, "db");
    const short = (await w.claim(w.a, "docs", { ttlMs: 30_000 })).lease as Lease;
    const later = (await w.claim(w.a, "web", { ttlMs: 31_000 })).lease as Lease;
    await w.claim(w.b, "db", { wait: { pingAfterMs: 30_000 } });
    w.clock.now += 30_000; // the ping and the first of the two leases are due

    const began = Date.now();
    await w.alarm();
    await w.arrived(1); // on its way, and not answered
    const expired = async () => (await w.get("ledger?since=0")).filter((e: any) => e.event === "expire").map((e: any) => e.leaseId);
    expect(await expired()).toEqual([short.id]);
    expect(await w.claim(w.b, "docs")).toMatchObject({ status: "granted" });
    w.clock.now += 1_000;
    await w.alarm(); // the next one runs while the message is still out, and starts no second run
    expect(await expired()).toEqual([short.id, later.id]);
    expect(Date.now() - began).toBeLessThan(4_000); // an attempt has 5 s
    expect(await w.seen()).toHaveLength(1);
    expect(await w.events("notice_delivered", "notice_failed")).toEqual([]);

    await w.letGo();
    await w.idle();
    expect(await w.events("notice_delivered")).toEqual(["ping: attempt 1"]);
  });

  it("is given up on after 5 seconds, and tried again after 10 more", async () => {
    const w = await workspace("hang,200");
    await w.post("notice-address", { kind: "slack", url: w.url });
    await w.overdue();
    await w.alarm();
    await w.idle();
    expect((await w.get("notice-address")).address).toMatchObject({ undelivered: 0, lastFailure: { error: "timeout" } });
    expect(await w.alarmAt()).toBe(w.clock.now + WAIT_LIMITS.retryDelaysMs[0]);
    w.clock.now += WAIT_LIMITS.retryDelaysMs[0];
    await w.alarm();
    await w.arrived(2);
    await w.idle();
    expect(await w.events("notice_delivered")).toEqual(["ping: attempt 2"]);
    await w.noSecret();
  }, 15_000);
});

describe("a restart", () => {
  it("while a message is on its way: the alarm that is already set sends it again, so it can arrive twice", async () => {
    const w = await workspace("hang,200");
    await w.post("notice-address", { kind: "slack", url: w.url });
    await w.overdue();
    await w.alarm();
    await w.arrived(1);
    await vi.waitFor(async () => expect(await w.alarmAt()).toBe(w.clock.now + WAIT_LIMITS.retryDelaysMs[0]));
    // Not evictDurableObject: that waits for the open request, as a crash does not.
    await runInDurableObject(w.stub(), (_i, state) => state.abort("crash")).catch(() => {});
    await w.prepare();
    expect((await w.get("notice-address")).address.lastFailure).toBeUndefined(); // the first attempt never reported back
    expect(await w.alarmAt()).toBe(w.clock.now + WAIT_LIMITS.retryDelaysMs[0]);
    w.clock.now += WAIT_LIMITS.retryDelaysMs[0];
    await w.alarm();
    await w.arrived(2);
    await w.idle();
    expect(await w.events("notice_opened")).toHaveLength(1);
    expect(await w.events("notice_delivered")).toEqual(["ping: attempt 2"]);
    await w.noSecret();
  });
});

describe("the address", () => {
  it("is off until it is set, and is read back without its URL", async () => {
    const w = await workspace("200");
    expect(await w.get("notice-address")).toEqual({ address: null });
    const set = await w.post("notice-address", { kind: "slack", url: w.url });
    const address = { kind: "slack", host: new URL(SLACK).host, setAt: w.clock.now, undelivered: 0 };
    expect(set).toEqual({ address });
    expect(await w.get("notice-address")).toEqual({ address });
    expect(await w.post("notice-address/remove", {})).toEqual({ removed: true });
    expect(await w.post("notice-address/remove", {})).toEqual({ removed: false });
    expect(await w.get("notice-address")).toEqual({ address: null });
    expect(await w.events("notice_address_set", "notice_address_removed")).toEqual(Array(2).fill(`kind=slack host=${address.host}`));
    await w.noSecret();
  });

  it("is refused if it is not Slack's, or not JSON, without repeating it", async () => {
    const w = await workspace("200");
    const secret = w.url.split("/")[4];
    for (const [body, field] of [
      [{ kind: "slack", url: `https://example.com/${secret}` }, "url"],
      [{ kind: "slack", url: `https://hooks.slack.com:8443/${secret}` }, "url"],
      [{ kind: "discord", url: w.url }, "kind"],
      [{ kind: "slack", url: w.url, dashboardUrl: `ftp://${secret}` }, "dashboardUrl"],
    ] as const) {
      expect(await w.call("POST", "notice-address", body)).toMatchObject({ status: 400, body: { error: "invalid_input", field } });
    }
    expect(await w.call("POST", "notice-address", `{"url": ${secret}}`)).toEqual({ status: 400, body: { error: "bad_request", message: "The body is not valid JSON." } });
    await runInDurableObject(w.stub(), (i) => void ((i as any).env = env, (i as any).open())); // as deployed: no loopback
    expect(await w.call("POST", "notice-address", { kind: "slack", url: w.url })).toMatchObject({ status: 400, body: { field: "url" } });
    expect(await w.get("notice-address")).toEqual({ address: null });
    await w.noSecret();
  });

  it("gets nothing more once it was removed or replaced, also while a message is on its way", async () => {
    for (const change of ["remove", "replace"] as const) {
      const w = await workspace("hang,200");
      const other = await workspace("200"); // for its channel only
      await w.post("notice-address", { kind: "slack", url: w.url });
      await w.overdue();
      await w.alarm();
      await w.arrived(1);
      if (change === "remove") expect(await w.post("notice-address/remove", {})).toEqual({ removed: true });
      else await w.post("notice-address", { kind: "slack", url: other.url });
      await w.letGo();
      await w.idle();
      for (let i = 0; i < 3; i++) {
        w.clock.now += MIN;
        await w.claim(w.b, "db", { wait: { pingAfterMs: 30_000 } });
        await w.alarm();
        await w.idle();
      }
      expect(await w.seen(), change).toHaveLength(1);
      // A new address hears of the wait that is still open.
      expect(await other.seen(), change).toHaveLength(change === "remove" ? 0 : 1);
      await w.noSecret();
    }
  });
});
