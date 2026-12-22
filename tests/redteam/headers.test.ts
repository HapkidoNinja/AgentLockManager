import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import "../../src/mcp/server"; // loaded here, not inside the first test that calls /mcp (tests/mcp-preload.test.ts)
import { bearer, makeTenant, makeTenantCrew, makeWorld, OPERATOR, send, workspaceCall, type Credential, type TestEnv, type World } from "./cast";
import { TENANT_ROUTES, WORKSPACE_ROUTES } from "./surface";

// The `x-alm-*` headers carry the Worker's own findings to the Coordinator (docs/design.md, "Tenants"). A client that
// sends them, repeated or in any case, must change nothing (docs/issues/085).

let w: World;
beforeAll(async () => {
  w = await makeWorld();
}, 30_000);

/** Every marker the Coordinator reads, naming the victim, each sent several times and in mixed case, plus one it does not know. */
const forged = (tenant: string): [string, string][] => [
  ["x-alm-tenant", tenant],
  ["X-ALM-Tenant", "default"],
  ["X-Alm-Tenant", tenant],
  ["X-ALM-TENANT-ADMIN", tenant],
  ["x-Alm-tenant-Admin", tenant],
  ["x-alm-tenant-AGENT-limit", "1000000"],
  ["X-Alm-Tenant-Agent-Limit", "1000000"],
  ["X-ALM-Anything", "1"],
];

const callers: [...Credential, status: number][] = [
  ["no credential", () => undefined, 401],
  ["a made-up token", () => bearer("alm_made_up"), 401],
  ["another tenant's administrator", (w) => bearer(w.other.cred), 401],
  ["another tenant's admin", (w) => bearer(w.otherMain.admin), 401],
  ["an expired admin token", (w) => bearer(w.main.dead["an expired admin token"]), 401],
  ["the operator", () => bearer(OPERATOR), 403],
];

describe("forged x-alm-* headers, repeated and in mixed case", () => {
  it.each(callers)("open no workspace route to %s", async (_name, header, status) => {
    const auth = await header(w);
    const before = await w.main.snapshot();
    const granted: string[] = [];
    for (const key of Object.keys(WORKSPACE_ROUTES)) {
      const r = await workspaceCall(w.main.base, key, w.main.target, { auth, headers: forged(w.victim.id) });
      if (r.status !== status) granted.push(`${key} -> ${r.status}, expected ${status}`);
    }
    expect(granted).toEqual([]);
    expect(await w.main.snapshot()).toEqual(before);
  });

  it("open no default-tenant workspace to a tenant's administrator, nor to nobody", async () => {
    for (const auth of [undefined, bearer(w.victim.cred), bearer(w.main.admin)]) {
      for (const tenant of [w.victim.id, "default"]) {
        for (const key of Object.keys(WORKSPACE_ROUTES)) {
          expect((await workspaceCall(w.legacy.base, key, w.legacy.target, { auth, headers: forged(tenant) })).status, key).toBe(401);
        }
      }
    }
  });

  it("do not make an agent an administrator", async () => {
    for (const [key, { who }] of Object.entries(WORKSPACE_ROUTES)) {
      if (who !== "admin") continue;
      expect((await workspaceCall(w.main.base, key, w.main.target, { auth: bearer(w.main.agent), headers: forged(w.victim.id) })).status, key).toBe(403);
    }
  });

  it("open no tenant route", async () => {
    for (const [key, route] of Object.entries(TENANT_ROUTES)) {
      const path = route.path.replace(":tenant", w.victim.id).replace(":workspace", "main");
      for (const auth of [undefined, bearer("almt_made_up"), bearer(w.other.cred)]) {
        const r = await send(key.split(" ")[0], path, { auth, body: route.body, headers: forged(w.victim.id) });
        expect([401, 403], `${key} -> ${r.status}`).toContain(r.status);
      }
    }
  });

  it("do not raise the tenant's agent limit", async () => {
    const t = await makeTenant("quota");
    const crew = await makeTenantCrew(t, "main");
    expect((await send("POST", `/v1/tenants/${t.id}/limits`, { auth: bearer(OPERATOR), body: { agentsPerWorkspace: 1, reason: "red team" } })).status).toBe(200);
    const r = await send("POST", `${crew.base}/agents`, { auth: bearer(crew.admin), body: { name: "one more" }, headers: forged(t.id) });
    expect(r).toMatchObject({ status: 429, body: { error: "tenant_limit" } });
  });
});

describe("what the Coordinator receives", () => {
  /** The environment, with every request to a Coordinator recorded on its way. */
  function recording(): { env: TestEnv; seen: Record<string, string>[] } {
    const seen: Record<string, string>[] = [];
    const COORDINATOR = {
      idFromName: (name: string) => env.COORDINATOR.idFromName(name),
      get: (id: DurableObjectId) => {
        const stub = env.COORDINATOR.get(id);
        return {
          fetch: (input: Request | string, init?: RequestInit) => {
            const request = new Request(input, init);
            seen.push(Object.fromEntries([...request.headers].filter(([name]) => name.startsWith("x-alm-") || name === "authorization")));
            return stub.fetch(request);
          },
        };
      },
    };
    return { env: { ...env, COORDINATOR } as unknown as TestEnv, seen };
  }

  it("is the Worker's own markers and nothing the client sent, over REST and MCP", async () => {
    const limit = { "x-alm-tenant-agent-limit": "100" };
    const admin = bearer(w.main.admin);
    const cases: [path: string, auth: string, expected: Record<string, string>][] = [
      [w.main.base, admin, { "x-alm-tenant": w.victim.id, authorization: admin, ...limit }],
      // The administrator's credential stays in the Worker.
      [w.main.base, bearer(w.victim.cred), { "x-alm-tenant": w.victim.id, "x-alm-tenant-admin": w.victim.id, ...limit }],
      [w.legacy.base, bearer(OPERATOR), { "x-alm-tenant": "default", authorization: bearer(OPERATOR) }],
      [w.main.mcp, admin, { "x-alm-tenant": w.victim.id, authorization: admin, ...limit }],
    ];
    for (const [path, auth, expected] of cases) {
      const { env: recorded, seen } = recording();
      const mcp = path === w.main.mcp;
      const opts = { auth, env: recorded, headers: [...forged(w.other.id), ["accept", "application/json, text/event-stream"]] as [string, string][] };
      const r = mcp
        ? await send("POST", path, { ...opts, body: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "state", arguments: {} } } })
        : await send("GET", `${path}/state`, opts);
      expect(r.status, path).toBe(200);
      expect(seen.length, path).toBe(mcp ? 2 : 1); // MCP checks the token first
      for (const headers of seen) expect(headers, path).toEqual(expected);
    }
  });

  it("is refused by the Coordinator itself if a repeated marker ever got through", async () => {
    const stub = env.COORDINATOR.get(env.COORDINATOR.idFromName(`${w.victim.id}:main`));
    const get = async (...headers: [string, string][]) => (await stub.fetch(new Request("https://coordinator/state", { headers }))).status;
    const id = w.victim.id;
    expect(await get(["x-alm-tenant", id], ["X-ALM-Tenant", id], ["x-alm-tenant-admin", id])).toBe(404);
    expect(await get(["x-alm-tenant", id], ["x-alm-tenant-admin", id], ["X-ALM-TENANT-ADMIN", id])).toBe(401);
    expect(await get(["x-alm-tenant", id], ["x-alm-tenant-admin", w.other.id], ["x-alm-tenant-admin", id])).toBe(401);
  });
});
