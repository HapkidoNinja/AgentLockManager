import { env, evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CoordinationEngine, EXPIRY_RETRY_MS, WAIT_RETRY_MS } from "../../src/core/engine";
import type { NoticeMessage } from "../../src/core/types";
import { DEFAULT_WAITING, WAIT_LIMITS } from "../../src/core/waiting";
import { SqlStore } from "../../src/do/sql-store";
import worker from "../../src/index";

// Waiting agents (docs/issues/143) in the Workers runtime, open mode: the routes, a restart of the Durable Object, its
// one alarm, and storage that fails. The rules are in tests/waiting.suite.ts.
//
// As in alarm.test.ts, the object's engine can run on a test clock that starts at the real time and only moves forward.

const ORIGIN = "https://example.test";
const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const URL_SECRET = "https://hooks.slack.com/services/T0/B0/not-a-real-one";
let counter = 0;

// What the alarm sends goes nowhere: sending is tests/runtime/notices.test.ts.
beforeEach(() => {
  vi.stubGlobal("fetch", async () => new Response(null, { status: 500 }));
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function workspace() {
  const name = `waiting-${++counter}`;
  const stub = env.COORDINATOR.get(env.COORDINATOR.idFromName(name));
  async function call(method: string, path: string, body?: unknown) {
    const res = await worker.fetch(
      new Request(`${ORIGIN}/v1/workspaces/${name}/${path}`, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) }),
      env,
    );
    return { status: res.status, body: (await res.json()) as any };
  }
  const post = async (path: string, body: unknown) => (await call("POST", path, body)).body;
  const get = async (path: string) => (await call("GET", path)).body;
  const inObject = <R>(fn: (instance: any, state: DurableObjectState) => R | Promise<R>) => runInDurableObject(stub, fn);
  const engine = <R>(fn: (engine: CoordinationEngine) => R) => inObject((i) => fn(i.engine));
  const alarmAt = () => inObject((_i, state) => state.storage.getAlarm());
  async function useClock() {
    const clock = { now: Date.now() };
    await inObject((instance, state) => {
      instance.engine = new CoordinationEngine(new SqlStore(state.storage), () => clock.now, undefined, { onWaitFault: (e) => instance.noteWaitFault(e) });
    });
    return clock;
  }
  // Agents going dark also wake the alarm: put that past the alarm's one-day cap, as alarm.test.ts does.
  await post("settings", { reachability: { quietAfterMs: DAY, darkAfterMs: 2 * DAY } });
  await post("resources", { key: "db", rank: 10 });
  await post("resources", { key: "docs", rank: 20 });
  const [a, b] = [(await post("agents", { name: "a" })).id as string, (await post("agents", { name: "b" })).id as string];
  const claim = (agentId: string, key: string, more: object = {}) => post("claim", { agentId, key, nonce: crypto.randomUUID(), ttlMs: 7 * DAY, ...more });
  const events = async (...names: string[]) => (await get("ledger?since=0")).filter((e: any) => names.includes(e.event));
  return { stub, call, post, get, inObject, engine, alarmAt, useClock, a, b, claim, events };
}

describe("over HTTP", () => {
  it("a claim without `wait` gets the reply it always got, and leaves no wait", async () => {
    const w = await workspace();
    const { lease } = await w.claim(w.a, "db", { purpose: "migrate" });
    const { status, body } = await w.call("POST", "claim", { agentId: w.b, key: "db", nonce: "n1" });
    expect(status).toBe(200);
    expect(body).toEqual({ status: "conflict", holders: [{ agentId: w.a, key: "db", mode: "exclusive", heartbeatAt: lease.heartbeatAt, heldMs: expect.any(Number) }] });
    expect((await w.get("state")).waits).toEqual([]);
    expect(await w.events("wait_started")).toEqual([]);
  });

  it("a batch has one wait for all its keys, which its grant ends (docs/issues/013)", async () => {
    const w = await workspace();
    const { lease } = await w.claim(w.a, "docs");
    const ask = (more: object = {}) => w.post("claim/batch", { agentId: w.b, keys: ["docs", "db"], nonce: crypto.randomUUID(), purpose: "both", wait: { pingAfterMs: MIN }, ...more });
    const r = await ask();
    expect(r).toEqual({ status: "conflict", holders: [expect.objectContaining({ agentId: w.a })], failedKey: "docs", order: ["db", "docs"], wait: { id: expect.any(String), since: expect.any(Number), lapsesAt: expect.any(Number), place: 1, estimate: { unknown: "no_finish_time" } } });
    expect((await w.get("state")).waits).toEqual([expect.objectContaining({ id: r.wait.id, agentId: w.b, key: "docs", keys: ["db", "docs"], purpose: "both", blockedBy: [expect.objectContaining({ leaseId: lease.id })] })]);
    await evictDurableObject(w.stub);
    expect((await ask()).wait).toMatchObject({ id: r.wait.id, since: r.wait.since });
    expect(await w.call("POST", "claim/batch", { agentId: w.b, keys: ["db", "docs"], nonce: "bad", wait: { since: 1 } })).toMatchObject({ status: 400, body: { error: "invalid_input", field: "wait" } });
    await w.post("release", { agentId: w.a, leaseId: lease.id });
    expect((await ask()).status).toBe("granted");
    expect((await w.get("state")).waits).toEqual([]);
    expect((await w.events("wait_started", "wait_ended")).map((e: any) => [e.event, e.key, e.waitId])).toEqual([["wait_started", "docs", r.wait.id], ["wait_ended", "docs", r.wait.id]]);
  });

  it("a wait is declared, listed, and withdrawn once, by its own agent", async () => {
    const w = await workspace();
    const { lease } = await w.claim(w.a, "db");
    const r = await w.claim(w.b, "db", { wait: { pingAfterMs: MIN }, purpose: "add a column" });
    expect(r).toMatchObject({ status: "conflict", wait: { id: expect.any(String), since: expect.any(Number), lapsesAt: expect.any(Number) } });
    expect(r.wait.lapsesAt - r.wait.since).toBe(WAIT_LIMITS.lapseMs);
    const [listed] = (await w.get("state")).waits;
    expect(listed).toMatchObject({ id: r.wait.id, agentId: w.b, key: "db", purpose: "add a column", blockedBy: [{ leaseId: lease.id, agentId: w.a }] });
    expect((await w.get("state?untrusted=wrap")).waits[0].purpose).toEqual({ untrusted_text: "add a column" });
    expect(await w.call("POST", "wait/withdraw", { agentId: w.a, waitId: r.wait.id })).toEqual({ status: 200, body: { withdrawn: false } });
    expect(await w.call("POST", "wait/withdraw", { agentId: w.b, waitId: r.wait.id })).toEqual({ status: 200, body: { withdrawn: true } });
    expect(await w.call("POST", "wait/withdraw", { agentId: w.b, waitId: r.wait.id })).toEqual({ status: 200, body: { withdrawn: false } });
    expect((await w.call("POST", "wait/withdraw", { agentId: w.b })).status).toBe(400);
    expect((await w.get("state")).waits).toEqual([]);
  });

  it("a time, or a limit out of bounds, is refused before anything happens", async () => {
    const w = await workspace();
    for (const wait of [{ since: 1 }, { pingAfterMs: 5 }, "yes"]) {
      expect(await w.call("POST", "claim", { agentId: w.b, key: "db", nonce: "n1", wait })).toMatchObject({ status: 400, body: { error: "invalid_input" } });
    }
    expect((await w.get("state")).leases).toEqual([]);
  });

  it("the limit is a workspace setting", async () => {
    const w = await workspace();
    expect((await w.get("settings")).waiting).toEqual(DEFAULT_WAITING);
    expect(await w.post("settings", { waiting: { pingAfterMs: 2 * MIN } })).toEqual({ status: "updated", waiting: { pingAfterMs: 2 * MIN } });
    expect((await w.get("settings")).waiting).toEqual({ pingAfterMs: 2 * MIN });
    expect(await w.call("POST", "settings", { waiting: { pingAfterMs: 1 } })).toMatchObject({ status: 400, body: { field: "waiting.pingAfterMs" } });
  });
});

describe("a restart", () => {
  it("loses no wait, notice, address or attempt", async () => {
    const w = await workspace();
    await w.engine((e) => void e.setNoticeAddress({ kind: "slack", url: URL_SECRET }));
    await w.claim(w.a, "db");
    const { wait } = await w.claim(w.b, "db", { wait: { pingAfterMs: 30_000 } });
    // It began a minute ago: the object's own clock is the real one after a restart.
    await w.inObject((_i, state) => {
      const store = new SqlStore(state.storage);
      store.putWait({ ...store.getWait(wait.id)!, since: Date.now() - MIN });
    });
    await evictDurableObject(w.stub);
    expect((await w.get("state")).waits).toEqual([expect.objectContaining({ id: wait.id, lapsesAt: wait.lapsesAt })]);
    const first = (await w.engine((e) => e.takeNotice())) as NoticeMessage;
    expect(first).toMatchObject({ attempt: 1, notice: { kind: "ping", waiters: [{ agentId: w.b }] }, address: { url: URL_SECRET } });
    await evictDurableObject(w.stub); // while it is on its way
    expect(await w.engine((e) => e.takeNotice())).toBeUndefined();
    expect(await w.engine((e) => e.settleNotice(first.notice.id, "ping", { ok: true }))).toBe("delivered");
    await evictDurableObject(w.stub);
    expect((await w.claim(w.b, "db", { wait: {} })).wait).toMatchObject({ id: wait.id, notifiedAt: expect.any(Number) });
    expect(await w.engine((e) => e.noticeAddress())).toMatchObject({ host: "hooks.slack.com", undelivered: 0 });
  });
});

describe("the one alarm", () => {
  it("lapses a wait when it is time, then lets the workspace sleep", async () => {
    const w = await workspace();
    const clock = await w.useClock();
    const { lease } = await w.claim(w.a, "db");
    const before = await w.alarmAt();
    const { wait } = await w.claim(w.b, "db", { wait: {} });
    expect(await w.alarmAt()).toBe(wait.lapsesAt);
    clock.now += MIN;
    const again = (await w.claim(w.b, "db", { wait: {} })).wait;
    expect(await w.alarmAt()).toBe(wait.lapsesAt); // never put off: one early wake-up is cheaper
    clock.now = wait.lapsesAt;
    expect(await runDurableObjectAlarm(w.stub)).toBe(true);
    expect((await w.get("state")).waits).toHaveLength(1);
    expect(await w.alarmAt()).toBe(again.lapsesAt);
    clock.now = again.lapsesAt;
    expect(await runDurableObjectAlarm(w.stub)).toBe(true);
    expect((await w.events("wait_ended")).map((e: any) => [e.waitId, e.detail])).toEqual([[wait.id, "lapsed after 480s"]]);
    expect((await w.get("state")).leases).toEqual([expect.objectContaining({ id: lease.id })]);
    // Back to what it was: only what the workspace needs without waits.
    expect(await w.alarmAt()).toBeGreaterThanOrEqual(before!);
  });

  it("is not set for a workspace where nobody waits, with or without an address", async () => {
    const w = await workspace();
    const clock = await w.useClock();
    const idle = await w.alarmAt();
    await w.engine((e) => void e.setNoticeAddress({ kind: "slack", url: URL_SECRET }));
    await w.post("sort", { keys: ["db"] });
    expect(await w.engine((e) => e.nextWaitAt())).toBeUndefined();
    expect(await w.alarmAt()).toBe(idle);
    const { lease } = await w.claim(w.a, "db");
    await w.claim(w.b, "db", { wait: {} });
    await w.post("release", { agentId: w.a, leaseId: lease.id });
    await w.claim(w.b, "db");
    clock.now += 60 * MIN; // whatever was planned for the wait has come and gone
    await runDurableObjectAlarm(w.stub);
    expect(await w.engine((e) => e.nextWaitAt())).toBeUndefined();
    // Only what there was before waits: old nonces and rows to delete, hours away.
    expect(await w.alarmAt()).toBe(await w.engine((e) => e.nextPruneAt()));
    expect(await w.alarmAt()).toBeGreaterThan(clock.now + 60 * MIN);
  });

  it("wakes when a ping is due, and does not spin while a run that is under way has not taken it", async () => {
    const w = await workspace();
    const clock = await w.useClock();
    await w.engine((e) => void e.setNoticeAddress({ kind: "slack", url: URL_SECRET }));
    await w.claim(w.a, "db");
    const { wait } = await w.claim(w.b, "db", { wait: { pingAfterMs: 30_000 } });
    expect(await w.alarmAt()).toBe(wait.pingAt);
    clock.now = wait.pingAt;
    await w.inObject((i) => void (i.noticeRun = {}));
    expect(await runDurableObjectAlarm(w.stub)).toBe(true);
    expect(await w.alarmAt()).toBe(clock.now + EXPIRY_RETRY_MS);
    await w.inObject((i) => void (i.noticeRun = undefined));
    clock.now += EXPIRY_RETRY_MS;
    expect(await runDurableObjectAlarm(w.stub)).toBe(true);
    // Sent, and refused with a 500: planned for the next attempt.
    await vi.waitFor(async () => expect((await w.engine((e) => e.noticeAddress()))?.lastFailure).toMatchObject({ status: 500 }));
    await vi.waitFor(async () => expect(await w.alarmAt()).toBe(clock.now + WAIT_LIMITS.retryDelaysMs[0]));
  });

  it("does not wake for an overdue ping while the agent is quiet, and is planned again when it asks", async () => {
    const w = await workspace();
    const clock = await w.useClock();
    const start = clock.now;
    await w.engine((e) => void e.setNoticeAddress({ kind: "slack", url: URL_SECRET }));
    await w.claim(w.a, "db");
    const { wait } = await w.claim(w.b, "db", { wait: {} });
    expect(await w.alarmAt()).toBe(wait.lapsesAt); // not at pingAt, which comes first
    clock.now = start + 6 * MIN;
    await runDurableObjectAlarm(w.stub); // early, for whatever reason: it goes back to sleep
    expect(await w.alarmAt()).toBe(wait.lapsesAt);
    const again = (await w.claim(w.b, "db", { wait: {} })).wait;
    expect(again).toMatchObject({ id: wait.id, since: wait.since });
    expect(await w.alarmAt()).toBe(clock.now);
    clock.now += WAIT_LIMITS.freshMs; // nothing sent it in that time
    await runDurableObjectAlarm(w.stub);
    expect(await w.alarmAt()).toBe(again.lapsesAt);
  });
});

describe("storage that fails under the waiting code", () => {
  it.each([
    ["a table is gone", "DROP TABLE waits", { notRecorded: "error" }],
    ["a row does not parse", "UPDATE waits SET wait = 'not json'", { notRecorded: "error" }],
    ["the notices are gone", "DROP TABLE wait_notices", { id: expect.any(String) }], // a wait does not need them
  ])("changes no claim, release or expiry: %s", async (_name, damage, wait) => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const w = await workspace();
    const clock = await w.useClock();
    const { lease } = await w.claim(w.a, "db");
    await w.claim(w.b, "db", { wait: {}, purpose: "text that must not be logged" });
    const short = (await w.claim(w.a, "docs", { ttlMs: MIN })).lease;
    await w.inObject((_i, state) => void state.storage.sql.exec(damage));

    expect(await w.claim(w.b, "db", { wait: {} })).toMatchObject({ status: "conflict", wait });
    expect(await w.post("release", { agentId: w.a, leaseId: lease.id })).toEqual({ released: true });
    const got = await w.claim(w.b, "db");
    expect(got).toMatchObject({ status: "granted" });
    expect(got.lease.fencingToken).toBeGreaterThan(short.fencingToken);
    clock.now += MIN;
    expect(await runDurableObjectAlarm(w.stub)).toBe(true);
    expect((await w.events("expire")).map((e: any) => e.leaseId)).toEqual([short.id]);
    expect(await w.get("state")).toMatchObject({ leases: [{ id: got.lease.id }] });
    expect(await w.alarmAt()).toBe(clock.now + WAIT_RETRY_MS); // it is tried again, but not at once
    const lines = JSON.stringify(errors.mock.calls);
    expect(lines).toContain("waiting agents: a fault was undone");
    expect(lines).not.toContain("must not be logged");
  });
});
