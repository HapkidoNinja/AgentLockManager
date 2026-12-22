import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import worker from "../../src/index";

// Tenants (docs/issues/049) in open mode (no API_TOKEN), as under `npm run dev`. Nothing here needs a
// credential, so the routing and the Coordinator's own tenant check are what keep two tenants apart.
// The credentialed matrix is tests/runtime-operator/tenancy.test.ts.

const ORIGIN = "https://example.test";
let counter = 0;

async function call(method: string, path: string, body?: unknown, token?: string) {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers["content-type"] = "application/json";
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await worker.fetch(new Request(`${ORIGIN}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }), env);
  let json: any = null;
  try {
    json = await res.json();
  } catch {
    /* none */
  }
  return { status: res.status, body: json };
}

async function tenant() {
  const id = `open${++counter}x${Math.random().toString(36).slice(2, 6)}`;
  const created = await call("POST", "/v1/tenants", { id, reason: "test" });
  expect(created.status).toBe(201);
  // Even in open mode creation hands out an enrollment code, never a credential (docs/issues/070).
  expect(created.body.credential).toBeUndefined();
  const cred = (await call("POST", `/v1/tenants/${id}/enroll`, { code: created.body.enrollment.code })).body.credential as string;
  expect((await call("POST", `/v1/tenants/${id}/workspaces`, { name: "main" }, cred)).status).toBe(201);
  const base = `/v1/tenants/${id}/workspaces/main`;
  await call("POST", `${base}/resources`, { key: "res:a", rank: 10 }, cred);
  const agent = (await call("POST", `${base}/agents`, { name: "builder" }, cred)).body;
  return { id, cred, base, agent };
}

describe("tenants in open mode", () => {
  it("run the whole lifecycle without credentials, and an agent works under its tenant's path", async () => {
    const t = await tenant();
    const claim = await call("POST", `${t.base}/claim`, { key: "res:a", nonce: "n1" }, t.agent.token);
    expect(claim.body.status).toBe("granted");
    expect((await call("GET", "/v1/tenants")).body.map((x: any) => x.id)).toContain(t.id);
  });

  it("keep two tenants' same-named workspaces apart", async () => {
    const a = await tenant();
    const b = await tenant();
    await call("POST", `${a.base}/claim`, { key: "res:a", nonce: "n1" }, a.agent.token);
    expect(((await call("GET", `${b.base}/state`)).body as any).leases).toEqual([]);
    expect(((await call("GET", `${a.base}/state`)).body as any).leases).toHaveLength(1);
  });

  it("refuse another tenant's token and credential, and a workspace or tenant that does not exist", async () => {
    const a = await tenant();
    const b = await tenant();
    for (const token of [b.agent.token, b.cred, "alm_made_up"]) {
      expect((await call("GET", `${a.base}/state`, undefined, token)).status, token.slice(0, 8)).toBe(401);
      expect((await call("POST", `${a.base}/claim`, { key: "res:a", nonce: "x" }, token)).status).toBe(401);
    }
    expect((await call("GET", `/v1/tenants/${a.id}/workspaces/ghost/state`, undefined, "alm_made_up")).status).toBe(401);
    expect((await call("GET", `/v1/tenants/${a.id}/workspaces/ghost/state`, undefined, a.cred)).status).toBe(404);
    expect((await call("GET", `/v1/tenants/no-such-tenant/workspaces/main/state`)).status).toBe(401);
    // Another tenant's administrator may not create in this tenant, nor read its workspaces.
    expect((await call("POST", `/v1/tenants/${a.id}/workspaces`, { name: "x" }, b.cred)).status).toBe(401);
    expect((await call("GET", `/v1/tenants/${a.id}/workspaces`, undefined, b.cred)).status).toBe(401);
  });

  it("stamp the Coordinator, which refuses a stamp that is not its tenant's even with no credential in play", async () => {
    const a = await tenant();
    const b = await tenant();
    const stub = env.COORDINATOR.get(env.COORDINATOR.idFromName(`${a.id}:main`));
    const state = (tenantStamp?: string) => stub.fetch(new Request("https://coordinator/state", { headers: tenantStamp ? { "x-alm-tenant": tenantStamp } : {} }));
    expect((await state(a.id)).status).toBe(200);
    expect((await state(b.id)).status).toBe(404);
    expect((await state()).status).toBe(404); // no stamp means the default tenant
    expect((await state("default")).status).toBe(404);
  });

  it("refuse everything for a suspended tenant, and resume it", async () => {
    const a = await tenant();
    expect((await call("POST", `/v1/tenants/${a.id}/suspend`, { reason: "test" })).status).toBe(200);
    expect((await call("GET", `${a.base}/state`, undefined, a.agent.token)).status).toBe(403);
    expect((await call("GET", `${a.base}/state`)).status).toBe(403);
    expect((await call("POST", `/v1/tenants/${a.id}/resume`, { reason: "test" })).status).toBe(200);
    expect((await call("GET", `${a.base}/state`, undefined, a.agent.token)).status).toBe(200);
  });

  it("leave the default tenant's workspaces where they were", async () => {
    const ws = `open-legacy-${++counter}`;
    expect((await call("POST", `/v1/workspaces/${ws}/resources`, { key: "res:a", rank: 10 })).status).toBe(200);
    expect((await call("GET", `/v1/tenants/default/workspaces/${ws}/state`)).body.resources).toHaveLength(1);
  });
});
