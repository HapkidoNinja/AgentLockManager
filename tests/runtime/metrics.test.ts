import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { CoordinationEngine } from "../../src/core/engine";
import { METRICS_KEEP_DAYS } from "../../src/core/metrics";
import { SqlStore } from "../../src/do/sql-store";
import worker from "../../src/index";
import { metricsSuite } from "../metrics.suite";

// Pilot metrics (docs/issues/087) in the Workers runtime: the shared cases over SqlStore, then the
// route and the alarm's pruning. Open mode; roles are in tests/runtime-operator/metrics.test.ts.

let counter = 0;

let current: DurableObjectStorage;
describe("metrics over SqlStore", () =>
  metricsSuite(
    () => new SqlStore(current),
    (fn) => {
      const stub = env.COORDINATOR.get(env.COORDINATOR.idFromName(`metrics-sql-${++counter}`));
      return runInDurableObject(stub, (_instance, state) => {
        current = state.storage;
        return fn();
      });
    },
  ));

const ORIGIN = "https://example.test";
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

function workspace() {
  const name = `metrics-${++counter}`;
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
  return { stub, get: (path: string) => call("GET", path), post: (path: string, body: unknown) => call("POST", path, body) };
}

describe("GET metrics", () => {
  it("reports what the routes just did, for the last 7 days by default", async () => {
    const w = workspace();
    await w.post("resources", { key: "migrations", rank: 10 });
    const a = (await w.post("agents", { name: "a" })).body.id;
    const b = (await w.post("agents", { name: "b" })).body.id;
    const held = (await w.post("claim", { agentId: a, key: "migrations", purpose: "do not report me", nonce: "1" })).body;
    expect(held.status).toBe("granted");
    expect((await w.post("claim", { agentId: b, key: "migrations", nonce: "2" })).body.status).toBe("conflict");
    await w.post("release", { agentId: a, leaseId: held.lease.id });

    const res = await w.get("metrics");
    expect(res.status).toBe(200);
    expect(res.body.window.days).toBe(7);
    expect(res.body.totals).toMatchObject({ claimsGranted: 1, conflictsRefused: 1, activeAgents: 2, holds: 1 });
    expect(res.body.totals.medianHoldMs).toBeGreaterThanOrEqual(0);
    expect(res.body.weeks.reduce((n: number, week: any) => n + week.claimsGranted, 0)).toBe(1);
    expect(JSON.stringify(res.body)).not.toMatch(/migrations|do not report me/);
    expect(JSON.stringify(res.body)).not.toContain(a);
  });

  it("takes a window of up to 90 days and refuses anything else with 400", async () => {
    const w = workspace();
    expect((await w.get("metrics?days=90")).body.window.days).toBe(90);
    for (const bad of ["91", "0", "-1", "week", ""]) {
      const res = await w.get(`metrics?days=${bad}`);
      expect(res.status, bad).toBe(400);
      expect(res.body).toMatchObject({ error: "invalid_input", field: "days" });
    }
    expect((await w.post("metrics", {})).status).toBe(404);
  });

  it("keeps the counts after the alarm has pruned the rows they came from", async () => {
    const w = workspace();
    const clock = { now: Date.now() };
    await runInDurableObject(w.stub as DurableObjectStub, (instance: any, state) => {
      instance.engine = new CoordinationEngine(new SqlStore(state.storage), () => clock.now);
    });
    await w.post("settings", { retention: { ledgerMaxAgeMs: HOUR } });
    await w.post("resources", { key: "migrations", rank: 10 });
    const a = (await w.post("agents", { name: "a" })).body.id;
    const held = (await w.post("claim", { agentId: a, key: "migrations", nonce: "1" })).body;
    await w.post("release", { agentId: a, leaseId: held.lease.id });
    const before = (await w.get("metrics?days=30")).body;
    expect(before.totals).toMatchObject({ claimsGranted: 1, holds: 1 });

    clock.now += 2 * HOUR;
    expect(await runDurableObjectAlarm(w.stub)).toBe(true);
    // Every earlier row is gone (the two idle hours also made the agent dark, which is its own row).
    expect((await w.get("ledger")).body.map((e: any) => e.event).filter((e: string) => e !== "agent_dark")).toEqual(["ledger_pruned"]);
    const after = (await w.get("metrics?days=30")).body;
    expect(after.totals).toEqual(before.totals);
    expect(after.coveredFrom).toBe(before.coveredFrom);
  });

  /** A workspace on a test clock where one agent claimed and released, and what its storage holds since. */
  async function usedOnce() {
    const w = workspace();
    const clock = { now: Date.now() };
    const start = clock.now;
    await runInDurableObject(w.stub as DurableObjectStub, (instance: any, state) => {
      instance.engine = new CoordinationEngine(new SqlStore(state.storage), () => clock.now);
    });
    await w.post("resources", { key: "migrations", rank: 10 });
    const agent = (await w.post("agents", { name: "a" })).body.id as string;
    const held = (await w.post("claim", { agentId: agent, key: "migrations", nonce: "1" })).body;
    await w.post("release", { agentId: agent, leaseId: held.lease.id });
    const look = () =>
      runInDurableObject(w.stub as DurableObjectStub, async (_i, state) => ({
        alarm: await state.storage.getAlarm(),
        entries: state.storage.sql.exec<{ value: string }>("SELECT value FROM settings WHERE name LIKE 'metrics_day_%'").toArray().map((r) => r.value),
        ledger: Number(state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM ledger").one().n),
      }));
    /** The moment no report can reach the day of the claim any more. */
    const limit = (Math.floor(start / DAY) + METRICS_KEEP_DAYS) * DAY;
    return { ...w, clock, start, agent, look, limit };
  }

  it("the alarm deletes daily entries past the age limit in an idle workspace (issue 112)", async () => {
    const w = await usedOnce();
    const names = async () => (await w.look()).entries.some((e) => e.includes(w.agent));
    for (const at of [w.start + DAY + 1, w.start + 31 * DAY, w.limit - 1]) {
      w.clock.now = at;
      expect(await runDurableObjectAlarm(w.stub)).toBe(true);
      expect(await names()).toBe(true);
    }
    w.clock.now = w.limit + HOUR; // the last run was a moment ago, and runs are 10 minutes apart
    expect(await runDurableObjectAlarm(w.stub)).toBe(true);
    expect(await names()).toBe(false);
  });

  it("the alarm stops once an idle workspace has nothing left to expire (issue 112)", async () => {
    const w = await usedOnce();
    // Its agent is revoked: retention keeps the agent_dark row of one that is still dark, and comes back for it.
    await w.post("revoke", { agentId: w.agent });
    // From here nobody calls: only the alarm runs, each time at the moment it was set for.
    const wakes: { at: number; named: boolean }[] = [];
    let now = await w.look();
    while (now.alarm !== null) {
      expect(wakes.length, "the idle workspace keeps waking up").toBeLessThan(10);
      w.clock.now = Math.max(w.clock.now, now.alarm);
      expect(await runDurableObjectAlarm(w.stub)).toBe(true);
      now = await w.look();
      wakes.push({ at: w.clock.now, named: now.entries.some((e) => e.includes(w.agent)) });
    }
    expect(now).toEqual({ alarm: null, entries: [], ledger: 0 });
    expect(wakes.find((x) => !x.named && x.at > w.start + 30 * DAY)?.at).toBe(w.limit); // gone at the limit itself
    expect(await runDurableObjectAlarm(w.stub)).toBe(false);
  });
});
