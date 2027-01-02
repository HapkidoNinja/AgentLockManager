import { env, evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { APPROVAL_LIMITS } from "../../src/core/approvals";
import type { CoordinationEngine } from "../../src/core/engine";
import { METRICS_KEEP_DAYS, rollUpMetrics } from "../../src/core/metrics";
import type { PointInTime } from "../../src/do/restore";
import { SqlStore } from "../../src/do/sql-store";
import worker from "../../src/index";
import { FakeGitHub } from "../github-fake";
import { fixture, REPO } from "../github-fixtures";
import { frames, openWithTicket } from "../runtime/live-frames";

// Point-in-time restore of a workspace (docs/issues/078) through the real Worker, registry, Coordinators and SQLite.
// Local storage keeps no history (Cloudflare documents that the bookmark API does not work locally), so FakeHistory
// stands in for the three platform calls: a snapshot holds every table, with its AUTOINCREMENT state, and every
// key-value entry, and a restore replaces the storage with one. Stopping, restarting (a real ctx.abort) and making
// the restored state safe are the service's own code. The real calls are exercised by the staging drill.

const OPERATOR = env.API_TOKEN as string;
const ORIGIN = "https://alm.example.test";
const MINUTE = 60_000;
let counter = 0;

type Reply = { status: number; body: any };
async function api(method: string, path: string, token?: string, body?: unknown, withEnv: typeof env = env): Promise<Reply> {
  const headers: Record<string, string> = { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body === undefined ? {} : { "content-type": "application/json" }) };
  const res = await worker.fetch(new Request(`${ORIGIN}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }), withEnv);
  return { status: res.status, body: await res.json().catch(() => null) };
}
const post = (path: string, token: string | undefined, body: unknown = {}) => api("POST", path, token, body);
const get = (path: string, token?: string) => api("GET", path, token);

const registry = () => env.TENANTS.get(env.TENANTS.idFromName("registry"));

interface Snapshot { bookmark: string; at: number; tables: { name: string; sql: string; rows: Record<string, SqlStorageValue>[] }[]; indexes: string[]; kv: [string, unknown][] }

class FakeHistory implements PointInTime {
  snapshots: Snapshot[] = [];
  private n = 0;
  private storage!: DurableObjectStorage;
  constructor(readonly name: string) {}
  stub() { return env.COORDINATOR.get(env.COORDINATOR.idFromName(this.name)); }
  /** Puts this in place of the platform's calls in the instance now running. */
  attach() {
    return runInDurableObject(this.stub(), (instance, state) => {
      this.storage = state.storage;
      (instance as any).restore.pointInTime = this;
    });
  }
  /** Keeps the state as it is now, as the state `minutesAgo`. */
  async save(minutesAgo: number) {
    await runInDurableObject(this.stub(), (_i, state) => {
      this.storage = state.storage;
      this.take(Date.now() - minutesAgo * MINUTE);
    });
  }
  private bookmark() { return String(++this.n).padStart(8, "0"); }
  private take(at: number): string {
    const sql = this.storage.sql;
    const master = sql.exec<{ type: string; name: string; sql: string }>("SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite%' AND name NOT LIKE '\\_cf%' ESCAPE '\\'").toArray();
    const bookmark = this.bookmark();
    this.snapshots.push({
      bookmark, at, kv: [...this.storage.kv.list()], indexes: master.filter((m) => m.type === "index").map((m) => m.sql),
      tables: master.filter((m) => m.type === "table").map((m) => ({ name: m.name, sql: m.sql, rows: sql.exec(`SELECT * FROM ${m.name}`).toArray() })),
    });
    return bookmark;
  }
  async current() { return this.bookmark(); }
  async forTime(at: number) {
    const found = this.snapshots.filter((s) => s.at <= at + 1000).sort((a, b) => b.at - a.at)[0];
    if (!found) throw new Error("no history that far back");
    return found.bookmark;
  }
  async onRestart(bookmark: string) {
    const target = this.snapshots.find((s) => s.bookmark === bookmark)!;
    const undo = this.take(Date.now());
    const { sql, kv } = this.storage;
    for (const t of sql.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite%' AND name NOT LIKE '\\_cf%' ESCAPE '\\'").toArray()) sql.exec(`DROP TABLE ${t.name}`);
    for (const t of target.tables) {
      sql.exec(t.sql);
      for (const row of t.rows) sql.exec(`INSERT INTO ${t.name} (${Object.keys(row).join(",")}) VALUES (${Object.keys(row).map(() => "?").join(",")})`, ...Object.values(row));
    }
    for (const s of target.indexes) sql.exec(s);
    for (const [k] of [...kv.list()]) kv.delete(k);
    for (const [k, v] of target.kv) kv.put(k, v);
    return undo;
  }
}

interface Ws { tenant: string; name: string; base: string; restore: string; admin: string; history: FakeHistory }

/** A default-tenant workspace: the operator administers it, and the registry holds no record of it. */
async function defaultWs(name = `restore-${++counter}`): Promise<Ws> {
  const base = `/v1/workspaces/${name}`;
  for (const key of ["res:a", "res:b"]) expect((await post(`${base}/resources`, OPERATOR, { key, rank: 10 })).status).toBe(200);
  return { tenant: "default", name, base, restore: `/v1/tenants/default/workspaces/${name}/restore`, admin: OPERATOR, history: new FakeHistory(name) };
}

/** A tenant's workspace, made to look an hour old: a restore may not aim before it was created. */
async function tenantWs(name = "main"): Promise<Ws & { cred: string }> {
  const tenant = `rst${++counter}x${Math.random().toString(36).slice(2, 6)}`;
  const { code } = (await post("/v1/tenants", OPERATOR, { id: tenant, reason: "test" })).body.enrollment;
  const cred = (await post(`/v1/tenants/${tenant}/enroll`, undefined, { code })).body.credential as string;
  expect((await post(`/v1/tenants/${tenant}/workspaces`, cred, { name })).status).toBe(201);
  await age(tenant, 60);
  const base = `/v1/tenants/${tenant}/workspaces/${name}`;
  expect((await post(`${base}/resources`, cred, { key: "res:a", rank: 10 })).status).toBe(200);
  return { tenant, name, base, restore: `${base}/restore`, admin: cred, cred, history: new FakeHistory(`${tenant}:${name}`) };
}
const age = (tenant: string, minutes: number) =>
  runInDurableObject(registry(), (_i, s) => {
    s.storage.sql.exec("UPDATE workspaces SET record = json_set(record, '$.createdAt', ?) WHERE tenant_id = ?", Date.now() - minutes * MINUTE, tenant);
  });

const agent = async (ws: Ws, name: string) => {
  const r = await post(`${ws.base}/agents`, ws.admin, { name });
  return { id: r.body.id as string, token: r.body.token as string };
};
const claim = (ws: Ws, token: string, key: string, nonce: string = crypto.randomUUID()) => post(`${ws.base}/claim`, token, { key, nonce });
async function granted(ws: Ws, token: string, key: string): Promise<{ id: string; fencingToken: number }> {
  const r = await claim(ws, token, key);
  expect(r.body.status, JSON.stringify(r.body)).toBe("granted");
  return r.body.lease;
}
async function restore(ws: Ws, body: unknown = { minutesAgo: 10, reason: "drill" }): Promise<Reply> {
  await ws.history.attach();
  return post(ws.restore, OPERATOR, body);
}
const ledger = async (ws: Ws) => (await get(`${ws.base}/ledger`, ws.admin)).body as any[];

/** Runs `fn` with the registry's calls to workspaces going through `fault`, which may throw instead of calling on. */
async function withFault(fault: (method: string) => void, fn: () => Promise<void>) {
  const swap = (wrap: boolean) =>
    runInDurableObject(registry(), (instance) => {
      const real = env.COORDINATOR;
      const faulty = {
        idFromName: (n: string) => real.idFromName(n),
        get: (id: DurableObjectId) => new Proxy({}, { get: (_t, m: string) => async (...args: unknown[]) => (fault(m), (real.get(id) as any)[m](...args)) }),
      };
      (instance as any).env = wrap ? { ...env, COORDINATOR: faulty } : env;
    });
  await swap(true);
  try {
    await fn();
  } finally {
    await swap(false);
  }
}

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.stubGlobal("fetch", async () => new Response("no network in this test", { status: 500 }));
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("waiting agents across a restore (docs/issues/143)", () => {
  const url = "https://hooks.slack.com/services/T0/B0/not-a-real-one";
  const engineOf = <T>(ws: Ws, fn: (engine: CoordinationEngine) => T) => runInDurableObject(ws.history.stub(), (instance) => fn((instance as any).engine));

  it.each([
    ["kept", "kept if it is still the same", () => {}],
    ["gone", "not brought back once it was removed", (e: CoordinationEngine): void => void e.removeNoticeAddress()],
    ["gone", "not brought back once it was changed", (e: CoordinationEngine): void => void e.setNoticeAddress({ kind: "slack", url: `${url}-2` })],
  ] as const)("the waits end as revoked, and the address is %s: %s", async (fate, _why, since) => {
    const ws = await defaultWs();
    const [a, b] = [await agent(ws, "a"), await agent(ws, "b")];
    await engineOf(ws, (e) => void e.setNoticeAddress({ kind: "slack", url }));
    await granted(ws, a.token, "res:a");
    const asked = await post(`${ws.base}/claim`, b.token, { key: "res:a", nonce: "w1", wait: {} });
    expect(asked.body.wait).toMatchObject({ id: expect.any(String), pingAt: expect.any(Number) });
    await ws.history.save(10);
    await engineOf(ws, since);

    expect((await restore(ws)).body).toMatchObject({ restored: true });
    expect((await get(`${ws.base}/state`, b.token)).body.waits).toEqual([]);
    expect((await ledger(ws)).filter((e) => e.event === "wait_ended")).toEqual([expect.objectContaining({ waitId: asked.body.wait.id, detail: expect.stringMatching(/^revoked after \d+s; workspace restored$/) })]);
    expect((await engineOf(ws, (e) => e.noticeAddress())) === undefined).toBe(fate === "gone");
    expect((await get(`${ws.base}/verify`, ws.admin)).body).toMatchObject({ ok: true, violations: [] });
  });
});

describe("approvals across a restore (docs/design.md \"Approvals\")", () => {
  const engineOf = <T>(ws: Ws, fn: (engine: CoordinationEngine, storage: DurableObjectStorage) => T) => runInDurableObject(ws.history.stub(), (instance, state) => fn((instance as any).engine, state.storage));
  const key = "res:a";
  const closing = () => ({ key, reason: "why", nonce: crypto.randomUUID() });
  const approve = (e: CoordinationEngine) => {
    const s = e.approvals(key)[0];
    return e.approve({ ...closing(), release: "r42", seen: s.version, lifts: s.freezes.map((f) => f.version) });
  };

  it("closes a key that was approved then, keeps a freeze made since, and uses no number twice", async () => {
    const ws = await defaultWs();
    await engineOf(ws, (e) => { e.requireApproval(closing()); approve(e); });
    await ws.history.save(10);
    const highest = await engineOf(ws, (e, storage) => {
      const stop = e.freezeApproval({ ...closing(), reason: "errors rise" });
      storage.sql.exec("DELETE FROM ledger"); // as retention may have done
      return stop.version;
    });
    expect((await restore(ws)).body).toMatchObject({ restored: true });
    const [state] = await engineOf(ws, (e) => e.approvals(key));
    expect(state).toMatchObject({ state: "frozen", freezes: [{ version: highest, reasons: [{ note: "errors rise" }] }, { version: state.version, count: 1 }] });
    expect(state.version).toBeGreaterThan(highest);
    expect((await ledger(ws)).find((e) => e.event === "workspace_restored").seq).toBe(highest + 1);
    expect((await get(`${ws.base}/verify`, ws.admin)).body).toMatchObject({ ok: true, violations: [] });
    expect((await engineOf(ws, approve)).status).toBe("approved");
  });

  it("leaves reasons behind, goes back and forth between moments, goes on, and can be undone", async () => {
    const ws = await defaultWs();
    const a = await agent(ws, "a");
    const count = () => engineOf(ws, (e) => e.approvals(key)[0].freezes.reduce((sum, f) => sum + f.count, 0));
    const back = async (minutesAgo: number) => expect((await restore(ws, { minutesAgo, reason: "drill" })).body).toMatchObject({ restored: true });
    const sound = async () => expect((await get(`${ws.base}/verify`, ws.admin)).body).toMatchObject({ ok: true, violations: [] });
    const freeze = (times: number) => engineOf(ws, (e) => { for (let i = 0; i < times; i++) e.freezeApproval(closing()); });
    await engineOf(ws, (e) => void e.requireApproval(closing()));
    await ws.history.save(40);
    await freeze(22);
    await ws.history.save(30);
    await freeze(8); // they join the last entry
    const limits = APPROVAL_LIMITS as { carriedBytes: number };
    const { carriedBytes } = limits;
    limits.carriedBytes = 0;
    try {
      await back(40);
    } finally {
      limits.carriedBytes = carriedBytes;
    }
    expect(await engineOf(ws, (e) => e.approvals(key)[0].freezes[19])).toEqual({ version: expect.any(Number), count: 11, reasons: [], lost: 11 });
    await ws.history.save(20);
    await engineOf(ws, approve);
    await back(30);
    await back(20);
    expect(await count()).toBe(33); // 30, and one for each restore
    expect(await engineOf(ws, (e) => e.approvals(key)[0].freezes[19])).toMatchObject({ count: 11, lost: 8 });
    await sound();
    // The workspace goes on: for agents, and for people.
    expect((await claim(ws, a.token, "res:b")).body.status).toBe("granted");
    await freeze(1);
    expect(await count()).toBe(34);

    const undone = await restore(ws, { undo: true, reason: "wrong moment" });
    expect(undone.body).toMatchObject({ restored: true, undo: true });
    expect(await count()).toBe(35);
    await sound();
    expect((await claim(ws, a.token, "res:b")).body.status).toBe("granted");
    expect((await engineOf(ws, approve)).status).toBe("approved");
    await sound();
  });

  it("changes nothing, and the workspace goes on, if more must be carried than there is room for", async () => {
    const ws = await defaultWs();
    const a = await agent(ws, "a");
    await granted(ws, a.token, "res:b");
    await ws.history.save(10);
    await engineOf(ws, (_e, storage) => {
      // Far more open freezes than people make: 30 keys with 2,000 entries each.
      for (let k = 0; k < 30; k++) {
        const version = 1_000_000 * (k + 1);
        const freezes = Array.from({ length: 2_000 }, (_, i) => ({ first: version - 1_999 + i, version: version - 1_999 + i, count: 1 }));
        storage.sql.exec("INSERT INTO approvals (key, version, record) VALUES (?, ?, ?)", `many:${k}`, version, JSON.stringify({ key: `many:${k}`, version, requiredSince: 1, freezes }));
      }
    });
    const r = await restore(ws);
    expect(r).toMatchObject({ status: 503, body: { error: "unavailable", message: expect.stringContaining("Nothing was restored") } });
    expect((await get(`${ws.base}/state`, a.token)).body.leases).toHaveLength(1);
    expect((await claim(ws, a.token, "res:b")).body.status).toBe("granted");
    expect(await engineOf(ws, (e) => e.approvals("many:3")[0].freezes.length)).toBe(2_000);
  });
});

describe("fencing across a restore", () => {
  it("never reissues a fencing token: tokens after the restore are above every one handed out before it", async () => {
    const ws = await defaultWs();
    const a = await agent(ws, "a");
    const before = await granted(ws, a.token, "res:a");
    await ws.history.save(10);
    let highest = before.fencingToken;
    for (let i = 0; i < 5; i++) {
      const l = await granted(ws, a.token, "res:b");
      expect(l.fencingToken).toBeGreaterThan(highest);
      highest = l.fencingToken;
      await post(`${ws.base}/release`, a.token, { leaseId: l.id });
    }

    const r = await restore(ws);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toMatchObject({ restored: true, undo: false, leasesEnded: 1, fencingTokensAbove: highest, unreadableCredentials: 0 });
    expect(r.body.durationMs).toBe(r.body.finishedAt - r.body.requestedAt);
    expect((await granted(ws, a.token, "res:a")).fencingToken).toBeGreaterThan(highest);
    expect((await get(`${ws.base}/verify`, ws.admin)).body).toMatchObject({ ok: true, violations: [] });
  });

  it("takes the highest token from the ledger and the leases when the counter itself was lost", async () => {
    const ws = await defaultWs();
    const a = await agent(ws, "a");
    await ws.history.save(10);
    const last = await granted(ws, a.token, "res:a");
    await runInDurableObject(ws.history.stub(), (_i, s) => {
      s.storage.sql.exec("DELETE FROM counters");
      s.storage.sql.exec("DELETE FROM leases");
      s.storage.sql.exec("INSERT INTO ledger (ts, event, body) VALUES (1, 'claim_granted', 'not json')");
    });
    expect((await restore(ws)).body.fencingTokensAbove).toBe(last.fencingToken);
    expect((await granted(ws, a.token, "res:a")).fencingToken).toBeGreaterThan(last.fencingToken);
  });

  it("keeps the last restore's floor even if everything that recorded it was damaged since", async () => {
    const ws = await defaultWs();
    const a = await agent(ws, "a");
    await ws.history.save(20);
    for (let i = 0; i < 3; i++) await post(`${ws.base}/release`, a.token, { leaseId: (await granted(ws, a.token, "res:a")).id });
    const floor = (await restore(ws, { minutesAgo: 20, reason: "one" })).body.fencingTokensAbove as number;
    await runInDurableObject(ws.history.stub(), (_i, s) => {
      s.storage.sql.exec("DELETE FROM counters");
      s.storage.sql.exec("DELETE FROM ledger");
    });
    expect((await restore(ws, { minutesAgo: 20, reason: "two" })).body.fencingTokensAbove).toBe(floor);
    expect((await granted(ws, a.token, "res:a")).fencingToken).toBeGreaterThan(floor);
  });

  it("ends every restored lease, so an old token no longer validates and the key can be claimed at once", async () => {
    const ws = await defaultWs();
    const [a, b] = [await agent(ws, "a"), await agent(ws, "b")];
    const old = await granted(ws, a.token, "res:a");
    await ws.history.save(10);
    await post(`${ws.base}/release`, a.token, { leaseId: old.id });
    const newer = await granted(ws, b.token, "res:a"); // b is connected and working when the restore happens
    await restore(ws);
    expect((await get(`${ws.base}/state`, b.token)).body.leases).toEqual([]);
    for (const l of [old, newer]) expect((await post(`${ws.base}/fence`, b.token, { key: "res:a", fencingToken: l.fencingToken })).body.valid).toBe(false);
    expect((await post(`${ws.base}/heartbeat`, b.token, {})).body).toEqual([]); // how b learns it lost the lease
    expect((await granted(ws, a.token, "res:a")).fencingToken).toBeGreaterThan(newer.fencingToken);
  });

  it("does not answer a repeated nonce with a lease that ended", async () => {
    const ws = await defaultWs();
    const a = await agent(ws, "a");
    const first = await claim(ws, a.token, "res:a", "same-nonce");
    await ws.history.save(10);
    await restore(ws);
    const again = await claim(ws, a.token, "res:a", "same-nonce");
    expect(again.body.lease.id).not.toBe(first.body.lease.id);
    expect(again.body.lease.fencingToken).toBeGreaterThan(first.body.lease.fencingToken);
  });
});

describe("what else a restore keeps", () => {
  it("restores the data, and records the actor and the reason in the ledger and as a tenant event", async () => {
    const ws = await tenantWs();
    await ws.history.save(10);
    await runInDurableObject(ws.history.stub(), (_i, s) => void s.storage.sql.exec("DELETE FROM resources"));
    expect((await get(`${ws.base}/state`, ws.cred)).body.resources).toEqual([]);
    const r = await restore(ws, { minutesAgo: 10, reason: "resources were lost" });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect((await get(`${ws.base}/state`, ws.cred)).body.resources.map((x: any) => x.key)).toEqual(["res:a"]);
    const row = (await ledger(ws)).find((e) => e.event === "workspace_restored");
    expect(row).toMatchObject({ actor: { role: "operator", tenantId: ws.tenant } });
    expect(row.detail).toMatch(/^restored to .*reason: resources were lost$/);
    const event = (await get(`/v1/tenants/${ws.tenant}/events`, ws.cred)).body.find((e: any) => e.event === "workspace_restored");
    expect(event).toMatchObject({ workspace: "main", actor: { role: "operator" }, reason: "resources were lost" });
    expect(event.detail).toContain("reason: resources were lost");
  });

  it("tells the tenant's security webhook, with the reason (docs/issues/074)", async () => {
    const ws = await tenantWs();
    const sent: { url: string; body: any }[] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => (sent.push({ url, body: JSON.parse(init.body as string) }), new Response()));
    expect((await post(`/v1/tenants/${ws.tenant}/webhook`, ws.cred, { url: "https://hooks.example.com/x" })).status).toBe(200);
    await ws.history.save(10);
    const began = Date.now();
    expect((await restore(ws, { minutesAgo: 10, reason: "resources were lost" })).status).toBe(200);
    const notice = await vi.waitFor(() => {
      const found = sent.find((s) => s.body.event === "workspace_restored");
      if (!found) throw new Error("not yet");
      return found;
    }, { timeout: 15_000 });
    expect(Date.now() - began).toBeLessThan(60_000);
    expect(notice.body).toMatchObject({ tenantId: ws.tenant, workspace: "main", actor: { role: "operator" }, reason: { untrusted_text: "resources were lost" } });
    expect(notice.body).not.toHaveProperty("detail");
  }, 30_000);

  it("records a default-tenant workspace's restore where the operator can read it", async () => {
    const ws = await defaultWs();
    await ws.history.save(10);
    await restore(ws);
    const events = (await get("/v1/tenants/default/events", OPERATOR)).body as any[];
    expect(events.find((e) => e.workspace === ws.name)).toMatchObject({ event: "workspace_restored", actor: { role: "operator" } });
    expect((await get("/v1/tenants/default/events", "nonsense")).status).toBe(401);
  });

  it("keeps revoked tokens and agents revoked", async () => {
    const ws = await defaultWs();
    const [a, b, c] = [await agent(ws, "a"), await agent(ws, "b"), await agent(ws, "c")];
    await ws.history.save(10);
    const tokenId = ((await get(`${ws.base}/tokens`, ws.admin)).body as any[]).find((t) => t.agentId === a.id).id;
    await post(`${ws.base}/revoke`, ws.admin, { tokenId });
    await post(`${ws.base}/revoke`, ws.admin, { agentId: b.id });
    expect((await restore(ws)).status).toBe(200);
    expect((await get(`${ws.base}/state`, a.token)).status).toBe(401);
    expect((await get(`${ws.base}/state`, b.token)).status).toBe(401);
    expect((await get(`${ws.base}/state`, c.token)).status).toBe(200);
  });

  it("ledger sequence numbers continue above the ones already used", async () => {
    const ws = await defaultWs();
    const a = await agent(ws, "a");
    await ws.history.save(10);
    for (let i = 0; i < 4; i++) await post(`${ws.base}/heartbeat`, a.token, {});
    await granted(ws, a.token, "res:a");
    const last = (await ledger(ws)).at(-1).seq;
    await restore(ws);
    expect((await ledger(ws)).find((e) => e.event === "workspace_restored").seq).toBe(last + 1);
    expect((await get(`${ws.base}/verify`, ws.admin)).body.ok).toBe(true);
  });

  it("a suspended tenant's workspace is still suspended after a restore to before the suspension", async () => {
    const ws = await tenantWs();
    await ws.history.save(10);
    await post(`/v1/tenants/${ws.tenant}/suspend`, OPERATOR, { reason: "test" });
    expect((await restore(ws)).status).toBe(200);
    const binding = await runInDurableObject(ws.history.stub(), (_i, s) => s.storage.kv.get("alm:tenant"));
    expect(binding).toEqual({ tenantId: ws.tenant, suspended: true });
    await post(`/v1/tenants/${ws.tenant}/resume`, OPERATOR, { reason: "test" });
    expect((await get(`${ws.base}/state`, ws.cred)).status).toBe(200);
  });

  it("does not bring expired pilot metrics back for long: the alarm the restore sets deletes them (issue 112)", async () => {
    const DAY = 86_400_000;
    const ws = await defaultWs();
    const today = Math.floor(Date.now() / DAY);
    const [expired, kept] = [today - METRICS_KEEP_DAYS, today - 5];
    const entries = () =>
      runInDurableObject(ws.history.stub(), (_i, s) =>
        s.storage.sql.exec<{ value: string }>("SELECT value FROM settings WHERE name LIKE 'metrics_day_%'").toArray().map((r) => JSON.parse(r.value).day as number));
    // As it stood then: one day's entry is past the limit by now, and the workspace had no alarm for it.
    await runInDurableObject(ws.history.stub(), async (_i, s) => {
      const store = new SqlStore(s.storage);
      for (const day of [expired, kept]) store.appendLedger({ ts: day * DAY, event: "claim_granted", agentId: "gone", leaseId: `l${day}`, key: "res:a" });
      store.transaction(() => rollUpMetrics(store));
      await s.storage.deleteAlarm();
    });
    expect(await entries()).toEqual(expect.arrayContaining([expired, kept]));
    await ws.history.save(10);
    // Since then it was deleted, as the alarm does.
    await runInDurableObject(ws.history.stub(), (_i, s) => void new SqlStore(s.storage).deleteSetting(`metrics_day_${expired % 100}`));
    expect(await entries()).not.toContain(expired);

    expect((await restore(ws)).status).toBe(200);
    // Nobody calls the workspace: the alarm fires on its own.
    for (const deadline = Date.now() + 5000; (await entries()).includes(expired) && Date.now() < deadline; ) await new Promise((r) => setTimeout(r, 25));
    expect(await entries()).not.toContain(expired);
    expect(await entries()).toContain(kept);
  });

  it("can be undone, and an undo reissues no token either", async () => {
    const ws = await defaultWs();
    const a = await agent(ws, "a");
    await ws.history.save(10);
    await post(`${ws.base}/resources`, OPERATOR, { key: "res:new", rank: 10 });
    expect((await restore(ws, { undo: true, reason: "nothing yet" })).status).toBe(409);
    await restore(ws);
    const keys = async () => (await get(`${ws.base}/state`, OPERATOR)).body.resources.map((r: any) => r.key);
    expect(await keys()).not.toContain("res:new");
    const between = await granted(ws, a.token, "res:a");
    const undone = await restore(ws, { undo: true, reason: "wrong time" });
    expect(undone.body).toMatchObject({ restored: true, undo: true });
    expect(await keys()).toContain("res:new");
    expect((await granted(ws, a.token, "res:a")).fencingToken).toBeGreaterThan(between.fencingToken);
    expect((await get(`${ws.base}/verify`, OPERATOR)).body.ok).toBe(true);
  });

  it("posts every watched pull request's check again, and plans the alarm for it", async () => {
    const fake = new FakeGitHub({ appId: env.GITHUB_APP_ID!, publicKeyPem: env.TEST_GITHUB_APP_PUBLIC_KEY!, apiUrl: env.GITHUB_API_URL });
    vi.stubGlobal("fetch", (input: any, init?: any) => fake.fetch(new Request(input, init)));
    const ws = await defaultWs();
    const head = "3".repeat(40);
    await ws.history.attach();
    await runInDurableObject(ws.history.stub(), (instance) => {
      const o = instance as any;
      o.github.track({ ref: { workspace: ws.name, repoId: REPO.id, repo: REPO.fullName, installationId: 4242, number: 7 } });
      const row = o.github.read(REPO.id, 7);
      // As it stood then: a failing check had been posted, and nothing was due.
      o.github.write(REPO.id, 7, { ...row.watch, force: false, facts: { number: 7, headSha: head }, posted: { sha: head, digest: "d", checkRunId: 1, conclusion: "failure" } }, null);
    });
    await ws.history.save(10);
    await restore(ws);
    const { watch, alarm } = await runInDurableObject(ws.history.stub(), async (instance, s) => ({ watch: (instance as any).github.read(REPO.id, 7), alarm: await s.storage.getAlarm() }));
    expect(watch.dueAt).toBeLessThanOrEqual(Date.now());
    expect(watch.watch).toMatchObject({ force: true, posted: { sha: head } });
    expect(watch.watch.facts).toBeUndefined(); // asked of GitHub again
    expect(watch.watch.posted.conclusion).toBeUndefined(); // so a pass posted since is replaced if GitHub cannot be asked
    expect(alarm === null || alarm <= Date.now() + 1000).toBe(true);
  });
});

/** GitHub answering from memory. `loseReply`: the next check run is recorded, and its answer lost on the way back. */
function useFakeGitHub() {
  const fake = new FakeGitHub({ appId: env.GITHUB_APP_ID!, publicKeyPem: env.TEST_GITHUB_APP_PUBLIC_KEY!, apiUrl: env.GITHUB_API_URL });
  const hooks: { loseReply: boolean; whilePosting?: () => void } = { loseReply: false };
  vi.stubGlobal("fetch", async (input: any, init?: any) => {
    const request = new Request(input, init);
    const posting = request.method === "POST" && request.url.endsWith("/check-runs");
    const res = await fake.fetch(request);
    if (!posting) return res;
    hooks.whilePosting?.();
    if (!hooks.loseReply) return res;
    hooks.loseReply = false;
    return new Response("{}", { status: 502 });
  });
  const pull = (number: number) => ({ ...fixture("pull_request.opened").pull_request, number, state: "open" });
  const open = (number: number) => fake.setPull(REPO.fullName, number, pull(number), fixture("pulls.files"));
  return { fake, hooks, open, conclusions: (ws: Ws) => fake.checkRuns.filter((r) => r.body.external_id === ws.name).map((r) => r.body.conclusion) };
}
const track = (ws: Ws, number: number) =>
  env.COORDINATOR.get(env.COORDINATOR.idFromName(ws.history.name)).githubTrack({ ref: { workspace: ws.name, repoId: REPO.id, repo: REPO.fullName, installationId: 4242, number } }, ws.tenant);
const watchOf = (ws: Ws, number: number) => runInDurableObject(ws.history.stub(), (o) => (o as any).github.read(REPO.id, number));
const settled = (ws: Ws, number: number) => vi.waitFor(async () => expect((await watchOf(ws, number)).dueAt).toBeNull(), { timeout: 4000, interval: 20 });

describe("the merge check after a restore (docs/issues/107)", () => {
  it("posts again even what the restored state says was posted, and once more when that answer is lost", async () => {
    const { hooks, open, conclusions } = useFakeGitHub();
    const ws = await defaultWs();
    const a = await agent(ws, "a");
    open(7);
    await track(ws, 7);
    await settled(ws, 7);
    await ws.history.save(10); // "success" posted, nothing due
    await granted(ws, a.token, "path:src/api/client.ts");
    await vi.waitFor(() => expect(conclusions(ws)).toEqual(["success", "failure"]), { timeout: 4000, interval: 20 });
    await settled(ws, 7);

    // The leases end, so the check is "success" again: the same as the restored watch says was posted.
    hooks.loseReply = true;
    expect((await restore(ws)).status).toBe(200);
    await vi.waitFor(async () => expect((await watchOf(ws, 7)).watch.failures).toBe(1), { timeout: 4000, interval: 20 });
    expect(conclusions(ws)).toEqual(["success", "failure", "success"]);
    expect((await watchOf(ws, 7)).watch.force).toBe(true);
    await runInDurableObject(ws.history.stub(), (_o, s) => void s.storage.sql.exec("UPDATE github_pulls SET due_at = ?", Date.now())); // its backoff is over
    await runDurableObjectAlarm(ws.history.stub());
    expect(conclusions(ws)).toEqual(["success", "failure", "success", "success"]);
    expect(await watchOf(ws, 7)).toMatchObject({ dueAt: null, watch: { force: false, failures: 0, posted: { conclusion: "success" } } });
    // The files were stored before the post, so a claim after the restore finds the watch.
    await granted(ws, a.token, "path:src/api/client.ts");
    await vi.waitFor(() => expect(conclusions(ws)).toEqual(["success", "failure", "success", "success", "failure"]), { timeout: 4000, interval: 20 });
    await settled(ws, 7);
  }, 20_000);

  it("posts again when the workspace stopped before the answer could be stored, and the restore was called off", async () => {
    const { hooks, open, conclusions } = useFakeGitHub();
    const ws = await defaultWs();
    open(7);
    const watch = await runInDurableObject(ws.history.stub(), async (instance) => {
      const o = instance as any;
      o.github.track({ ref: { workspace: ws.name, repoId: REPO.id, repo: REPO.fullName, installationId: 4242, number: 7 } });
      await o.github.flush();
      // Settled, with another verdict on record than the one the next check reaches.
      const { watch } = o.github.read(REPO.id, 7);
      expect(watch.force).toBe(false);
      o.github.write(REPO.id, 7, { ...watch, posted: { ...watch.posted, digest: "d", conclusion: "failure", verdict: "blocked" } }, Date.now());
      hooks.whilePosting = () => void (o.store.frozen = true);
      await o.github.flush();
      o.store.frozen = false;
      return o.github.read(REPO.id, 7);
    });
    expect(conclusions(ws)).toEqual(["success", "success"]); // GitHub shows the second; the workspace has no record of it
    expect(watch).toMatchObject({ watch: { force: true, failures: 1, posted: { conclusion: "failure" } } });
    expect(watch.dueAt).toBeGreaterThan(0);
  });
});

describe("the tenant's limits and a restore (docs/issues/072)", () => {
  const body = { minutesAgo: 10, reason: "x" };
  const refusing = (keys: string[]) => ({ limit: async ({ key }: { key: string }) => (keys.push(key), { success: false }) });

  it("counts a restore against the client's address and the tenant, and not against a suspended tenant", async () => {
    const ws = await tenantWs();
    await ws.history.save(10);
    const keys: string[] = [];
    const client = await api("POST", ws.restore, OPERATOR, body, { ...env, CLIENT_RATE_LIMIT: refusing(keys) } as typeof env);
    expect(client).toMatchObject({ status: 429, body: { error: "rate_limited", scope: "client" } });
    const busy = { ...env, TENANT_RATE_LIMIT: refusing(keys) } as typeof env;
    expect(await api("POST", ws.restore, OPERATOR, body, busy)).toMatchObject({ status: 429, body: { error: "tenant_limit", limit: "requestsPerMinute" } });
    expect(keys).toEqual(["ip:none", `tenant:${ws.tenant}`]);
    expect((await get(`${ws.base}/state`, ws.cred)).status).toBe(200); // refused before anything stopped
    await api("POST", ws.restore, "not-the-operator", body, busy);
    expect(keys).toHaveLength(2); // someone else's request is refused before it costs the tenant anything
    await post(`/v1/tenants/${ws.tenant}/suspend`, OPERATOR, { reason: "test" });
    await ws.history.attach();
    expect((await api("POST", ws.restore, OPERATOR, body, busy)).status).toBe(200);
  });

  it("a route cached before the workspace stopped reaches it and is granted nothing", async () => {
    const ws = await tenantWs();
    const a = await agent(ws, "a");
    await ws.history.save(10);
    await granted(ws, a.token, "res:a"); // the route is now cached
    // A registry that fails if asked: every call below uses the cached route.
    const cachedOnly = { ...env, TENANTS: { idFromName: () => "x", get: () => ({ resolve: async () => { throw new Error("asked"); } }) } } as unknown as typeof env;
    const send = (method: string, op: string, b?: unknown) => api(method, `${ws.base}/${op}`, a.token, b, cachedOnly);
    await withFault((m) => { if (m === "armRestore") throw new Error("lost"); }, async () => {
      expect((await restore(ws)).status).toBe(503);
      expect(await send("POST", "claim", { key: "res:a", nonce: "n" })).toMatchObject({ status: 503, body: { error: "restoring" } });
      expect(await send("GET", "state")).toMatchObject({ status: 503, body: { error: "restoring" } });
    });
    expect((await restore(ws, { resume: true })).status).toBe(200);
  });

  it("keeps the limits set since, for agents and for the resync's watches", async () => {
    const { fake, open } = useFakeGitHub();
    const ws = await tenantWs("example-org.example-repo");
    await agent(ws, "a");
    await ws.history.save(10); // no pull request watched yet
    await post(`/v1/tenants/${ws.tenant}/limits`, OPERATOR, { agentsPerWorkspace: 1, watchesPerWorkspace: 1, reason: "test" });
    const installation = 9000 + counter;
    expect((await post(`/v1/tenants/${ws.tenant}/installations`, OPERATOR, { installationId: installation, reason: "test" })).status).toBe(200);
    fake.setInstallation(installation, [{ id: REPO.id, full_name: REPO.fullName }]);
    for (const n of [7, 8]) open(n);
    const r = await restore(ws);
    expect(r.body, JSON.stringify(r.body)).toMatchObject({ restored: true, github: { openPulls: 2, tracked: 1, skipped: 1, failures: 0 } });
    expect(await post(`${ws.base}/agents`, ws.cred, { name: "b" })).toMatchObject({ status: 429, body: { error: "tenant_limit", limit: "agentsPerWorkspace" } });
    expect((await get(`/v1/tenants/${ws.tenant}`, ws.cred)).body.limits).toMatchObject({ agentsPerWorkspace: 1, watchesPerWorkspace: 1 });
  });
});

describe("dashboards and a restore (docs/issues/079)", () => {
  const send = (url: string, init?: RequestInit) => worker.fetch(new Request(url, init), env);
  const upgrade = { headers: { upgrade: "websocket" } };

  it("leaves no socket and no ticket from before the restore usable", async () => {
    const ws = await defaultWs();
    const a = await agent(ws, "a");
    const base = `${ORIGIN}${ws.base}`;
    await ws.history.save(10);
    const old = frames(await openWithTicket(send, base, a.token));
    expect((await old.next()).type).toBe("snapshot");
    const { ticket } = (await post(`${ws.base}/live/ticket`, a.token)).body;
    await withFault((m) => { if (m === "armRestore") throw new Error("lost"); }, async () => {
      expect((await restore(ws)).status).toBe(503);
      expect(await old.closed()).toBe(1012);
      expect((await send(`${base}/live?ticket_token=${ticket}`, upgrade)).status).toBe(503);
      expect((await post(`${ws.base}/live/ticket`, a.token)).status).toBe(503);
    });
    expect((await restore(ws, { resume: true })).status).toBe(200);
    expect((await send(`${base}/live?ticket_token=${ticket}`, upgrade)).status).toBe(401);
    const fresh = frames(await openWithTicket(send, base, a.token));
    expect((await fresh.next()).leases).toEqual([]);
    fresh.ws.close();
  });

  it("refuses a socket, a ticket and a read that were being handled when the workspace stopped", async () => {
    const ws = await defaultWs();
    const a = await agent(ws, "a");
    for (const [method, op] of [["GET", "live"], ["POST", "live/ticket"], ["GET", "state"]]) {
      const got = await runInDurableObject(ws.history.stub(), async (instance, state) => {
        const o = instance as any;
        const real = o.operatorHash;
        o.operatorHash = async () => ((o.store.frozen = true), real.call(o)); // the last thing a request waits for
        const res = await o.fetch(new Request(`https://coordinator/${op}`, { method, headers: { authorization: `Bearer ${a.token}`, ...upgrade.headers } }));
        o.operatorHash = real;
        o.store.frozen = false;
        return { status: res.status, sockets: state.getWebSockets().length };
      });
      expect(got, `${method} ${op}`).toEqual({ status: 503, sockets: 0 });
    }
  });

  it("closes a socket that outlives the restart, and one that asks while the workspace is stopped", async () => {
    const ws = await defaultWs();
    const a = await agent(ws, "a");
    const s = frames(await openWithTicket(send, `${ORIGIN}${ws.base}`, a.token));
    await s.next();
    await runInDurableObject(ws.history.stub(), async (instance, state) => {
      const o = instance as any;
      o.restore.stop("unconfirmed");
      o.restore.env = { TENANTS: { idFromName: () => "x", get: () => ({ restoreState: async () => { throw new Error("down"); } }) } };
      await o.webSocketMessage(state.getWebSockets()[0], "resync");
      o.restore.env = env;
    });
    expect(await s.closed()).toBe(1012);
    expect(s.pending()).toBe(0); // no snapshot of a state that may not be safe yet
  });
});

describe("agents connected during a restore", () => {
  it("answers 503 from the moment the highest token is read, and hands out nothing", async () => {
    const ws = await defaultWs();
    const a = await agent(ws, "a");
    const held = await granted(ws, a.token, "res:a");
    await ws.history.save(10);
    // Stopped, with its highest token read, and the restore itself not yet asked for.
    await withFault((m) => { if (m === "armRestore") throw new Error("lost"); }, async () => {
      expect((await restore(ws)).status).toBe(503);
      for (const r of [await claim(ws, a.token, "res:b"), await post(`${ws.base}/heartbeat`, a.token, {}), await get(`${ws.base}/state`, a.token), await post(`${ws.base}/fence`, a.token, { key: "res:a", fencingToken: held.fencingToken })]) {
        expect(r).toMatchObject({ status: 503, body: { error: "restoring" } });
      }
    });
    expect((await restore(ws, { resume: true })).status).toBe(200);
    expect((await claim(ws, a.token, "res:b")).body.status).toBe("granted");
  });

  it("a claim already being read when the workspace stops gets no token", async () => {
    const ws = await defaultWs();
    const a = await agent(ws, "a");
    await runInDurableObject(ws.history.stub(), (instance) => {
      const o = instance as any;
      o.store.frozen = true;
      expect(() => o.engine.claim({ agentId: a.id, key: "res:a", nonce: "n" })).toThrow(/being restored/);
      o.store.frozen = false;
    });
    expect((await claim(ws, a.token, "res:a")).body.status).toBe("granted");
  });

  it("stays stopped when it starts and cannot ask the registry, and goes on once it can", async () => {
    const ws = await defaultWs();
    const a = await agent(ws, "a");
    const setRegistry = (down: boolean) =>
      runInDurableObject(ws.history.stub(), async (instance) => {
        const r = (instance as any).restore;
        r.env = down ? { TENANTS: { idFromName: () => "x", get: () => ({ restoreState: async () => { throw new Error("down"); } }) } } : env;
        if (down) await r.start();
      });
    await setRegistry(true);
    expect((await claim(ws, a.token, "res:a")).status).toBe(503);
    await setRegistry(false);
    expect((await claim(ws, a.token, "res:a")).body.status).toBe("granted");
  });
});

describe("an interrupted restore", () => {
  it.each(["armRestore", "restartForRestore"])("lost at %s: stopped until resumed, and refuses a different restore meanwhile", async (step) => {
    const ws = await defaultWs();
    const a = await agent(ws, "a");
    await ws.history.save(10);
    const after = await granted(ws, a.token, "res:a");
    await withFault((m) => { if (m === step || (step === "restartForRestore" && m === "restoreOutcome")) throw new Error("lost"); }, async () => {
      expect((await restore(ws)).status).toBe(503);
    });
    expect((await restore(ws, { minutesAgo: 10, reason: "again" })).status).toBe(409);
    const done = await restore(ws, { resume: true });
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect((await granted(ws, a.token, "res:a")).fencingToken).toBeGreaterThan(after.fencingToken);
    expect((await ledger(ws)).filter((e) => e.event === "workspace_restored")).toHaveLength(1);
    expect((await restore(ws, { resume: true })).status).toBe(409);
  });

  it("a workspace that restarts by itself finishes the restore without the registry's help", async () => {
    const ws = await defaultWs();
    const a = await agent(ws, "a");
    await ws.history.save(10);
    const after = await granted(ws, a.token, "res:a");
    await withFault((m) => { if (m === "restartForRestore" || m === "restoreOutcome") throw new Error("lost"); }, async () => {
      expect((await restore(ws)).status).toBe(503);
    });
    await evictDurableObject(ws.history.stub());
    expect((await granted(ws, a.token, "res:a")).fencingToken).toBeGreaterThan(after.fencingToken);
    expect((await restore(ws, { resume: true })).status).toBe(200);
  });

  it("changes nothing when the platform has no point in time to restore to", async () => {
    const ws = await defaultWs();
    const a = await agent(ws, "a");
    await granted(ws, a.token, "res:a");
    const r = await post(ws.restore, OPERATOR, { minutesAgo: 10, reason: "no history here" }); // the real calls, which do not work locally
    expect(r).toMatchObject({ status: 503, body: { error: "unavailable" } });
    expect(r.body.message).toContain("Nothing was restored");
    expect((await get(`${ws.base}/state`, a.token)).body.leases).toHaveLength(1);
    expect((await restore(ws, { resume: true })).status).toBe(409);
  });

  it("the alarm waits while the workspace is stopped", async () => {
    const ws = await defaultWs();
    const a = await agent(ws, "a");
    await granted(ws, a.token, "res:a");
    await ws.history.save(10);
    await withFault((m) => { if (m === "armRestore") throw new Error("lost"); }, async () => {
      expect((await restore(ws)).status).toBe(503);
      await runInDurableObject(ws.history.stub(), (_i, s) => s.storage.setAlarm(Date.now() + 60 * MINUTE));
      expect(await runDurableObjectAlarm(ws.history.stub())).toBe(true);
      // Only the wait is planned: 30 seconds, not the next expiry.
      const next = (await runInDurableObject(ws.history.stub(), (_i, s) => s.storage.getAlarm()))!;
      expect(next - Date.now()).toBeGreaterThan(0);
      expect(next - Date.now()).toBeLessThanOrEqual(30_000);
      expect((await claim(ws, a.token, "res:b")).status).toBe(503);
    });
    expect((await restore(ws, { resume: true })).status).toBe(200);
  });
});

describe("who may restore what", () => {
  it("is the operator's alone", async () => {
    const ws = await tenantWs();
    const a = await agent(ws, "a");
    const body = { minutesAgo: 10, reason: "x" };
    expect((await post(ws.restore, ws.cred, body)).status).toBe(403);
    expect((await post(ws.restore, a.token, body)).status).toBe(403);
    expect((await post(ws.restore, undefined, body)).status).toBe(401);
    expect((await get(ws.restore, OPERATOR)).status).toBe(405);
    expect((await get(`${ws.base}/state`, OPERATOR)).status).toBe(403); // and it opens nothing else to the operator
  });

  it("does not exist for the default tenant on a hosted deployment", async () => {
    const r = await api("POST", "/v1/tenants/default/workspaces/x/restore", OPERATOR, { minutesAgo: 10, reason: "x" }, { ...env, HOSTED_MODE: "true" } as typeof env);
    expect(r.status).toBe(404);
  });

  it("refuses a workspace that was deleted, never existed or was never used", async () => {
    const ws = await tenantWs();
    await ws.history.save(10);
    expect((await api("DELETE", ws.base, ws.cred)).status).toBe(200);
    expect(await post(ws.restore, OPERATOR, { minutesAgo: 10, reason: "x" })).toMatchObject({ status: 404 });
    expect((await post(`/v1/tenants/${ws.tenant}/workspaces/none/restore`, OPERATOR, { minutesAgo: 10, reason: "x" })).status).toBe(404);
    expect((await post("/v1/tenants/default/workspaces/never-used/restore", OPERATOR, { minutesAgo: 10, reason: "x" })).status).toBe(404);
  });

  it("cannot bring a deleted workspace's data back through a new one of the same name", async () => {
    const ws = await tenantWs();
    await ws.history.save(10);
    await restore(ws); // leaves an undo, which the deletion must take with it
    expect((await api("DELETE", ws.base, ws.cred)).status).toBe(200);
    expect((await post(`/v1/tenants/${ws.tenant}/workspaces`, ws.cred, { name: "main" })).status).toBe(201);
    expect(await restore(ws)).toMatchObject({ status: 400, body: { error: "invalid_input" } });
    expect((await restore(ws, { undo: true, reason: "x" })).status).toBe(409);
  });

  it("refuses to delete a workspace or its tenant while a restore is unfinished", async () => {
    const ws = await tenantWs();
    await ws.history.save(10);
    await withFault((m) => { if (m === "restartForRestore" || m === "restoreOutcome") throw new Error("lost"); }, async () => {
      expect((await restore(ws)).status).toBe(503);
    });
    expect((await api("DELETE", ws.base, ws.cred)).status).toBe(409);
    expect((await api("DELETE", `/v1/tenants/${ws.tenant}`, OPERATOR, { reason: "test" })).status).toBe(409);
    expect((await restore(ws, { resume: true })).status).toBe(200);
    expect((await api("DELETE", ws.base, ws.cred)).status).toBe(200);
  });

  it.each([
    [{ minutesAgo: 10 }, "reason"],
    [{ reason: "x" }, "at"],
    [{ minutesAgo: 10, at: 5, reason: "x" }, "at"],
    [{ minutesAgo: 0, reason: "x" }, "minutesAgo"],
    [{ minutesAgo: 31 * 24 * 60, reason: "x" }, "minutesAgo"],
    [{ at: "yesterday", reason: "x" }, "at"],
    [{ resume: true, reason: "x" }, "resume"],
  ])("rejects %j", async (body, field) => {
    expect(await post("/v1/tenants/default/workspaces/x/restore", OPERATOR, body)).toMatchObject({ status: 400, body: { error: "invalid_input", field } });
  });
});
