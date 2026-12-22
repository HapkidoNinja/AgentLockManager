import { env, runInDurableObject } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { hashToken } from "../../src/core/engine";
import worker from "../../src/index";
import { frames } from "../runtime/live-frames";

// Deleting a workspace or a tenant (docs/issues/071), through the real Worker, tenant registry, Coordinators and
// SQLite, with the operator secret bound as in a deployment. Each acceptance line has its own test:
//   - after delete, workspace tokens and the tenant credential give 401;
//   - the Coordinator reports zero rows;
//   - no registry record remains;
//   - the name can be created again, fresh and empty;
//   - a failure part way is finished by repeating the request.
// The directory's rules alone are tests/deletion.test.ts; the docs line is checked there too.

const OPERATOR = env.API_TOKEN as string;
const ORIGIN = "https://example.test";
let counter = 0;

// The first /mcp request loads the MCP SDK, which can outlast a test's 5 s on a busy machine (see tests/runtime/limits.test.ts).
beforeAll(async () => {
  await import("../../src/mcp/server");
}, 60_000);

interface Reply {
  status: number;
  body: any;
}

async function call(method: string, path: string, token?: string, body?: unknown, withEnv: typeof env = env): Promise<Reply> {
  const headers: Record<string, string> = {};
  if (token !== undefined) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers["content-type"] = "application/json";
  const res = await worker.fetch(new Request(`${ORIGIN}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }), withEnv);
  let parsed: any = null;
  try {
    parsed = await res.json();
  } catch {
    /* not JSON */
  }
  return { status: res.status, body: parsed };
}
const get = (path: string, token?: string) => call("GET", path, token);
const post = (path: string, token: string | undefined, body: unknown = {}) => call("POST", path, token, body);
const del = (path: string, token?: string, body?: unknown) => call("DELETE", path, token, body);

const registry = () => env.TENANTS.get(env.TENANTS.idFromName("registry"));
const coordinator = (tenantId: string, workspace: string) => env.COORDINATOR.get(env.COORDINATOR.idFromName(`${tenantId}:${workspace}`));

/** What the workspace's Coordinator stores: every row of every table plus key-value entries, and its alarm. */
function coordinatorStorage(tenantId: string, workspace: string) {
  return runInDurableObject(coordinator(tenantId, workspace), async (instance, state) => ({
    rows: (instance as unknown as { storedRows(): number }).storedRows(),
    alarm: await state.storage.getAlarm(),
  }));
}

/** Every row the registry stores, as text, for searching. */
function registryDump(): Promise<string> {
  return runInDurableObject(registry(), (_instance, state) => {
    const out: unknown[] = [];
    for (const table of ["tenants", "workspaces", "installations", "events", "pending_installations"]) {
      out.push(table, state.storage.sql.exec(`SELECT * FROM ${table}`).toArray());
    }
    return JSON.stringify(out);
  });
}

function registryRows(query: string, ...bindings: unknown[]) {
  return runInDurableObject(registry(), (_instance, state) => state.storage.sql.exec(query, ...bindings).toArray());
}

interface Workspace {
  name: string;
  base: string;
  admin: string;
  agent: string;
}
interface Tenant {
  id: string;
  cred: string;
  recovery: string;
  workspaces: Workspace[];
}

/** A tenant with workspaces that hold real data: tokens, a resource, an agent with a live lease (so an alarm is set), a probe and its secret. */
async function makeTenant(names: string[] = ["main"]): Promise<Tenant> {
  const id = `del${++counter}x${Math.random().toString(36).slice(2, 6)}`;
  const created = await post("/v1/tenants", OPERATOR, { id, label: `tenant ${id}`, reason: "test" });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const enrolled = await post(`/v1/tenants/${id}/enroll`, undefined, { code: created.body.enrollment.code });
  expect(enrolled.status).toBe(200);
  const cred = enrolled.body.credential as string;
  const workspaces: Workspace[] = [];
  for (const name of names) workspaces.push(await makeWorkspace(id, cred, name));
  return { id, cred, recovery: enrolled.body.recoveryCode as string, workspaces };
}

async function makeWorkspace(tenantId: string, cred: string, name: string): Promise<Workspace> {
  expect((await post(`/v1/tenants/${tenantId}/workspaces`, cred, { name })).status).toBe(201);
  const base = `/v1/tenants/${tenantId}/workspaces/${name}`;
  const admin = (await post(`${base}/tokens`, cred, { role: "admin", label: "admin" })).body.token as string;
  expect((await post(`${base}/resources`, admin, { key: "res:a", rank: 10 })).status).toBe(200);
  expect((await post(`${base}/probes`, admin, { prefix: "res:", url: "https://probe.example.com/free" })).status).toBe(200);
  const agent = (await post(`${base}/agents`, admin, { name: "builder" })).body.token as string;
  expect((await post(`${base}/claim`, agent, { key: "res:a", nonce: `n-${name}` })).body.status).toBe("granted");
  expect((await post(`${base}/gates`, agent, { sha: "a".repeat(40), status: "passed" })).status).toBe(200);
  return { name, base, admin, agent };
}

type PurgeResult = { purged: boolean; rows: number };

/**
 * Swaps the registry's Coordinator namespace for one whose purge goes through `fault`, runs `fn`, and puts the real
 * one back. `fault` gets the call's number (from 1) and the real purge, and decides what the registry sees.
 */
async function withPurgeFault<T>(fault: (call: number, real: () => Promise<PurgeResult>) => Promise<PurgeResult>, fn: () => Promise<T>): Promise<T> {
  let real: any;
  await runInDurableObject(registry(), (instance) => {
    const target = instance as unknown as { env: typeof env };
    real = target.env;
    let calls = 0;
    target.env = {
      ...real,
      COORDINATOR: {
        idFromName: (name: string) => real.COORDINATOR.idFromName(name),
        get: (id: DurableObjectId) => {
          const stub = real.COORDINATOR.get(id);
          return { purge: (tenantId: string) => fault(++calls, () => stub.purge(tenantId)) };
        },
      },
    };
  });
  try {
    return await fn();
  } finally {
    await runInDurableObject(registry(), (instance) => {
      (instance as unknown as { env: typeof env }).env = real;
    });
  }
}

describe("deleting a workspace", () => {
  it("purges its Coordinator to zero rows and no alarm, removes the registry record, and replies with that proof", async () => {
    const t = await makeTenant(["main", "keep"]);
    const [main, keep] = t.workspaces;
    const before = await coordinatorStorage(t.id, "main");
    expect(before.rows).toBeGreaterThan(10);
    expect(before.alarm).not.toBeNull();

    const r = await del(main.base, t.cred);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toEqual({ tenantId: t.id, workspace: "main", deleted: true, coordinatorRows: 0, registryRecord: false });

    expect(await coordinatorStorage(t.id, "main")).toEqual({ rows: 0, alarm: null });
    expect(await registryRows("SELECT * FROM workspaces WHERE tenant_id = ? AND name = ?", t.id, "main")).toEqual([]);
    expect(((await get(`/v1/tenants/${t.id}/workspaces`, t.cred)).body as any[]).map((w) => w.name)).toEqual(["keep"]);
    const events = (await get(`/v1/tenants/${t.id}/events`, t.cred)).body as any[];
    expect(events.at(-1)).toMatchObject({ event: "workspace_deleted", workspace: "main", actor: { role: "tenant_admin", tenantId: t.id } });
    // The other workspace is untouched.
    expect((await get(`${keep.base}/state`, keep.agent)).body.leases).toHaveLength(1);
  });

  it("deletes a workspace by a name in the body, including one created while '.' and '..' were allowed, and nothing else", async () => {
    const t = await makeTenant(["main", "extra"]);
    const names = async () => ((await get(`/v1/tenants/${t.id}/workspaces`, t.cred)).body as any[]).map((w) => w.name).sort();
    for (const name of [".", ".."]) {
      // As an earlier version left it: a record, and a Coordinator bound to the tenant.
      await runInDurableObject(registry(), (_instance, state) => void state.storage.sql.exec("INSERT INTO workspaces (tenant_id, name, record) VALUES (?, ?, ?)", t.id, name, JSON.stringify({ tenantId: t.id, name, createdAt: Date.now() })));
      expect(await coordinator(t.id, name).bindTenant(t.id)).toBe(true);
      expect((await coordinatorStorage(t.id, name)).rows).toBeGreaterThan(0);
    }
    expect(await names()).toEqual([".", "..", "extra", "main"]);

    // Its own path leads nowhere: no workspace and no tenant is deleted, whoever asks.
    for (const token of [t.cred, OPERATOR]) {
      for (const name of [".", "..", "%2e", "%2e%2e"]) expect((await del(`/v1/tenants/${t.id}/workspaces/${name}`, token)).status, name).toBe(404);
    }
    expect(await names()).toEqual([".", "..", "extra", "main"]);

    for (const name of [".", "..", "extra"]) {
      const r = await post(`/v1/tenants/${t.id}/workspaces/remove`, t.cred, { name });
      expect(r, name).toEqual({ status: 200, body: { tenantId: t.id, workspace: name, deleted: true, coordinatorRows: 0, registryRecord: false } });
      expect(await coordinatorStorage(t.id, name)).toEqual({ rows: 0, alarm: null });
      expect((await post(`/v1/tenants/${t.id}/workspaces/remove`, t.cred, { name })).status, name).toBe(404);
    }
    expect(await names()).toEqual(["main"]);
    for (const name of [".", "..", undefined]) expect((await post(`/v1/tenants/${t.id}/workspaces`, t.cred, { name })).status, name).toBe(400);
    expect((await post(`/v1/tenants/${t.id}/workspaces/remove`, t.cred, {})).status).toBe(400);
    expect((await get(`${t.workspaces[0].base}/state`, t.workspaces[0].agent)).body.leases).toHaveLength(1);
  });

  it("makes its workspace tokens answer 401 like any unknown token, everywhere", async () => {
    const t = await makeTenant();
    const [main] = t.workspaces;
    expect((await del(main.base, t.cred)).status).toBe(200);
    const unknown = await get(`${main.base}/state`, "alm_never_issued");
    for (const token of [main.admin, main.agent]) {
      for (const [method, path] of [["GET", "state"], ["GET", "ledger?since=0"], ["POST", "heartbeat"], ["GET", "tokens"]]) {
        const r = await call(method, `${main.base}/${path}`, token, method === "POST" ? {} : undefined);
        expect(r, `${path}`).toEqual(unknown);
      }
    }
    expect(unknown.status).toBe(401);
    // MCP too.
    const mcp = await worker.fetch(
      new Request(`${ORIGIN}/mcp/${t.id}/main`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${main.agent}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      }),
      env,
    );
    expect(mcp.status).toBe(401);
    // The tenant's administrator is told the workspace does not exist.
    expect((await get(`${main.base}/state`, t.cred)).status).toBe(404);
  });

  it("closes the workspace's open dashboard sockets", async () => {
    const t = await makeTenant();
    const [main] = t.workspaces;
    const socket = frames(await worker.fetch(new Request(`${ORIGIN}${main.base}/live`, { headers: { upgrade: "websocket", authorization: `Bearer ${main.agent}` } }), env));
    await socket.next();
    expect((await del(main.base, t.cred)).status).toBe(200);
    expect(await socket.closed()).toBe(1008);
  });

  it("lets the name be created again as a fresh, empty workspace where the old tokens mean nothing", async () => {
    const t = await makeTenant();
    const [old] = t.workspaces;
    expect((await del(old.base, t.cred)).status).toBe(200);
    const again = await post(`/v1/tenants/${t.id}/workspaces`, t.cred, { name: "main" });
    expect(again.status).toBe(201);
    expect(again.body.created).toBe(true);
    const state = (await get(`${old.base}/state`, t.cred)).body;
    expect(state.leases).toEqual([]);
    expect(state.resources).toEqual([]);
    expect((await get(`${old.base}/tokens`, t.cred)).body).toEqual([]);
    expect((await get(`${old.base}/ledger?since=0`, t.cred)).body).toEqual([]);
    expect((await get(`${old.base}/probes`, t.cred)).body).toEqual([]);
    // The old tokens now reach the new Coordinator, which has never heard of them.
    for (const token of [old.admin, old.agent]) expect((await get(`${old.base}/state`, token)).status).toBe(401);
    // And it works as any new workspace does.
    const fresh = await makeWorkspaceIn(t, "main");
    expect((await get(`${old.base}/state`, fresh.agent)).body.leases).toHaveLength(1);
  });

  it("is the tenant administrator's, with its current credential only", async () => {
    const t = await makeTenant();
    const other = await makeTenant();
    const [main] = t.workspaces;
    expect((await del(main.base, OPERATOR)).status).toBe(403);
    for (const token of [undefined, "almt_garbage", other.cred, main.admin, main.agent, t.recovery]) {
      expect((await del(main.base, token)).status, String(token).slice(0, 8)).toBe(401);
    }
    const rotated = (await post(`/v1/tenants/${t.id}/rotate`, t.cred)).body.credential as string;
    expect((await del(main.base, t.cred)).status).toBe(401); // in its grace period
    expect((await get(`${main.base}/state`, main.agent)).status).toBe(200); // still there
    expect((await del(`/v1/tenants/${t.id}/workspaces/nope`, rotated)).status).toBe(404);
    expect((await del(`/v1/tenants/${t.id}/workspaces/a:b`, rotated)).status).toBe(404); // no such route
    expect((await del(main.base, rotated)).status).toBe(200);
    // A repeat after it finished: the workspace is gone.
    expect((await del(main.base, rotated)).status).toBe(404);
  });

  it("joins a concurrent repeat instead of racing it", async () => {
    const t = await makeTenant();
    const [main] = t.workspaces;
    const [a, b] = await Promise.all([del(main.base, t.cred), del(main.base, t.cred)]);
    expect([a.status, b.status]).toEqual([200, 200]);
    expect(a.body).toEqual(b.body);
    const events = ((await get(`/v1/tenants/${t.id}/events`, t.cred)).body as any[]).filter((e) => e.event === "workspace_deleted");
    expect(events).toHaveLength(1);
  });
});

/** makeWorkspace for a workspace already created (re-created after a deletion). */
async function makeWorkspaceIn(t: Tenant, name: string): Promise<Workspace> {
  const base = `/v1/tenants/${t.id}/workspaces/${name}`;
  const admin = (await post(`${base}/tokens`, t.cred, { role: "admin" })).body.token as string;
  expect((await post(`${base}/resources`, admin, { key: "res:a", rank: 10 })).status).toBe(200);
  const agent = (await post(`${base}/agents`, admin, { name: "builder" })).body.token as string;
  expect((await post(`${base}/claim`, agent, { key: "res:a", nonce: "fresh" })).body.status).toBe("granted");
  return { name, base, admin, agent };
}

describe("deleting a tenant", () => {
  it("by its administrator purges every workspace and leaves only a tombstone with no secrets", async () => {
    const t = await makeTenant(["main", "docs"]);
    const installation = 910000 + counter;
    expect((await post(`/v1/tenants/${t.id}/installations`, OPERATOR, { installationId: installation, reason: "test" })).status).toBe(200);
    const secrets = [t.cred, t.recovery, await hashToken(t.cred), await hashToken(t.recovery), `tenant ${t.id}`];
    expect(await registryDump()).toContain(secrets[2]); // the credential's hash is there before

    const r = await del(`/v1/tenants/${t.id}`, t.cred);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.deleted).toBe(true);
    expect(r.body.workspaces).toEqual([
      { tenantId: t.id, workspace: "docs", deleted: true, coordinatorRows: 0, registryRecord: false },
      { tenantId: t.id, workspace: "main", deleted: true, coordinatorRows: 0, registryRecord: false },
    ]);
    expect(r.body.tombstone).toMatchObject({ event: "tenant_deleted", tenantId: t.id, actor: { role: "tenant_admin", tenantId: t.id } });
    expect(r.body.tombstone.detail).toMatch(/^workspaces purged: 2; installations unbound: 1; deletion began at \d+$/);

    // Every Coordinator reports zero rows and no alarm.
    for (const w of t.workspaces) expect(await coordinatorStorage(t.id, w.name)).toEqual({ rows: 0, alarm: null });
    // No registry record remains: only the tombstone, and no secret, hash or label anywhere in the registry.
    expect(await registryRows("SELECT * FROM tenants WHERE id = ?", t.id)).toEqual([]);
    expect(await registryRows("SELECT * FROM workspaces WHERE tenant_id = ?", t.id)).toEqual([]);
    expect(await registryRows("SELECT * FROM installations WHERE tenant_id = ? OR installation_id = ?", t.id, installation)).toEqual([]);
    expect((await registryRows("SELECT event FROM events WHERE tenant_id = ?", t.id)).map((e) => e.event)).toEqual(["tenant_deleted"]);
    const dump = await registryDump();
    for (const secret of secrets) expect(dump).not.toContain(secret);
  });

  it("makes the tenant credential, its recovery code and every workspace token answer 401", async () => {
    const t = await makeTenant(["main"]);
    const [main] = t.workspaces;
    expect((await del(`/v1/tenants/${t.id}`, t.cred)).status).toBe(200);
    expect((await get(`/v1/tenants/${t.id}`, t.cred)).status).toBe(401);
    expect((await get(`/v1/tenants/${t.id}/workspaces`, t.cred)).status).toBe(401);
    expect((await post(`/v1/tenants/${t.id}/rotate`, t.cred)).status).toBe(401);
    expect((await post(`/v1/tenants/${t.id}/recover`, undefined, { recoveryCode: t.recovery })).status).toBe(401);
    for (const token of [t.cred, main.admin, main.agent]) expect((await get(`${main.base}/state`, token)).status).toBe(401);
    expect(((await get("/v1/tenants", OPERATOR)).body as any[]).some((x) => x.id === t.id)).toBe(false);
  });

  it("by the operator records the operator as the actor; a repeat returns the tombstone, which only the operator can read", async () => {
    const t = await makeTenant(["main"]);
    const r = await del(`/v1/tenants/${t.id}`, OPERATOR, { reason: "test" });
    expect(r.status).toBe(200);
    expect(r.body.tombstone.actor).toEqual({ role: "operator" });
    const again = await del(`/v1/tenants/${t.id}`, OPERATOR, { reason: "test" });
    expect(again.status).toBe(200);
    expect(again.body).toEqual({ tenantId: t.id, deleted: true, alreadyDeleted: true, workspaces: [], tombstone: r.body.tombstone });
    expect((await get(`/v1/tenants/${t.id}/events`, OPERATOR)).body).toEqual([r.body.tombstone]);
    expect((await get(`/v1/tenants/${t.id}/events`, t.cred)).status).toBe(401);
    expect((await del(`/v1/tenants/${t.id}`, t.cred)).status).toBe(401);
    expect((await del("/v1/tenants/never-existed", OPERATOR, { reason: "test" })).status).toBe(404);
  });

  it("is refused to every other credential, and to a credential in its rotation grace period", async () => {
    const t = await makeTenant(["main"]);
    const other = await makeTenant();
    const [main] = t.workspaces;
    for (const token of [undefined, "almt_garbage", other.cred, other.workspaces[0].admin, main.admin, main.agent, t.recovery]) {
      expect((await del(`/v1/tenants/${t.id}`, token)).status, String(token).slice(0, 8)).toBe(401);
    }
    await post(`/v1/tenants/${t.id}/rotate`, t.cred);
    expect((await del(`/v1/tenants/${t.id}`, t.cred)).status).toBe(401);
    expect((await get(`${main.base}/state`, main.agent)).status).toBe(200);
    expect((await get(`/v1/tenants/${t.id}`, OPERATOR)).body.deletingSince).toBeUndefined();
  });

  it("lets the id be created again as a fresh, empty tenant", async () => {
    const t = await makeTenant(["main"]);
    const [old] = t.workspaces;
    expect((await del(`/v1/tenants/${t.id}`, OPERATOR, { reason: "test" })).status).toBe(200);
    const created = await post("/v1/tenants", OPERATOR, { id: t.id, reason: "test" });
    expect(created.status).toBe(201);
    expect(created.body.tenant).toMatchObject({ id: t.id, status: "active", enrolled: false, workspaceCount: 0, installations: [] });
    const cred = (await post(`/v1/tenants/${t.id}/enroll`, undefined, { code: created.body.enrollment.code })).body.credential as string;
    expect(cred).not.toBe(t.cred);
    expect((await get(`/v1/tenants/${t.id}/workspaces`, cred)).body).toEqual([]);
    expect(((await get(`/v1/tenants/${t.id}/events`, cred)).body as any[]).map((e) => e.event)).toEqual(["tenant_created", "tenant_enrolled"]);
    expect((await get(`/v1/tenants/${t.id}`, t.cred)).status).toBe(401);
    // Its "main" is a fresh workspace; the old tokens mean nothing there.
    expect((await post(`/v1/tenants/${t.id}/workspaces`, cred, { name: "main" })).status).toBe(201);
    expect((await get(`${old.base}/state`, cred)).body.leases).toEqual([]);
    for (const token of [old.admin, old.agent]) expect((await get(`${old.base}/state`, token)).status).toBe(401);
  });

  it("never deletes the default tenant or its workspaces through these routes", async () => {
    const legacy = (await post("/v1/workspaces/legacy-del/tokens", OPERATOR, { role: "admin" })).body.token as string;
    // Refused whoever asks; no bearer at all is the usual 401.
    for (const token of [OPERATOR, legacy, "almt_garbage"]) {
      expect((await del("/v1/tenants/default", token)).status).toBe(403);
      expect((await del("/v1/tenants/default/workspaces/legacy-del", token)).status).toBe(403);
    }
    expect((await del("/v1/tenants/default")).status).toBe(401);
    expect((await get("/v1/workspaces/legacy-del/tokens", legacy)).status).toBe(200);
    // In hosted mode the default tenant does not exist at all.
    const hosted = { ...env, HOSTED_MODE: "true" } as typeof env;
    expect((await call("DELETE", "/v1/tenants/default", OPERATOR, undefined, hosted)).status).toBe(404);
    expect((await call("DELETE", "/v1/tenants/default/workspaces/legacy-del", OPERATOR, undefined, hosted)).status).toBe(404);
    // The Coordinator refuses to purge itself for the default tenant, or for a tenant that is not its own.
    const t = await makeTenant(["main"]);
    const stub = env.COORDINATOR.get(env.COORDINATOR.idFromName("legacy-del"));
    expect(await stub.purge("default")).toMatchObject({ purged: false });
    expect(await stub.purge(t.id)).toMatchObject({ purged: false });
    expect(await coordinator(t.id, "main").purge("someone-else")).toMatchObject({ purged: false });
    expect((await get("/v1/workspaces/legacy-del/tokens", legacy)).status).toBe(200);
    expect((await get(`${t.workspaces[0].base}/state`, t.workspaces[0].agent)).status).toBe(200);
  });
});

describe("a deletion that fails part way", () => {
  it("answers 503 with routing already stopped, refuses re-creation, and is finished by the same request", async () => {
    const t = await makeTenant(["main"]);
    const [main] = t.workspaces;
    const failed = await withPurgeFault(() => Promise.reject(new Error("injected")), () => del(main.base, t.cred));
    expect(failed.status).toBe(503);
    expect(failed.body.error).toBe("unavailable");
    // Marked: nothing is routed to it, and its name cannot be taken again until the deletion finishes.
    for (const token of [main.admin, main.agent]) expect((await get(`${main.base}/state`, token)).status).toBe(401);
    expect((await post(`/v1/tenants/${t.id}/workspaces`, t.cred, { name: "main" })).status).toBe(409);
    const listed = ((await get(`/v1/tenants/${t.id}/workspaces`, t.cred)).body as any[])[0];
    expect(listed).toMatchObject({ name: "main" });
    expect(listed.deletingSince).toBeGreaterThan(0);
    // Its data is still there: the record was not removed before the purge.
    expect((await coordinatorStorage(t.id, "main")).rows).toBeGreaterThan(0);

    const retried = await del(main.base, t.cred);
    expect(retried.status).toBe(200);
    expect(retried.body.coordinatorRows).toBe(0);
    expect(await coordinatorStorage(t.id, "main")).toEqual({ rows: 0, alarm: null });
    expect(await registryRows("SELECT * FROM workspaces WHERE tenant_id = ?", t.id)).toEqual([]);
  });

  it("does not remove the record when the Coordinator reports rows left", async () => {
    const t = await makeTenant(["main"]);
    const failed = await withPurgeFault(() => Promise.resolve({ purged: true, rows: 3 }), () => del(t.workspaces[0].base, t.cred));
    expect(failed.status).toBe(503);
    expect((await registryRows("SELECT * FROM workspaces WHERE tenant_id = ?", t.id)).length).toBe(1);
    expect((await del(t.workspaces[0].base, t.cred)).status).toBe(200);
  });

  it("finishes a workspace whose Coordinator was purged but whose record was not removed (stopped between the steps)", async () => {
    const t = await makeTenant(["main"]);
    const [main] = t.workspaces;
    // As if the registry stopped after the purge: the record is marked and the Coordinator is already empty.
    await runInDurableObject(registry(), (_i, state) => {
      const row = state.storage.sql.exec("SELECT record FROM workspaces WHERE tenant_id = ? AND name = 'main'", t.id).one();
      const record = { ...JSON.parse(String(row.record)), deletingSince: Date.now() };
      state.storage.sql.exec("UPDATE workspaces SET record = ? WHERE tenant_id = ? AND name = 'main'", JSON.stringify(record), t.id);
    });
    expect((await coordinator(t.id, "main").purge(t.id)).rows).toBe(0);
    const r = await del(main.base, t.cred);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ deleted: true, coordinatorRows: 0 });
    expect(await registryRows("SELECT * FROM workspaces WHERE tenant_id = ?", t.id)).toEqual([]);
  });

  it("leaves a tenant marked and unreachable after a failed purge, and the repeat (by the operator) finishes it", async () => {
    const t = await makeTenant(["docs", "main"]);
    // The first workspace ("docs") purges; the second fails.
    const partial = await withPurgeFault((call, real) => (call === 1 ? real() : Promise.reject(new Error("injected"))), () => del(`/v1/tenants/${t.id}`, t.cred));
    expect(partial.status).toBe(503);
    // Routing stopped for the whole tenant; its summary says it is being deleted; nothing else is accepted.
    for (const w of t.workspaces) for (const token of [w.admin, w.agent, t.cred]) expect((await get(`${w.base}/state`, token)).status).toBe(401);
    const summary = (await get(`/v1/tenants/${t.id}`, OPERATOR)).body;
    expect(summary.deletingSince).toBeGreaterThan(0);
    expect(summary.workspaceCount).toBe(1); // "docs" is done; "main" is not
    expect((await post(`/v1/tenants/${t.id}/workspaces`, t.cred, { name: "new" })).status).toBe(409);
    expect((await post(`/v1/tenants/${t.id}/resume`, OPERATOR, { reason: "test" })).status).toBe(409);
    expect(await coordinatorStorage(t.id, "docs")).toEqual({ rows: 0, alarm: null });
    expect((await coordinatorStorage(t.id, "main")).rows).toBeGreaterThan(0);

    const finished = await del(`/v1/tenants/${t.id}`, OPERATOR, { reason: "test" });
    expect(finished.status, JSON.stringify(finished.body)).toBe(200);
    expect(finished.body.workspaces.map((w: any) => w.workspace)).toEqual(["main"]);
    expect(finished.body.tombstone.detail).toMatch(/^workspaces purged: 2; installations unbound: 0;/);
    expect(await coordinatorStorage(t.id, "main")).toEqual({ rows: 0, alarm: null });
    expect((await registryRows("SELECT event FROM events WHERE tenant_id = ?", t.id)).map((e) => e.event)).toEqual(["tenant_deleted"]);
  });
});
