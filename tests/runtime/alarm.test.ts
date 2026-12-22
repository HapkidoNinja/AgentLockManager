import { env, evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CoordinationEngine, EXPIRY_RETRY_MS } from "../../src/core/engine";
import type { Lease } from "../../src/core/types";
import { SqlStore } from "../../src/do/sql-store";
import worker from "../../src/index";
import { frames } from "./live-frames";

// Alarm-driven expiry in the Workers runtime (docs/issues/002), open mode.
//
// Most tests put the object's engine on a test clock that starts at the real time and only
// moves forward. Alarms are then always scheduled in the real future, so the runtime never
// fires one by itself mid-test: runDurableObjectAlarm fires it when the test says so.

const ORIGIN = "https://example.test";
const MIN = 60_000;
const DAY = 24 * 60 * MIN;
let counter = 0;

afterEach(() => {
  vi.restoreAllMocks();
});

function workspace() {
  const name = `alarm-${++counter}`;
  const stub = env.COORDINATOR.get(env.COORDINATOR.idFromName(name));
  async function call(method: string, path: string, body?: unknown) {
    const res = await worker.fetch(
      new Request(`${ORIGIN}/v1/workspaces/${name}/${path}`, {
        method,
        headers: body === undefined ? {} : { "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
      env,
    );
    return (await res.json()) as any;
  }
  const post = (path: string, body: unknown) => call("POST", path, body);
  const get = (path: string) => call("GET", path);
  const inObject = <R>(fn: (instance: any, state: DurableObjectState) => R | Promise<R>) => runInDurableObject(stub, fn);

  /** Puts the object's engine on a test clock, over the same SQLite storage. */
  async function useClock() {
    const clock = { now: Date.now() };
    await inObject((instance, state) => {
      instance.engine = new CoordinationEngine(new SqlStore(state.storage), () => clock.now);
    });
    return clock;
  }

  /** Makes the next alarm's sweep be followed by `fn`, as if a request committed while the alarm ran. */
  function duringNextAlarm(fn: (engine: CoordinationEngine) => void) {
    return inObject((instance) => {
      const engine = instance.engine;
      const sweep = engine.expireStale.bind(engine);
      engine.expireStale = () => {
        delete engine.expireStale;
        const out = sweep();
        fn(engine);
        return out;
      };
    });
  }

  /** Makes the next alarm plan throw: a crash after the sweep committed, before the alarm is re-armed. */
  function crashBeforeNextRearm() {
    return inObject((instance) => {
      instance.engine.planAlarm = () => {
        delete instance.engine.planAlarm;
        throw new Error("crashed before re-arming");
      };
    });
  }

  const alarmAt = () => inObject((_i, state) => state.storage.getAlarm());
  /**
   * What the alarm is set to when no lease can lapse: only retention work (docs/issues/020), which
   * is hours or days away, or nothing at all. Used where these tests once expected no alarm.
   */
  const idleAlarm = () => inObject((i) => i.engine.nextPruneAt() ?? null);
  const ledger = async () => (await get("ledger?since=0")) as any[];
  const expires = async () => (await ledger()).filter((e) => e.event === "expire");
  const storedLeases = () => inObject((_i, state) => new SqlStore(state.storage).allLeases());
  const open = () =>
    worker.fetch(new Request(`${ORIGIN}/v1/workspaces/${name}/live`, { headers: { upgrade: "websocket" } }), env);

  async function setup() {
    // These tests are about lease expiry. Agents going dark (docs/issues/019) also wake the alarm,
    // so the dark threshold is put past the alarm's one-day cap, where it never decides the plan.
    // tests/runtime/reachability.test.ts covers the two together.
    await post("settings", { reachability: { quietAfterMs: DAY, darkAfterMs: 2 * DAY } });
    await post("resources", { key: "migrations", rank: 10 });
    await post("resources", { key: "db:schema", rank: 20 });
    const a = (await post("agents", { name: "a" })).id as string;
    const b = (await post("agents", { name: "b" })).id as string;
    return { a, b };
  }

  async function claim(agentId: string, key: string, ttlMs?: number): Promise<Lease> {
    const r = await post("claim", { agentId, key, ttlMs, nonce: crypto.randomUUID() });
    if (r.status !== "granted") throw new Error(`expected a grant, got ${JSON.stringify(r)}`);
    return r.lease;
  }

  return { stub, post, get, inObject, useClock, duringNextAlarm, crashBeforeNextRearm, alarmAt, idleAlarm, ledger, expires, storedLeases, open, setup, claim };
}

describe("alarm: expiry", () => {
  it("a real alarm fires on its own and expires a lapsed lease (no test clock)", { timeout: 10_000 }, async () => {
    const w = workspace();
    const { a } = await w.setup();
    const lease = await w.claim(a, "migrations", 1000); // the shortest TTL a claim accepts

    let expired: any[] = [];
    for (const deadline = Date.now() + 6000; expired.length === 0 && Date.now() < deadline; ) {
      await new Promise((r) => setTimeout(r, 25));
      expired = await w.expires(); // GET routes never sweep, so only the alarm can have done this
    }
    expect(expired).toEqual([
      expect.objectContaining({ leaseId: lease.id, agentId: a, key: "migrations", fencingToken: lease.fencingToken }),
    ]);
    expect(await w.alarmAt()).toBe(await w.idleAlarm());
    expect((await w.get("state")).nextExpiryAt).toBeUndefined();
  });

  it("expires exactly the lapsed leases, logs them, and re-arms for the next due time, then clears", async () => {
    const w = workspace();
    const { a, b } = await w.setup();
    const clock = await w.useClock();
    const start = clock.now;
    const short = await w.claim(a, "migrations", 5 * MIN);
    const long = await w.claim(b, "db:schema", 20 * MIN);
    expect(await w.alarmAt()).toBe(start + 5 * MIN);
    expect((await w.get("state")).nextExpiryAt).toBe(start + 5 * MIN);

    clock.now = start + 6 * MIN;
    expect(await runDurableObjectAlarm(w.stub)).toBe(true);
    expect(await w.expires()).toEqual([
      expect.objectContaining({ ts: start + 6 * MIN, leaseId: short.id, agentId: a, key: "migrations", fencingToken: short.fencingToken }),
    ]);
    const state = await w.get("state");
    expect(state.leases.map((l: Lease) => l.id)).toEqual([long.id]);
    expect(state.nextExpiryAt).toBe(start + 20 * MIN);
    expect(await w.alarmAt()).toBe(start + 20 * MIN);

    clock.now = start + 21 * MIN;
    expect(await runDurableObjectAlarm(w.stub)).toBe(true);
    expect((await w.expires()).map((e) => e.leaseId)).toEqual([short.id, long.id]);
    expect(await w.alarmAt()).toBe(await w.idleAlarm());
    // Only the retention wake is left. Fired early, it finds nothing due and changes nothing.
    expect(await runDurableObjectAlarm(w.stub)).toBe(true);
    expect((await w.expires()).map((e) => e.leaseId)).toEqual([short.id, long.id]);
    expect(await w.alarmAt()).toBe(await w.idleAlarm());
  });

  it("an alarm that fires early, by the service clock, expires nothing and re-arms for the real due time", async () => {
    const w = workspace();
    const { a } = await w.setup();
    const clock = await w.useClock();
    const start = clock.now;
    await w.claim(a, "migrations", 5 * MIN);

    clock.now = start + 4 * MIN; // the platform woke us, but the service clock says nothing is due
    expect(await runDurableObjectAlarm(w.stub)).toBe(true);
    expect(await w.expires()).toEqual([]);
    expect(await w.alarmAt()).toBe(start + 5 * MIN);

    clock.now = start + 5 * MIN; // due exactly now: no longer live, so expired
    expect(await runDurableObjectAlarm(w.stub)).toBe(true);
    expect(await w.expires()).toHaveLength(1);
  });

  it("does not rewrite the alarm on a heartbeat; the early alarm then re-arms for the renewed lease", async () => {
    const w = workspace();
    const { a, b } = await w.setup();
    const clock = await w.useClock();
    const start = clock.now;
    await w.claim(a, "migrations", 5 * MIN);
    clock.now = start + 4 * MIN;
    await w.post("heartbeat", { agentId: a }); // now due at start + 9 min
    await w.claim(b, "db:schema", 30 * MIN);
    expect(await w.alarmAt()).toBe(start + 5 * MIN); // kept: still early enough

    clock.now = start + 5 * MIN;
    expect(await runDurableObjectAlarm(w.stub)).toBe(true);
    expect(await w.expires()).toEqual([]);
    expect(await w.alarmAt()).toBe(start + 9 * MIN);
  });
});

describe("alarm: failures and retries", () => {
  it("a throw mid-alarm rolls back, re-arms a backstop, and the retry expires each lease once", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const w = workspace();
    const { a, b } = await w.setup();
    const clock = await w.useClock();
    await w.claim(a, "migrations", 5 * MIN);
    await w.claim(b, "db:schema", 5 * MIN);
    clock.now += 6 * MIN;

    // The second deletion of the sweep throws: the first must be rolled back with it.
    await w.inObject((instance) => {
      const store = instance.engine.store;
      const real = store.deleteLease.bind(store);
      let calls = 0;
      store.deleteLease = (id: string) => {
        if (++calls === 2) throw new Error("injected storage failure");
        real(id);
      };
    });
    await expect(runDurableObjectAlarm(w.stub)).rejects.toThrow(/alarm failed and will be retried/);
    expect(errors).toHaveBeenCalledWith("alarm: expiry failed, will retry", expect.objectContaining({ retryCount: 0 }));
    expect(await w.expires()).toEqual([]);
    expect(await w.storedLeases()).toHaveLength(2);
    expect(await w.alarmAt()).toBe(clock.now + EXPIRY_RETRY_MS); // backstop, should the platform stop retrying

    await w.inObject((instance) => {
      delete instance.engine.store.deleteLease;
    });
    expect(await runDurableObjectAlarm(w.stub)).toBe(true);
    const once = await w.expires();
    expect(once).toHaveLength(2);
    expect(new Set(once.map((e) => e.leaseId)).size).toBe(2);
    expect(await w.alarmAt()).toBe(await w.idleAlarm());

    // A duplicate delivery of the same alarm changes nothing.
    await w.inObject((instance) => instance.alarm({ retryCount: 1, isRetry: true }));
    expect(await w.expires()).toEqual(once);
  });

  it("a crash after the expiry committed, before re-arming, is safe: the platform retry re-arms without expiring twice", async () => {
    const w = workspace();
    const { a, b } = await w.setup();
    const clock = await w.useClock();
    const start = clock.now;
    const short = await w.claim(a, "migrations", 5 * MIN);
    await w.claim(b, "db:schema", 20 * MIN);
    clock.now = start + 6 * MIN;

    await w.crashBeforeNextRearm();
    await expect(runDurableObjectAlarm(w.stub)).rejects.toThrow(/crashed before re-arming/);
    expect((await w.expires()).map((e) => e.leaseId)).toEqual([short.id]); // committed

    // The platform retries a failed alarm.
    await w.inObject((instance) => instance.alarm({ retryCount: 1, isRetry: true }));
    expect((await w.expires()).map((e) => e.leaseId)).toEqual([short.id]);
    expect(await w.alarmAt()).toBe(start + 20 * MIN);
  });

  it("a failure while sweeping after a request does not fail the request, and the alarm still covers the lease", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const w = workspace();
    const { a } = await w.setup();
    const clock = await w.useClock();
    await w.inObject((instance) => {
      instance.engine.expireStale = () => {
        delete instance.engine.expireStale;
        throw new Error("injected sweep failure");
      };
    });
    const r = await w.post("claim", { agentId: a, key: "migrations", ttlMs: 5 * MIN, nonce: "n1" });
    expect(r.status).toBe("granted"); // committed before the sweep, so reported as granted
    expect(errors).toHaveBeenCalledWith("expiry after request failed", expect.anything());
    expect(await w.alarmAt()).toBe(clock.now + EXPIRY_RETRY_MS);
  });
});

describe("alarm: requests that commit while an alarm runs", () => {
  it("a lease granted mid-alarm, due earlier than anything else, gets the alarm", async () => {
    const w = workspace();
    const { a, b } = await w.setup();
    const clock = await w.useClock();
    const start = clock.now;
    await w.claim(a, "migrations", 5 * MIN);
    await w.claim(a, "db:schema", 60 * MIN);
    clock.now = start + 6 * MIN;
    await w.duringNextAlarm((engine) => {
      engine.claim({ agentId: b, key: "migrations", ttlMs: MIN, nonce: "mid" });
    });
    expect(await runDurableObjectAlarm(w.stub)).toBe(true);
    expect(await w.alarmAt()).toBe(start + 7 * MIN);
  });

  it("a lease renewed mid-alarm moves the alarm to its new due time", async () => {
    const w = workspace();
    const { a, b } = await w.setup();
    const clock = await w.useClock();
    const start = clock.now;
    await w.claim(a, "migrations", 5 * MIN);
    await w.claim(b, "db:schema", 10 * MIN);
    clock.now = start + 5 * MIN - 1; // early wake: nothing due
    await w.duringNextAlarm((engine) => engine.heartbeat(a)); // migrations now due start + 10 min - 1
    expect(await runDurableObjectAlarm(w.stub)).toBe(true);
    expect(await w.alarmAt()).toBe(start + 10 * MIN - 1);
    expect(await w.expires()).toEqual([]);
  });

  it("the last lease released mid-alarm clears the alarm", async () => {
    const w = workspace();
    const { a, b } = await w.setup();
    const clock = await w.useClock();
    await w.claim(a, "migrations", 5 * MIN);
    const left = await w.claim(b, "db:schema", 10 * MIN);
    clock.now += 6 * MIN;
    await w.duringNextAlarm((engine) => engine.release(b, left.id));
    expect(await runDurableObjectAlarm(w.stub)).toBe(true);
    expect(await w.alarmAt()).toBe(await w.idleAlarm());
    expect((await w.ledger()).filter((e) => e.event === "expire" || e.event === "release")).toHaveLength(2);
  });
});

describe("alarm: eviction and fencing", () => {
  it("survives eviction: a fresh instance sweeps on the stored alarm, and fencing tokens keep increasing", async () => {
    const w = workspace();
    const { a, b } = await w.setup();
    const first = await w.claim(a, "migrations"); // real clock, default 15 min TTL
    const armed = await w.alarmAt();
    expect(armed).toBe(first.heartbeatAt + first.ttlMs);

    // Time passes: the holder stopped heartbeating 16 minutes ago. Then the object is evicted.
    await w.inObject((_i, state) => {
      new SqlStore(state.storage).putLease({ ...first, heartbeatAt: Date.now() - 16 * MIN });
    });
    await evictDurableObject(w.stub);
    expect(await runDurableObjectAlarm(w.stub)).toBe(true);
    expect((await w.expires()).map((e) => e.leaseId)).toEqual([first.id]);
    expect(await w.alarmAt()).toBe(await w.idleAlarm());

    const second = await w.claim(b, "migrations");
    // The holder went quiet 4 minutes ago: stale (over 3 x 60 s), still live, so takeover applies.
    await w.inObject((_i, state) => {
      new SqlStore(state.storage).putLease({ ...second, heartbeatAt: Date.now() - 4 * MIN });
    });
    await evictDurableObject(w.stub);
    const taken = await w.post("takeover", { agentId: a, leaseId: second.id, nonce: "t1", probeConfirmedFree: true });
    expect(taken.status).toBe("granted");
    await evictDurableObject(w.stub);
    const third = await w.claim(b, "db:schema");

    const tokens = [first.fencingToken, second.fencingToken, taken.lease.fencingToken, third.fencingToken];
    expect(tokens).toEqual([...tokens].sort((x, y) => x - y));
    expect(new Set(tokens).size).toBe(4);
  });
});

describe("alarm: live dashboard", () => {
  it("broadcasts each expiry exactly once, across a failed attempt, its retry and a duplicate delivery", async () => {
    const w = workspace();
    const { a } = await w.setup();
    const clock = await w.useClock();
    const live = frames(await w.open());
    await live.next(); // snapshot
    const lease = await w.claim(a, "migrations", 5 * MIN);
    await live.until((f) => f.type === "events" && f.events.some((e: any) => e.event === "claim_granted"));
    clock.now += 6 * MIN;

    await w.crashBeforeNextRearm(); // expiry commits, then the handler throws before broadcasting
    await expect(runDurableObjectAlarm(w.stub)).rejects.toThrow(/crashed before re-arming/);
    await w.inObject((instance) => instance.alarm({ retryCount: 1, isRetry: true }));

    const frame = await live.until((f) => f.type === "events" && f.events.some((e: any) => e.event === "expire"));
    expect(frame.events.filter((e: any) => e.event === "expire")).toEqual([
      expect.objectContaining({ leaseId: lease.id, agentId: a, key: "migrations", fencingToken: lease.fencingToken }),
    ]);
    expect(frame.leases).toEqual([]);

    await w.inObject((instance) => instance.alarm({ retryCount: 2, isRetry: true }));
    await new Promise((r) => setTimeout(r, 100));
    expect(live.pending()).toBe(0);
  });
});
