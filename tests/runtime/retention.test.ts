import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CoordinationEngine } from "../../src/core/engine";
import { METRICS_KEEP_DAYS } from "../../src/core/metrics";
import { DEFAULT_REACHABILITY } from "../../src/core/reachability";
import { DEFAULT_RETENTION, PRUNE_BATCH, PRUNE_CONTINUE_MS, PRUNE_INTERVAL_MS } from "../../src/core/retention";
import { DEFAULT_WAIT_QUEUE, DEFAULT_WAITING } from "../../src/core/waiting";
import { SqlStore } from "../../src/do/sql-store";
import worker from "../../src/index";

// Ledger and nonce retention (docs/issues/020) in the Workers runtime: the settings routes, and
// pruning driven from the Durable Object's alarm. Open mode, one workspace per test.
//
// As in alarm.test.ts, the object's engine runs on a test clock that starts at the real time and
// only moves forward, so alarms are always set in the real future and runDurableObjectAlarm fires
// them when the test says so.

const ORIGIN = "https://example.test";
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** When the pilot metrics counted for the day of `at` pass their age limit (docs/issues/112). */
const metricsExpiry = (at: number) => (Math.floor(at / DAY) + METRICS_KEEP_DAYS) * DAY;
let counter = 0;

afterEach(() => {
  vi.restoreAllMocks();
});

function workspace() {
  const name = `retention-${++counter}`;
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
  const post = (path: string, body: unknown) => call("POST", path, body);
  const get = (path: string) => call("GET", path);
  const inObject = <R>(fn: (instance: any, state: DurableObjectState) => R | Promise<R>) => runInDurableObject(stub, fn);

  async function useClock() {
    const clock = { now: Date.now() };
    await inObject((instance, state) => {
      instance.engine = new CoordinationEngine(new SqlStore(state.storage), () => clock.now);
    });
    return clock;
  }

  const alarmAt = () => inObject((_i, state) => state.storage.getAlarm());
  /** The whole ledger. (The route returns at most 500 events a read.) */
  const ledger = () => inObject((instance) => instance.engine.ledger(0, 100_000) as any[]);
  const events = async (name: string) => (await ledger()).filter((e) => e.event === name);
  /** Rows the engine adds straight to the ledger, as if a busy workspace had written them. */
  const fill = (count: number) =>
    inObject((instance) => { for (let i = 0; i < count; i++) instance.engine.registerAgent(`filler-${++counter}`); });
  const runAlarm = () => runDurableObjectAlarm(stub);

  return { stub, post, get, inObject, useClock, alarmAt, ledger, events, fill, runAlarm };
}

describe("retention in the workspace settings", () => {
  it("reads the defaults, changes them in part, and records the change in the ledger", async () => {
    const w = workspace();
    expect((await w.get("settings")).body).toEqual({ pathCase: "sensitive", mergeGate: "off", retention: DEFAULT_RETENTION, reachability: DEFAULT_REACHABILITY, requireGithubBinding: false, waiting: DEFAULT_WAITING, waitQueue: DEFAULT_WAIT_QUEUE });

    const set = await w.post("settings", { retention: { ledgerMaxRows: 5000, ledgerMaxAgeMs: null } });
    const policy = { ...DEFAULT_RETENTION, ledgerMaxRows: 5000, ledgerMaxAgeMs: null };
    expect(set).toEqual({ status: 200, body: { status: "updated", retention: policy } });
    expect((await w.get("settings")).body).toEqual({ pathCase: "sensitive", mergeGate: "off", retention: policy, reachability: DEFAULT_REACHABILITY, requireGithubBinding: false, waiting: DEFAULT_WAITING, waitQueue: DEFAULT_WAIT_QUEUE });
    expect(await w.events("settings_changed")).toEqual([
      expect.objectContaining({ detail: `retention: ledgerMaxAgeMs ${DEFAULT_RETENTION.ledgerMaxAgeMs} -> none; ledgerMaxRows ${DEFAULT_RETENTION.ledgerMaxRows} -> 5000` }),
    ]);
    // The same request again changes nothing and writes nothing.
    expect((await w.post("settings", { retention: { ledgerMaxRows: 5000 } })).body.status).toBe("unchanged");
    expect(await w.events("settings_changed")).toHaveLength(1);
  });

  it("refuses bad values with 400 and the field, and changes nothing", async () => {
    const w = workspace();
    const bad = await w.post("settings", { retention: { ledgerMaxRows: 5 } });
    expect(bad.status).toBe(400);
    expect(bad.body).toMatchObject({ error: "invalid_input", field: "ledgerMaxRows" });
    expect((await w.post("settings", { retention: { surprise: true } })).body).toMatchObject({ field: "surprise" });
    expect((await w.post("settings", { pathCase: "insensitive", retention: { nonceWindowMs: 1 } })).status).toBe(400);
    expect((await w.get("settings")).body).toEqual({ pathCase: "sensitive", mergeGate: "off", retention: DEFAULT_RETENTION, reachability: DEFAULT_REACHABILITY, requireGithubBinding: false, waiting: DEFAULT_WAITING, waitQueue: DEFAULT_WAIT_QUEUE }); // not even the path case
    expect(await w.events("settings_changed")).toEqual([]);
  });
});

describe("alarm: ledger age limit", () => {
  it("prunes old rows from the alarm only, never on a request, and writes a summary", async () => {
    const w = workspace();
    const clock = await w.useClock();
    const start = clock.now;
    await w.post("settings", { retention: { ledgerMaxAgeMs: 2 * HOUR } });
    await w.post("resources", { key: "migrations", rank: 10 });
    await w.fill(5);
    const oldCount = (await w.ledger()).length;
    expect(await w.alarmAt()).toBe(start + 2 * HOUR + 1); // the oldest row passes the limit

    clock.now = start + 3 * HOUR;
    await w.post("resources", { key: "db:schema", rank: 20 }); // a request that commits
    expect(await w.events("ledger_pruned")).toEqual([]); // not on the request path
    expect((await w.ledger()).length).toBe(oldCount + 1);
    expect(await w.alarmAt()).toBeLessThanOrEqual(clock.now); // due, so the alarm is set for it

    expect(await w.runAlarm()).toBe(true);
    const after = await w.ledger();
    expect(after.map((e) => e.event)).toEqual(["resource_defined", "ledger_pruned"]);
    expect(after[0]).toMatchObject({ ts: clock.now, key: "db:schema" });
    expect(after[1].detail).toBe(`deleted ${oldCount} ledger row(s), seq 1 to ${oldCount}; 0 nonce result(s)`);
    // Next: the fresh rows age out, in 2 h. Nothing sooner.
    expect(await w.alarmAt()).toBe(start + 3 * HOUR + 2 * HOUR + 1);
  });

  it("a settled workspace goes quiet: the last summary is deleted silently and the alarm clears", async () => {
    const w = workspace();
    const clock = await w.useClock();
    const start = clock.now;
    await w.post("settings", { retention: { ledgerMaxAgeMs: HOUR, ledgerMaxRows: null } });
    clock.now = start + 2 * HOUR;
    await w.runAlarm();
    expect((await w.ledger()).map((e) => e.event)).toEqual(["ledger_pruned"]);
    clock.now = start + 4 * HOUR;
    await w.runAlarm();
    expect(await w.ledger()).toEqual([]);
    expect(await w.alarmAt()).toBe(metricsExpiry(start)); // only the pilot metrics are left to expire
    clock.now = metricsExpiry(start) + DAY; // past midnight too, in case the hours above crossed it
    await w.runAlarm();
    expect(await w.alarmAt()).toBeNull();
    expect(await w.runAlarm()).toBe(false);
  });
});

describe("alarm: ledger row cap", () => {
  it("trims to the newest N rows whatever their age, and then has only its metrics left to expire", async () => {
    const w = workspace();
    const clock = await w.useClock();
    clock.now += DAY; // due "now" must still be in the real future, or the runtime fires the alarm by itself
    await w.post("settings", { retention: { ledgerMaxRows: 1000, ledgerMaxAgeMs: null } });
    await w.fill(1100);
    await w.post("resources", { key: "migrations", rank: 10 }); // a commit arms the alarm
    expect(await w.alarmAt()).toBe(clock.now); // over the cap: due at once

    await w.runAlarm();
    const rows = await w.ledger();
    expect(rows).toHaveLength(1000);
    expect(rows[rows.length - 1].event).toBe("ledger_pruned");
    expect(rows[0].seq).toBe(rows[rows.length - 1].seq - 999);
    expect(await w.alarmAt()).toBe(metricsExpiry(clock.now));
  });
});

describe("alarm: batches", () => {
  it("continues in batches of PRUNE_BATCH, one second apart, until the backlog is gone", async () => {
    const w = workspace();
    const clock = await w.useClock();
    const start = clock.now;
    await w.post("settings", { retention: { ledgerMaxAgeMs: HOUR, ledgerMaxRows: null } });
    const backlog = PRUNE_BATCH * 2 + 100;
    await w.fill(backlog);
    clock.now = start + 2 * HOUR;
    await w.fill(3); // fresh rows
    const total = (await w.ledger()).length;

    expect(await w.runAlarm()).toBe(true);
    expect((await w.ledger()).length).toBe(total - PRUNE_BATCH + 1);
    expect(await w.alarmAt()).toBe(clock.now + PRUNE_CONTINUE_MS); // more to do: continue at once

    // Fired early, by the clock: nothing is deleted.
    expect(await w.runAlarm()).toBe(true);
    expect((await w.ledger()).length).toBe(total - PRUNE_BATCH + 1);

    clock.now += PRUNE_CONTINUE_MS;
    await w.runAlarm();
    expect(await w.alarmAt()).toBe(clock.now + PRUNE_CONTINUE_MS);
    clock.now += PRUNE_CONTINUE_MS;
    await w.runAlarm(); // the rest: the first settings_changed row and 100 fillers were left

    const left = await w.ledger();
    expect(left.filter((e) => e.event === "agent_registered")).toHaveLength(3);
    expect(left.filter((e) => e.event === "ledger_pruned")).toHaveLength(3);
    expect(left).toHaveLength(6);
    expect(await w.alarmAt()).toBe(start + 2 * HOUR + HOUR + 1); // back to waiting for the fresh rows to age
  });
});

describe("alarm: protected rows", () => {
  it("keeps the rows of a live lease, and the rows the merge check has not read", async () => {
    const w = workspace();
    const clock = await w.useClock();
    const start = clock.now;
    await w.post("settings", { retention: { ledgerMaxAgeMs: HOUR } });
    await w.post("resources", { key: "migrations", rank: 10 });
    const agent = (await w.post("agents", { name: "holder" })).body.id as string;
    const lease = (await w.post("claim", { agentId: agent, key: "migrations", ttlMs: 3 * DAY, nonce: "p1" })).body.lease;
    await w.fill(4);
    const afterClaim = (await w.ledger()).map((e) => e.seq);
    const unreadFrom = afterClaim[afterClaim.length - 2]; // the last two filler rows are "unread"

    await w.inObject((instance) => { instance.github.unreadFrom = () => unreadFrom; });
    clock.now = start + 2 * HOUR;
    await w.post("heartbeat", { agentId: agent }); // keeps the lease live; also a fresh row
    await w.runAlarm();

    const kept = await w.ledger();
    expect(kept.filter((e) => e.leaseId === lease.id).map((e) => e.event)).toEqual(["claim_granted"]);
    expect(kept.filter((e) => e.seq >= unreadFrom && e.event === "agent_registered")).toHaveLength(2);
    expect(kept.some((e) => e.event === "resource_defined")).toBe(false);
    expect(kept.some((e) => e.event === "ledger_pruned")).toBe(true);

    // The reader catches up and the lease ends: the next run takes the rest.
    await w.inObject((instance) => { instance.github.unreadFrom = () => undefined; });
    await w.post("release", { agentId: agent, leaseId: lease.id });
    clock.now += PRUNE_INTERVAL_MS + 1;
    await w.runAlarm();
    const rest = await w.ledger();
    expect(rest.filter((e) => e.event === "claim_granted")).toEqual([]);
    expect(rest.filter((e) => e.event === "agent_registered" && e.seq < unreadFrom + 2)).toEqual([]);
  });
});

describe("alarm: nonce results", () => {
  it("replays a retry inside the window; a retry after the window and a prune is a new request", async () => {
    const w = workspace();
    const clock = await w.useClock();
    const start = clock.now;
    await w.post("resources", { key: "migrations", rank: 10 });
    const agent = (await w.post("agents", { name: "a" })).body.id as string;
    const first = (await w.post("claim", { agentId: agent, key: "migrations", nonce: "retry" })).body;
    expect(first.status).toBe("granted");
    await w.post("release", { agentId: agent, leaseId: first.lease.id });

    clock.now = start + DAY - 1000;
    expect((await w.post("claim", { agentId: agent, key: "migrations", nonce: "retry" })).body).toEqual(first); // the original answer

    clock.now = start + DAY + 1000;
    await w.runAlarm();
    expect(await w.inObject((_i, state) => new SqlStore(state.storage).getNonceResult(agent, "retry"))).toBeUndefined();
    const again = (await w.post("claim", { agentId: agent, key: "migrations", nonce: "retry" })).body;
    expect(again.status).toBe("granted");
    expect(again.lease.id).not.toBe(first.lease.id);
    expect(again.lease.fencingToken).toBeGreaterThan(first.lease.fencingToken);
  });
});

describe("alarm: faults", () => {
  it("a failing prune does not stop expiry or the re-arm, and is held off for a while", async () => {
    const w = workspace();
    const clock = await w.useClock();
    const start = clock.now;
    await w.post("resources", { key: "migrations", rank: 10 });
    const agent = (await w.post("agents", { name: "a" })).body.id as string;
    const lease = (await w.post("claim", { agentId: agent, key: "migrations", ttlMs: 5 * 60_000, nonce: "x" })).body.lease;
    await w.inObject((instance) => {
      instance.engine.pruneRetention = () => { throw new Error("disk on fire"); };
    });
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});

    clock.now = start + 6 * 60_000;
    expect(await w.runAlarm()).toBe(true); // does not throw
    expect(logged).toHaveBeenCalledWith("alarm: retention pruning failed", expect.objectContaining({ error: "Error", at: expect.any(String) }));
    expect((await w.ledger()).filter((e) => e.event === "expire").map((e) => e.leaseId)).toEqual([lease.id]);
    expect((await w.get("state")).body.leases).toEqual([]);
    const next = await w.alarmAt();
    expect(next).toBeGreaterThan(clock.now); // held off, not spinning
  });
});

describe("SqlStore upgrade", () => {
  it("adds the nonce time stamp to an old table and stamps what is there with the upgrade time", async () => {
    const w = workspace();
    await w.inObject((_i, state) => {
      const sql = state.storage.sql;
      sql.exec("DROP INDEX IF EXISTS nonces_ts");
      sql.exec("DROP TABLE nonces");
      sql.exec("CREATE TABLE nonces (agent_id TEXT NOT NULL, nonce TEXT NOT NULL, result TEXT NOT NULL, PRIMARY KEY (agent_id, nonce))");
      sql.exec("INSERT INTO nonces (agent_id, nonce, result) VALUES ('a', 'old', '{}')");
    });
    const before = Date.now();
    const stamp = await w.inObject((_i, state) => {
      const store = new SqlStore(state.storage);
      new SqlStore(state.storage); // opening again must not fail or restamp
      return { ts: store.oldestNonceAt(), result: store.getNonceResult("a", "old") };
    });
    expect(stamp.result).toBe("{}");
    expect(stamp.ts).toBeGreaterThanOrEqual(before);
    expect(stamp.ts).toBeLessThanOrEqual(Date.now());
  });
});
