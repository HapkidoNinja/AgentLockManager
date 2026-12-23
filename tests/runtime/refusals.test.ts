import { env, evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { REFUSAL_LIMITS } from "../../src/core/refusals";
import type { Lease } from "../../src/core/types";
import { SqlStore } from "../../src/do/sql-store";
import worker from "../../src/index";
import { frames } from "./live-frames";

// Reports of refused writes (docs/issues/130) through the real Worker, the workspace's Durable Object and its SQLite
// storage, in open mode. The rules are tested over both stores in tests/refusal.suite.ts, access in tests/redteam/.

const ORIGIN = "https://example.test";
const MIN = 60_000;
let counter = 0;

async function workspace() {
  const name = `refusals-${++counter}`;
  const stub = env.COORDINATOR.get(env.COORDINATOR.idFromName(name));
  async function call(method: string, path: string, body?: unknown) {
    const init = { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) };
    const res = await worker.fetch(new Request(`${ORIGIN}/v1/workspaces/${name}/${path}`, init), env);
    return { status: res.status, body: (await res.json()) as any };
  }
  const post = (path: string, body: unknown) => call("POST", path, body);
  const get = (path: string) => call("GET", path);
  const agent = async (agentName: string, meta?: Record<string, string>) => (await post("agents", { name: agentName, meta })).body.id as string;
  const inObject = <R>(fn: (instance: any, state: DurableObjectState) => R | Promise<R>) => runInDurableObject(stub, fn);
  /** Its last heartbeat was `ms` ago, as time passing would have it. */
  const quiet = (lease: Lease, ms: number) => inObject((_i, state) => new SqlStore(state.storage).putLease({ ...lease, heartbeatAt: Date.now() - ms }));
  const open = () => worker.fetch(new Request(`${ORIGIN}/v1/workspaces/${name}/live`, { headers: { upgrade: "websocket" } }), env);
  /** Every row of every table but the reports' own. */
  const stored = () =>
    inObject((_i, state) => {
      const { sql } = state.storage;
      const tables = sql.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'").toArray().map((t) => t.name);
      return Object.fromEntries(tables.filter((t) => !/^(sqlite_|_cf_|write_refusals$)/.test(t)).map((t) => [t, sql.exec(`SELECT * FROM "${t}"`).toArray()]));
    });
  await post("resources", { key: "migrations", rank: 10 });
  const [a, b, db] = [await agent("writer a"), await agent("writer b"), await agent("orders database", { resource: "trusted" })];
  const claim = async (agentId: string, key = "migrations") => (await post("claim", { agentId, key, nonce: crypto.randomUUID() })).body.lease as Lease;
  return { stub, post, get, agent, inObject, quiet, open, stored, claim, a, b, db };
}

describe("a refused write (docs/issues/130)", () => {
  it("after a takeover, is on the dashboard at once with who, what and why, and in a later snapshot", async () => {
    const w = await workspace();
    const old = await w.claim(w.a);
    await w.quiet(old, 4 * MIN);
    const now = (await w.post("takeover", { agentId: w.b, leaseId: old.id, probeConfirmedFree: true, nonce: "t" })).body.lease as Lease;
    const live = frames(await w.open());
    expect(await live.next()).toMatchObject({ type: "snapshot", refusals: [] });

    // The old holder writes with its old token. The database refuses it and says so.
    const sent = { agentId: w.db, key: "migrations", fencingToken: old.fencingToken, reason: "stale_token", nonce: "r1" };
    const reply = await w.post("write-refused", sent);
    expect(reply).toEqual({ status: 200, body: { id: expect.any(String), reportedAt: expect.any(Number), finding: "superseded", confidence: "verified" } });

    const refusal = {
      seq: 1, ...reply.body, key: "migrations", reason: "stale_token", fencingToken: old.fencingToken, leaseId: old.id,
      attemptedBy: { agentId: w.a, source: "alm" }, enforcementPoint: w.db, currentLeaseId: now.id,
    };
    expect(await live.next()).toEqual({ type: "refusal", serverTime: expect.any(Number), refusal });

    // A retry is answered the same and shown once: the next frame is the next commit's.
    expect(await w.post("write-refused", sent)).toEqual(reply);
    await w.post("resources", { key: "deploys", rank: 20 });
    expect((await live.next()).type).toBe("events");
    expect(live.pending()).toBe(0);

    expect(await frames(await w.open()).next()).toMatchObject({ type: "snapshot", refusals: [refusal] });
    expect((await w.get("write-refused")).body).toEqual({ reports: [refusal] });
    // Stored, so it is still there when the object starts again.
    await evictDurableObject(w.stub);
    expect((await w.get("write-refused?limit=1")).body).toEqual({ reports: [refusal], nextBefore: 1 });
  });

  it("changes nothing else that is stored: no ledger row, no contact, and no sweep of a lapsed lease", async () => {
    const w = await workspace();
    const lease = await w.claim(w.a);
    await w.quiet(lease, 60 * MIN); // past its TTL. The alarm for it is still set for later.
    const before = await w.stored();
    expect(before.leases).toHaveLength(1);
    const reply = await w.post("write-refused", { agentId: w.db, key: "migrations", fencingToken: lease.fencingToken, reason: "expired_lease", nonce: "r1" });
    expect(reply.body).toMatchObject({ finding: "expired", confidence: "verified" });
    expect((await w.post("write-refused", { agentId: w.db, key: "migrations", fencingToken: 1, reason: "other", nonce: "r2", diff: "+ secret" })).status).toBe(400);
    expect(await w.stored()).toEqual(before);
    // Any other request of the same agent is contact, so the comparison would show it.
    await w.post("heartbeat", { agentId: w.db });
    expect((await w.stored()).contacts).not.toEqual(before.contacts);
  });

  it("refuses an unknown field, a missing nonce and an unknown key with 400 and the field, and stores nothing", async () => {
    const w = await workspace();
    const ok = { agentId: w.db, key: "migrations", fencingToken: null, reason: "missing_token", nonce: "r1" };
    const { nonce: _n, ...noNonce } = ok;
    const { fencingToken: _t, ...noToken } = ok;
    for (const [field, body] of [["body", { ...ok, snippet: "x" }], ["nonce", noNonce], ["key", { ...ok, key: "elsewhere" }], ["fencingToken", noToken]] as const) {
      expect(await w.post("write-refused", body)).toMatchObject({ status: 400, body: { error: "invalid_input", field } });
    }
    expect((await w.get("write-refused?limit=0")).status).toBe(400);
    expect((await w.get("write-refused")).body).toEqual({ reports: [] });
  });

  it("is deleted by the alarm after 30 days, and then nothing wakes the workspace", async () => {
    const w = await workspace();
    const alarm = () => w.inObject((_i, state) => state.storage.getAlarm());
    // Nobody is left to go dark, so nothing but the report can need the alarm.
    await w.inObject((_i, state) => { state.storage.sql.exec("DELETE FROM contacts"); state.storage.sql.exec("DELETE FROM ledger"); return state.storage.deleteAlarm(); });
    await w.post("write-refused", { agentId: w.db, key: "migrations", fencingToken: null, reason: "missing_token", nonce: "r1" });
    const due = (await alarm())!;
    expect(due).toBeGreaterThan(Date.now() + REFUSAL_LIMITS.maxAgeMs - 1);
    expect(due).toBeLessThanOrEqual(Date.now() + REFUSAL_LIMITS.maxAgeMs + 24 * 60 * MIN);

    // An earlier alarm deletes nothing, and plans this one again.
    await runDurableObjectAlarm(w.stub);
    expect(await alarm()).toBe(due);
    expect((await w.get("write-refused")).body.reports).toHaveLength(1);

    // A fault in deleting stops nothing, and does not spin the alarm.
    await w.inObject((_i, state) => {
      state.storage.sql.exec("UPDATE write_refusals SET ts = ts - ?", REFUSAL_LIMITS.maxAgeMs + 24 * 60 * MIN);
      state.storage.sql.exec("CREATE TRIGGER stop BEFORE DELETE ON write_refusals BEGIN SELECT RAISE(ABORT, 'stopped'); END");
      return state.storage.setAlarm(Date.now() + 60 * MIN);
    });
    await runDurableObjectAlarm(w.stub);
    expect((await alarm())! - Date.now()).toBeGreaterThan(20_000);
    await w.inObject((instance, state) => { state.storage.sql.exec("DROP TRIGGER stop"); instance.refusalRetryAt = 0; });
    await runDurableObjectAlarm(w.stub);
    expect(await w.inObject((_i, state) => state.storage.sql.exec("SELECT COUNT(*) AS n FROM write_refusals").one().n)).toBe(0);
    expect(await alarm()).toBeNull();
  });

  it("closes a socket whose credential is gone instead of sending it the report", async () => {
    const w = await workspace();
    const live = frames(await w.open());
    await live.next();
    await w.inObject((_i, state) => state.getWebSockets().forEach((s) => s.serializeAttachment({ cursor: 0, credential: { kind: "token", hash: "gone" } })));
    await w.post("write-refused", { agentId: w.db, key: "migrations", fencingToken: null, reason: "missing_token", nonce: "r1" });
    expect(await live.closed()).toBe(1008);
    expect(live.pending()).toBe(0);
  });

  it("works in a workspace from before reports existed, and reads no more than its indexes need", async () => {
    const w = await workspace();
    await w.inObject((_i, state) => void state.storage.sql.exec("DROP TABLE write_refusals"));
    await evictDurableObject(w.stub);
    expect((await w.post("write-refused", { agentId: w.db, key: "migrations", fencingToken: null, reason: "missing_token", nonce: "r1" })).status).toBe(200);
    const plans = await w.inObject((_i, state) =>
      [
        "SELECT seq, report FROM write_refusals WHERE reporter = 'a' AND nonce = 'n'",
        "SELECT seq, report FROM write_refusals WHERE seq < 9 AND ts > 1 ORDER BY seq DESC LIMIT 5",
        "SELECT MIN(ts) AS ts FROM write_refusals",
        "DELETE FROM write_refusals WHERE ts <= 5",
        "SELECT seq FROM write_refusals WHERE trusted = 1 ORDER BY seq DESC LIMIT 1 OFFSET 1000",
      ].map((q) => state.storage.sql.exec(`EXPLAIN QUERY PLAN ${q}`).toArray().map((r) => String(r.detail)).join("; ")),
    );
    for (const plan of plans) expect(plan).toMatch(/USING (COVERING )?(INDEX|INTEGER PRIMARY KEY)/);
  });
});
