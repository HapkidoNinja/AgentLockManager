import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import worker from "../../src/index";

// Monitoring (docs/issues/075) in the Workers runtime: GET verify on a real Durable Object, a seeded corrupt
// state, and the security_event for a mis-stamped request. Open mode, as under `npm run dev`.

const ORIGIN = "https://example.test";
let counter = 0;

async function call(method: string, path: string, body?: unknown) {
  const res = await worker.fetch(new Request(`${ORIGIN}${path}`, { method, headers: body !== undefined ? { "content-type": "application/json" } : {}, body: body === undefined ? undefined : JSON.stringify(body) }), env);
  return { status: res.status, body: (await res.json()) as any };
}

afterEach(() => vi.restoreAllMocks());

describe("GET verify", () => {
  it("is ok after real claims and writes nothing", async () => {
    const ws = `/v1/workspaces/verify-${++counter}-${Math.random().toString(36).slice(2, 6)}`;
    const a = (await call("POST", `${ws}/agents`, { name: "a" })).body.id;
    expect((await call("POST", `${ws}/claim`, { agentId: a, key: "path:src/", nonce: "n1" })).body.status).toBe("granted");
    const before = (await call("GET", `${ws}/ledger`)).body.length;
    const verify = await call("GET", `${ws}/verify`);
    expect(verify.status).toBe(200);
    expect(verify.body).toMatchObject({ ok: true, violationCount: 0, liveLeases: 1 });
    expect((await call("GET", `${ws}/ledger`)).body.length).toBe(before);
  });

  it("fails on a corrupt state: two exclusive leases for one key, written behind the engine's back", async () => {
    const name = `verify-bad-${++counter}-${Math.random().toString(36).slice(2, 6)}`;
    const ws = `/v1/workspaces/${name}`;
    await call("GET", `${ws}/state`); // creates the object
    const stub = env.COORDINATOR.get(env.COORDINATOR.idFromName(name));
    await runInDurableObject(stub, async (_instance, state) => {
      const now = Date.now();
      for (const [id, agent, token] of [["l1", "a", 1], ["l2", "b", 2]] as const) {
        const lease = { id, key: "db:schema", agentId: agent, mode: "exclusive", rank: 1, fencingToken: token, grantedAt: now, heartbeatAt: now, ttlMs: 600_000 };
        state.storage.sql.exec("INSERT INTO leases (id, key, agent_id, lease) VALUES (?, ?, ?, ?)", id, "db:schema", agent, JSON.stringify(lease));
      }
    });
    const verify = await call("GET", `${ws}/verify`);
    expect(verify.status).toBe(200);
    expect(verify.body.ok).toBe(false);
    expect(verify.body.violations.map((v: any) => v.invariant)).toEqual(["exclusive_overlap"]);
  });
});

describe("security_event", () => {
  it("is emitted once for a request stamped with another tenant, and not for an ordinary request", async () => {
    const name = `tenant-ev-${++counter}-${Math.random().toString(36).slice(2, 6)}`;
    await call("GET", `/v1/workspaces/${name}/state`); // binds the workspace to the default tenant
    const stub = env.COORDINATOR.get(env.COORDINATOR.idFromName(name));
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: unknown) => void lines.push(String(line)));
    expect((await stub.fetch(new Request("https://coordinator/state"))).status).toBe(200);
    expect(lines.filter((l) => l.includes("security_event"))).toEqual([]);
    expect((await stub.fetch(new Request("https://coordinator/state", { headers: { "x-alm-tenant": "intruder" } }))).status).toBe(404);
    const events = lines.map((l) => JSON.parse(l)).filter((e) => e.type === "security_event");
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ name: "tenant_refused", source: "http", reason: "name_mismatch", stamped: "intruder" });
    expect(JSON.stringify(events[0])).not.toMatch(/authorization|bearer/i);
  });

  it("is emitted for a workspace refusing an RPC call for the wrong tenant (the webhook path)", async () => {
    const name = `tenant-rpc-${++counter}-${Math.random().toString(36).slice(2, 6)}`;
    await call("GET", `/v1/workspaces/${name}/state`);
    const stub = env.COORDINATOR.get(env.COORDINATOR.idFromName(name));
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: unknown) => void lines.push(String(line)));
    expect(await stub.githubForget(1, 1, "intruder")).toBe(false);
    const events = lines.map((l) => JSON.parse(l)).filter((e) => e.type === "security_event");
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ name: "tenant_refused", source: "rpc" });
  });
});
