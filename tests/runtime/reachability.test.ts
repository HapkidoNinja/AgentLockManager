import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CoordinationEngine, EXPIRY_RETRY_MS } from "../../src/core/engine";
import { CONTACT_RESOLUTION_MS, DEFAULT_REACHABILITY } from "../../src/core/reachability";
import { SqlStore } from "../../src/do/sql-store";
import worker from "../../src/index";
import { frames } from "./live-frames";

// Reachability (docs/issues/019) in the Workers runtime, open mode: agents going dark are recorded
// from the Durable Object's alarm, and coming back is recorded on contact.
//
// As in alarm.test.ts, the object's engine runs on a test clock that starts at the real time and
// only moves forward, so alarms are always set in the real future and runDurableObjectAlarm fires
// them when the test says so.

const ORIGIN = "https://example.test";
const SEC = 1_000;
const MIN = 60 * SEC;
const HOUR = 60 * MIN;
const { quietAfterMs: QUIET, darkAfterMs: DARK } = DEFAULT_REACHABILITY;
let counter = 0;

afterEach(() => {
  vi.restoreAllMocks();
});

function workspace() {
  const name = `reach-${++counter}`;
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
    return { status: res.status, body: (await res.json()) as any };
  }
  const post = async (path: string, body: unknown) => (await call("POST", path, body)).body;
  const get = async (path: string) => (await call("GET", path)).body;
  const inObject = <R>(fn: (instance: any, state: DurableObjectState) => R | Promise<R>) => runInDurableObject(stub, fn);

  async function useClock() {
    const clock = { now: Date.now() };
    await inObject((instance, state) => {
      instance.engine = new CoordinationEngine(new SqlStore(state.storage), () => clock.now);
    });
    return clock;
  }

  const alarmAt = () => inObject((_i, state) => state.storage.getAlarm());
  const ledger = () => inObject((instance) => instance.engine.ledger(0, 100_000) as any[]);
  const events = async (name: string) => (await ledger()).filter((e) => e.event === name);
  const agentOf = async (id: string) => (await get(`reachability?agentId=${id}`)).agents[0];
  const open = () => worker.fetch(new Request(`${ORIGIN}/v1/workspaces/${name}/live`, { headers: { upgrade: "websocket" } }), env);

  async function setup() {
    await post("resources", { key: "migrations", rank: 10 });
    const a = (await post("agents", { name: "alpha" })).id as string;
    const b = (await post("agents", { name: "bravo" })).id as string;
    return { a, b };
  }

  return { stub, call, post, get, inObject, useClock, alarmAt, ledger, events, agentOf, open, setup };
}

describe("reachability: driven from the alarm", () => {
  it("walks an agent through active, quiet, dark and back, one row per transition, without touching its lease", async () => {
    const w = workspace();
    const clock = await w.useClock();
    const { a, b } = await w.setup();
    const start = clock.now;
    expect(await w.agentOf(a)).toMatchObject({ state: "unseen" });

    // A claim is contact. The lease lasts an hour, so the next wake-up is the agent going dark.
    const claim = await w.post("claim", { agentId: a, key: "migrations", ttlMs: HOUR, nonce: "a1" });
    expect(claim.status).toBe("granted");
    const lease = claim.lease;
    expect(await w.agentOf(a)).toMatchObject({ state: "active", lastContactAt: start, via: "claim", darkAt: start + DARK });
    expect(await w.alarmAt()).toBe(start + DARK);

    clock.now = start + QUIET;
    expect(await w.agentOf(a)).toMatchObject({ state: "quiet" });
    clock.now = start + DARK - 1;
    expect(await runDurableObjectAlarm(w.stub)).toBe(true); // early: nothing recorded, re-armed
    expect(await w.events("agent_dark")).toEqual([]);
    expect(await w.alarmAt()).toBe(start + DARK);

    clock.now = start + DARK;
    expect(await runDurableObjectAlarm(w.stub)).toBe(true);
    expect(await w.events("agent_dark")).toEqual([
      expect.objectContaining({ agentId: a, ts: start + DARK, detail: "no contact for 180s (last via claim); holds 1 live lease(s)" }),
    ]);
    expect(await w.agentOf(a)).toMatchObject({ state: "dark", darkSince: start + DARK, leases: [expect.objectContaining({ id: lease.id })] });
    // Information only: the lease is still live, still held, and its token still validates.
    expect((await w.get("state")).leases).toEqual([lease]);
    expect((await w.post("fence", { key: "migrations", fencingToken: lease.fencingToken })).valid).toBe(true);
    expect((await w.ledger()).filter((e) => ["release", "expire", "takeover"].includes(e.event))).toEqual([]);
    expect(await w.alarmAt()).toBe(start + HOUR); // nothing left to go dark: the lease's expiry

    expect(await runDurableObjectAlarm(w.stub)).toBe(true); // again: never a second row
    expect(await w.events("agent_dark")).toHaveLength(1);

    // Another agent's view: still a conflict. Reachability does not free the lease.
    clock.now += 10 * SEC;
    expect((await w.post("claim", { agentId: b, key: "migrations", nonce: "b1" })).status).toBe("conflict");

    // The holder comes back: one agent_back row, and the alarm is re-planned for its next silence.
    clock.now += 20 * SEC;
    const t = clock.now;
    expect((await w.post("heartbeat", { agentId: a })).map((l: any) => l.id)).toEqual([lease.id]);
    expect(await w.events("agent_back")).toEqual([
      expect.objectContaining({ agentId: a, ts: t, detail: `contact via heartbeat after ${(t - start) / SEC}s without contact` }),
    ]);
    expect(await w.agentOf(a)).toMatchObject({ state: "active", lastContactAt: t });
    expect(await w.alarmAt()).toBe(start + DARK + 10 * SEC + DARK); // b's silence, from its refused claim, comes first
    clock.now += CONTACT_RESOLUTION_MS; // a later contact, past the resolution window
    await w.post("heartbeat", { agentId: a });
    expect(await w.events("agent_back")).toHaveLength(1);
  });

  it("settles when every agent is dark and nothing else is due", async () => {
    const w = workspace();
    const clock = await w.useClock();
    const { a } = await w.setup();
    await w.post("heartbeat", { agentId: a }); // contact without leases
    expect(await w.alarmAt()).toBe(clock.now + DARK);
    clock.now += DARK;
    await runDurableObjectAlarm(w.stub);
    expect(await w.events("agent_dark")).toHaveLength(1);
    const idle = await w.inObject((i) => i.engine.nextPruneAt() ?? null); // only retention, hours or days away
    expect(await w.alarmAt()).toBe(idle);
  });

  it("re-arms a backstop when recording fails, and the retry records each agent once", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const w = workspace();
    const clock = await w.useClock();
    const { a } = await w.setup();
    await w.post("heartbeat", { agentId: a });
    clock.now += DARK;
    await w.inObject((instance) => {
      const engine = instance.engine;
      const real = engine.markDarkAgents.bind(engine);
      engine.markDarkAgents = () => {
        engine.markDarkAgents = real;
        throw new Error("storage hiccup");
      };
    });
    await expect(runDurableObjectAlarm(w.stub)).rejects.toThrow(/alarm failed and will be retried/);
    expect(errors).toHaveBeenCalled();
    expect(await w.alarmAt()).toBe(clock.now + EXPIRY_RETRY_MS); // never spins
    expect(await w.events("agent_dark")).toEqual([]);
    clock.now += EXPIRY_RETRY_MS;
    expect(await runDurableObjectAlarm(w.stub)).toBe(true);
    expect(await w.events("agent_dark")).toHaveLength(1);
  });

  it("takes its thresholds from the workspace settings, and a lower one moves the alarm forward", async () => {
    const w = workspace();
    const clock = await w.useClock();
    const { a } = await w.setup();
    expect((await w.get("settings")).reachability).toEqual(DEFAULT_REACHABILITY);
    await w.post("heartbeat", { agentId: a });
    const contact = clock.now;
    expect(await w.alarmAt()).toBe(contact + DARK);

    clock.now += 5 * SEC;
    const changed = await w.post("settings", { reachability: { quietAfterMs: 15 * SEC, darkAfterMs: 30 * SEC } });
    expect(changed).toEqual({ status: "updated", reachability: { quietAfterMs: 15 * SEC, darkAfterMs: 30 * SEC } });
    expect(await w.alarmAt()).toBe(contact + 30 * SEC);
    expect((await w.events("settings_changed")).map((e) => e.detail)).toEqual([`reachability: quietAfterMs ${QUIET} -> 15000; darkAfterMs ${DARK} -> 30000`]);

    const bad = await w.call("POST", "settings", { reachability: { quietAfterMs: 30 * SEC, darkAfterMs: 20 * SEC } });
    expect(bad.status).toBe(400);
    expect(bad.body).toMatchObject({ error: "invalid_input", field: "darkAfterMs" });
    expect((await w.get("settings")).reachability).toEqual({ quietAfterMs: 15 * SEC, darkAfterMs: 30 * SEC });

    clock.now = contact + 30 * SEC;
    await runDurableObjectAlarm(w.stub);
    expect(await w.agentOf(a)).toMatchObject({ state: "dark", darkSince: contact + 30 * SEC });
  });

  it("a sign-off leaves nothing to wake for, streams the new state, and the next request brings the alarm back (docs/issues/148)", async () => {
    const w = workspace();
    const clock = await w.useClock();
    const { a } = await w.setup();
    const { lease } = await w.post("claim", { agentId: a, key: "migrations", nonce: "n1" });
    expect(await w.post("sign-off", { agentId: a })).toMatchObject({ status: "holding", leases: [{ id: lease.id }] });
    expect(await w.alarmAt()).toBe(clock.now + DARK);
    const live = frames(await w.open());
    await live.next();

    const at = clock.now;
    expect(await w.post("sign-off", { agentId: a, releaseLeaseIds: [lease.id] })).toMatchObject({ status: "signed_off", signedOffAt: at, released: [{ id: lease.id }] });
    const frame = await live.until((f) => f.events?.some((e: any) => e.event === "agent_signed_off"));
    expect(frame.reachability.agents.find((x: any) => x.agentId === a)).toMatchObject({ state: "signed_off", signedOffAt: at, leases: [] });
    clock.now += DARK; // an alarm that is set already is left to ring once, as after a release
    await runDurableObjectAlarm(w.stub);
    expect(await w.alarmAt()).toBe(await w.inObject((i) => i.engine.nextPruneAt() ?? null)); // then only retention, hours or days away
    clock.now += 48 * HOUR;
    await runDurableObjectAlarm(w.stub);
    expect(await w.agentOf(a)).toMatchObject({ state: "signed_off" });
    expect(await w.events("agent_dark")).toEqual([]);

    await w.post("heartbeat", { agentId: a });
    expect(await w.agentOf(a)).toMatchObject({ state: "active" });
    expect(await w.events("agent_back")).toHaveLength(1);
    expect(await w.alarmAt()).toBe(clock.now + DARK);
    live.ws.close();
  });

  it("streams reachability to the dashboard, names quoted, and pushes the agent_dark row from the alarm", async () => {
    const w = workspace();
    const clock = await w.useClock();
    const { a, b } = await w.setup();
    await w.post("heartbeat", { agentId: a });
    const live = frames(await w.open());
    const snap = await live.next();
    expect(snap.type).toBe("snapshot");
    expect(snap.reachability).toMatchObject({ quietAfterMs: QUIET, darkAfterMs: DARK });
    expect(snap.reachability.agents).toEqual([
      expect.objectContaining({ agentId: a, name: { untrusted_text: "alpha" }, state: "active" }),
      expect.objectContaining({ agentId: b, name: { untrusted_text: "bravo" }, state: "unseen" }),
    ]);

    clock.now += DARK;
    await runDurableObjectAlarm(w.stub);
    const frame = await live.until((f) => f.events?.some((e: any) => e.event === "agent_dark"));
    expect(frame.reachability.agents[0]).toMatchObject({ agentId: a, state: "dark" });
    live.ws.close();
  });
});
