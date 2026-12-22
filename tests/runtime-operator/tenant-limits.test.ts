import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { hashToken } from "../../src/core/engine";
import { signWebhookBody } from "../../src/github/signature";
import worker from "../../src/index";
import { forgetResolved } from "../../src/tenancy/gateway";
import { RESOLVE_CACHE_MS, type RateLimitBinding } from "../../src/tenancy/limits";
import { fixture, REPO } from "../github-fixtures";

// Limits per client and per tenant (docs/issues/072), through the real Worker, tenant registry, Coordinators and
// SQLite, with the operator secret bound as in a deployment. The rules alone: tests/tenant-limits.test.ts.
// The flood here shows what an attacker's requests reach; its effect on another tenant's p95 is measured on staging.

const OPERATOR = env.API_TOKEN as string;
const ORIGIN = "https://example.test";
let counter = 0;

// The first /mcp request loads the MCP SDK, which can outlast a test's 5 s on a busy machine (see tests/runtime/limits.test.ts).
beforeAll(async () => {
  await import("../../src/mcp/server");
}, 60_000);

interface Opts {
  token?: string;
  body?: unknown;
  ip?: string;
  env?: typeof env;
  headers?: Record<string, string>;
}
async function call(method: string, path: string, o: Opts = {}): Promise<{ status: number; body: any; headers: Headers }> {
  const headers: Record<string, string> = { ...o.headers };
  if (o.token !== undefined) headers.authorization = `Bearer ${o.token}`;
  if (o.ip !== undefined) headers["cf-connecting-ip"] = o.ip;
  if (o.body !== undefined) headers["content-type"] = "application/json";
  const res = await worker.fetch(new Request(`${ORIGIN}${path}`, { method, headers, body: o.body === undefined ? undefined : JSON.stringify(o.body) }), o.env ?? env);
  let body: any = null;
  try {
    body = await res.json();
  } catch {
    /* not JSON */
  }
  return { status: res.status, body, headers: res.headers };
}
const get = (path: string, token?: string) => call("GET", path, { token });
const post = (path: string, token: string | undefined, body: unknown = {}) => call("POST", path, { token, body });

const registry = () => env.TENANTS.get(env.TENANTS.idFromName("registry"));

async function makeTenant(workspace = "main") {
  const id = `lim${++counter}x${Math.random().toString(36).slice(2, 6)}`;
  const created = await post("/v1/tenants", OPERATOR, { id, reason: "test" });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const enrolled = (await post(`/v1/tenants/${id}/enroll`, undefined, { code: created.body.enrollment.code })).body;
  const cred = enrolled.credential as string;
  expect((await post(`/v1/tenants/${id}/workspaces`, cred, { name: workspace })).status).toBe(201);
  const base = `/v1/tenants/${id}/workspaces/${workspace}`;
  await post(`${base}/resources`, cred, { key: "res:a", rank: 10 });
  const agent = (await post(`${base}/agents`, cred, { name: "builder" })).body as { id: string; token: string };
  expect(agent.token).toMatch(/^alm_/);
  return { id, cred, recovery: enrolled.recoveryCode as string, base, agent };
}
async function setLimits(id: string, limits: unknown) {
  const r = await post(`/v1/tenants/${id}/limits`, OPERATOR, { ...(limits as object), reason: "test" });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return r.body;
}

/** One window of a binding: counts per key and refuses at `limit`, as the documentation says the real one does. */
class OneWindow implements RateLimitBinding {
  readonly counts = new Map<string, number>();
  constructor(private readonly max: number) {}
  async limit({ key, delta = 1 }: { key: string; delta?: number }) {
    const count = this.counts.get(key) ?? 0;
    if (count >= this.max) return { success: false };
    this.counts.set(key, count + delta);
    return { success: true };
  }
}

/** The environment with every registry call counted by method. */
function countingRegistry(base: typeof env) {
  const calls: Record<string, number> = {};
  const TENANTS = {
    idFromName: (name: string) => base.TENANTS.idFromName(name),
    get: (id: DurableObjectId) => {
      const stub = base.TENANTS.get(id) as any;
      return new Proxy({}, { get: (_t, method: string) => (...args: unknown[]) => ((calls[method] = (calls[method] ?? 0) + 1), stub[method](...args)) });
    },
  };
  return { calls, env: { ...base, TENANTS } as unknown as typeof env };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  forgetResolved();
});

describe("the limit per client address", () => {
  it("answers a garbage-bearer flood with 429, keeps it off the registry, and leaves another tenant's claims alone", async () => {
    const a = await makeTenant();
    const b = await makeTenant();
    const counted = countingRegistry({ ...env, CLIENT_RATE_LIMIT: new OneWindow(600), TENANT_RATE_LIMIT: new OneWindow(600_000) } as typeof env);
    const statuses: Record<number, number> = {};
    const claims: number[] = [];
    // One second of the acceptance flood: 2,000 requests, a new made-up token each, all in one window.
    for (let i = 0; i < 2000; i += 50) {
      const replies = await Promise.all(
        Array.from({ length: 50 }, (_, j) => call("POST", `${a.base}/claim`, { token: `alm_garbage${i + j}`, ip: "192.0.2.66", body: { key: "res:a", nonce: `g${i + j}` }, env: counted.env })),
      );
      for (const r of replies) statuses[r.status] = (statuses[r.status] ?? 0) + 1;
      if (i % 200 === 0) claims.push((await call("POST", `${b.base}/claim`, { token: b.agent.token, ip: "198.51.100.7", body: { key: "res:a", nonce: `b${i}` }, env: counted.env })).status);
    }
    expect(statuses).toEqual({ 401: 600, 429: 1400 });
    expect(claims).toEqual(Array(10).fill(200));
    // What got past the limit was one question per workspace and 5 seconds, not one per token.
    expect(counted.calls.resolve).toBeLessThan(120);
    // The tenant under attack still works from its own address.
    expect((await call("GET", `${a.base}/state`, { token: a.agent.token, ip: "198.51.100.8", env: counted.env })).status).toBe(200);
  }, 20_000); // 2,000 real requests, the flood the acceptance line names: over 1 s alone and 2.4 s beside other builds

  it("comes before any registry call, on every kind of route", async () => {
    const t = await makeTenant();
    const counted = countingRegistry({ ...env, CLIENT_RATE_LIMIT: new OneWindow(0) } as typeof env);
    for (const [method, path] of [
      ["GET", `${t.base}/state`],
      ["GET", `${t.base}/live`],
      ["POST", `/mcp/${t.id}/main`],
      ["GET", `/dashboard/${t.id}/main`],
      ["GET", "/v1/tenants"],
      ["GET", `/v1/tenants/${t.id}`],
      ["POST", `/v1/tenants/${t.id}/enroll`],
      ["POST", `/v1/tenants/${t.id}/recover`],
      ["DELETE", `/v1/tenants/${t.id}`],
      ["GET", "/v1/workspaces/main/state"],
    ]) {
      const r = await call(method, path, { token: t.cred, ip: "192.0.2.1", body: method === "POST" ? {} : undefined, env: counted.env });
      expect([r.status, r.body?.error, r.body?.scope], `${method} ${path}`).toEqual([429, "rate_limited", "client"]);
      expect(r.headers.get("retry-after")).toBe("10");
    }
    expect(counted.calls).toEqual({});
    expect((await call("GET", "/health", { ip: "192.0.2.1", env: counted.env })).status).toBe(200);
  });

  it("does not count GitHub deliveries, and a flood of badly signed ones still reaches the registry at most 30 times", async () => {
    // Issue 076 counts signature failures in the registry, at most 30 an hour from one isolate. Any other call fails here.
    let reported = 0;
    const TENANTS = { idFromName: (n: string) => env.TENANTS.idFromName(n), get: () => ({ githubSignatureFailed: async () => void reported++ }) };
    const over = { ...env, TENANTS, CLIENT_RATE_LIMIT: new OneWindow(0) } as unknown as typeof env;
    for (let i = 0; i < 40; i++) expect((await call("POST", "/github/webhook", { ip: "192.0.2.1", body: {}, env: over })).status).toBe(401);
    expect(reported).toBe(30);
  });
});

describe("requests per minute", () => {
  it("answers 429 tenant_limit over the tenant's own limit, on REST, MCP and the dashboard socket, and other tenants go on", async () => {
    const a = await makeTenant();
    const b = await makeTenant();
    await setLimits(a.id, { requestsPerMinute: 3 });
    const limited = { ...env, TENANT_RATE_LIMIT: new OneWindow(600_000) } as typeof env;
    const statuses = [];
    for (let i = 0; i < 5; i++) statuses.push((await call("GET", `${a.base}/state`, { token: a.agent.token, env: limited })).status);
    expect(statuses).toEqual([200, 200, 200, 429, 429]);
    for (const [method, path, headers] of [
      ["POST", `${a.base}/claim`, {}],
      ["POST", `/mcp/${a.id}/main`, { accept: "application/json, text/event-stream" }],
      ["GET", `${a.base}/live`, { upgrade: "websocket" }],
    ] as [string, string, Record<string, string>][]) {
      const r = await call(method, path, { token: a.agent.token, body: method === "POST" ? {} : undefined, headers, env: limited });
      expect([r.status, r.body.error, r.body.limit], path).toEqual([429, "tenant_limit", "requestsPerMinute"]);
      expect(r.headers.get("retry-after")).toBe("10");
    }
    expect((await call("GET", `${b.base}/state`, { token: b.agent.token, env: limited })).status).toBe(200);
  });

  it("holds with the Rate Limiting binding itself", async () => {
    const t = await makeTenant();
    await setLimits(t.id, { requestsPerMinute: 3 });
    let ok = 0;
    for (let i = 0; i < 10; i++) if ((await get(`${t.base}/state`, t.agent.token)).status === 200) ok++;
    // Three, or up to six if the minute turned meanwhile.
    expect(ok).toBeGreaterThanOrEqual(3);
    expect(ok).toBeLessThanOrEqual(6);
  });

  it("does not tell an unknown tenant from a real one: both are counted against the default", async () => {
    const t = await makeTenant();
    const limited = { ...env, TENANT_RATE_LIMIT: new OneWindow(0) } as typeof env;
    const real = await call("GET", `${t.base}/state`, { token: "alm_garbage", env: limited });
    const unknown = await call("GET", "/v1/tenants/no-such-tenant/workspaces/main/state", { token: "alm_garbage", env: limited });
    expect(real.status).toBe(429);
    expect([unknown.status, unknown.body]).toEqual([real.status, real.body]);
  });

  it("leaves the token limiter in place", async () => {
    const t = await makeTenant();
    const statuses = await Promise.all(Array.from({ length: 200 }, () => get(`${t.base}/state`, t.agent.token)));
    const refused = statuses.filter((r) => r.status === 429);
    expect(refused.length).toBeGreaterThan(0);
    expect(refused[0].body).toMatchObject({ error: "rate_limited", scope: "token" });
  });
});

describe("the tenant's limits record", () => {
  it("is set by the operator, read by the tenant, and in its events", async () => {
    const t = await makeTenant();
    expect((await get(`/v1/tenants/${t.id}`, t.cred)).body.limits).toEqual({ workspaces: 50, agentsPerWorkspace: 100, requestsPerMinute: 6000, watchesPerWorkspace: 500 });
    expect((await post(`/v1/tenants/${t.id}/limits`, t.cred, { workspaces: 200 })).status).toBe(403);
    expect((await post(`/v1/tenants/${t.id}/limits`, OPERATOR, { workspaces: 201, reason: "test" })).status).toBe(400);
    expect((await setLimits(t.id, { workspaces: 3 })).limits.workspaces).toBe(3);
    expect((await get(`/v1/tenants/${t.id}`, t.cred)).body.limits.workspaces).toBe(3);
    const events = (await get(`/v1/tenants/${t.id}/events`, t.cred)).body as any[];
    expect(events.at(-1)).toMatchObject({ event: "tenant_limits_changed", actor: { role: "operator" }, detail: "workspaces: 50 -> 3" });
  });

  it("caps workspaces with 429 tenant_limit, and deleting one makes room", async () => {
    const t = await makeTenant();
    await setLimits(t.id, { workspaces: 2 });
    expect((await post(`/v1/tenants/${t.id}/workspaces`, t.cred, { name: "two" })).status).toBe(201);
    const third = await post(`/v1/tenants/${t.id}/workspaces`, t.cred, { name: "three" });
    expect(third.status).toBe(429);
    expect(third.body).toMatchObject({ error: "tenant_limit", limit: "workspaces" });
    expect((await call("DELETE", `/v1/tenants/${t.id}/workspaces/two`, { token: t.cred })).status).toBe(200);
    expect((await post(`/v1/tenants/${t.id}/workspaces`, t.cred, { name: "three" })).status).toBe(201);
  });

  it("caps active agents per workspace with 429 tenant_limit, also when they register at once, and revoking one makes room", async () => {
    const t = await makeTenant(); // has one agent
    await setLimits(t.id, { agentsPerWorkspace: 3 });
    // A client cannot raise its own limit with the Worker's header.
    const forged = { "x-alm-tenant-agent-limit": "999" };
    const replies = await Promise.all(Array.from({ length: 6 }, (_, i) => call("POST", `${t.base}/agents`, { token: t.cred, body: { name: `a${i}` }, headers: forged })));
    expect(replies.map((r) => r.status).sort()).toEqual([200, 200, 429, 429, 429, 429]);
    expect(replies.find((r) => r.status === 429)!.body).toMatchObject({ error: "tenant_limit", limit: "agentsPerWorkspace" });
    expect((await post(`${t.base}/revoke`, t.cred, { agentId: t.agent.id })).status).toBe(200);
    expect((await post(`${t.base}/agents`, t.cred, { name: "next" })).status).toBe(200);
    expect((await post(`${t.base}/agents`, t.cred, { name: "over" })).status).toBe(429);
  });

  it("caps watched pull requests per workspace: a new one is refused with 429, one already watched is not", async () => {
    const t = await makeTenant(REPO.fullName.replace("/", "."));
    const installationId = 720_000 + counter;
    expect((await post(`/v1/tenants/${t.id}/installations`, OPERATOR, { installationId, reason: "test" })).status).toBe(200);
    await setLimits(t.id, { watchesPerWorkspace: 2 });
    const deliver = async (number: number, action = "opened") => {
      const payload = fixture("pull_request.opened");
      payload.action = action;
      payload.installation.id = installationId;
      payload.pull_request.number = number;
      payload.number = number;
      const headers = { "x-github-event": "pull_request", "x-hub-signature-256": await signWebhookBody(env.GITHUB_WEBHOOK_SECRET!, JSON.stringify(payload)) };
      return call("POST", "/github/webhook", { body: payload, headers });
    };
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("{}", { status: 503 })); // no GitHub in this test
    expect([(await deliver(1)).status, (await deliver(2)).status]).toEqual([202, 202]);
    const third = await deliver(3);
    expect(third.status).toBe(429);
    expect(third.body).toMatchObject({ error: "tenant_limit", limit: "watchesPerWorkspace" });
    expect((await deliver(2, "synchronize")).status).toBe(202);
    const watched = await runInDurableObject(env.COORDINATOR.get(env.COORDINATOR.idFromName(`${t.id}:${REPO.fullName.replace("/", ".")}`)), (_i, state) =>
      state.storage.sql.exec("SELECT number FROM github_pulls ORDER BY number").toArray().map((r) => Number(r.number)),
    );
    expect(watched).toEqual([1, 2]); // the refused one pushed nobody out
    expect((await deliver(1, "closed")).status).toBe(202);
    expect((await deliver(3)).status).toBe(202);
    for (const n of [2, 3]) await deliver(n, "closed"); // so no alarm goes on trying to post after the test
  });
});

describe("the 5-second cache of registry answers", () => {
  // The registry called directly stands for a change made through another isolate, which cannot drop this one's cache.

  it("asks the registry once for repeated requests, and again after 5 seconds", async () => {
    const t = await makeTenant();
    forgetResolved();
    vi.useFakeTimers({ toFake: ["Date"] });
    const counted = countingRegistry(env);
    for (let i = 0; i < 5; i++) expect((await call("GET", `${t.base}/state`, { token: t.agent.token, env: counted.env })).status).toBe(200);
    expect(counted.calls.resolve).toBe(1);
    vi.setSystemTime(Date.now() + RESOLVE_CACHE_MS);
    await call("GET", `${t.base}/state`, { token: t.agent.token, env: counted.env });
    expect(counted.calls.resolve).toBe(2);
  });

  it("lets a tenant credential replaced elsewhere work for at most 5 seconds more, and here not at all", async () => {
    const t = await makeTenant();
    forgetResolved(); // so the 5 seconds start below
    vi.useFakeTimers({ toFake: ["Date"] });
    expect((await get(`${t.base}/state`, t.cred)).status).toBe(200);
    const recovered = await registry().recoverCredential(t.id, await hashToken(t.recovery));
    if (!recovered.ok) throw new Error(recovered.message);
    vi.setSystemTime(Date.now() + RESOLVE_CACHE_MS - 1);
    expect((await get(`${t.base}/state`, t.cred)).status).toBe(200); // the documented lag
    vi.setSystemTime(Date.now() + 1);
    expect((await get(`${t.base}/state`, t.cred)).status).toBe(401);
    // Through this isolate it is immediate.
    const { credential, recoveryCode } = recovered.value;
    expect((await get(`${t.base}/state`, credential)).status).toBe(200);
    expect((await post(`/v1/tenants/${t.id}/recover`, undefined, { recoveryCode })).status).toBe(200);
    expect((await get(`${t.base}/state`, credential)).status).toBe(401);
  });

  it("does not delay a revoked workspace token", async () => {
    const t = await makeTenant();
    expect((await get(`${t.base}/state`, t.agent.token)).status).toBe(200);
    await post(`${t.base}/revoke`, t.cred, { agentId: t.agent.id });
    expect((await get(`${t.base}/state`, t.agent.token)).status).toBe(401);
  });

  it("does not delay a suspension made elsewhere: the workspace itself refuses", async () => {
    const t = await makeTenant();
    expect((await get(`${t.base}/state`, t.agent.token)).status).toBe(200);
    await registry().setStatus(t.id, "suspended", { role: "operator" }, "test");
    const r = await get(`${t.base}/state`, t.agent.token);
    expect([r.status, r.body.error]).toEqual([403, "tenant_suspended"]);
  });

  it("does not serve a workspace or tenant deleted elsewhere, and answers 401 without a security event", async () => {
    const logged = vi.spyOn(console, "log"); // where security events go (src/ops/events.ts)
    for (const scope of ["workspace", "tenant"] as const) {
      const t = await makeTenant();
      forgetResolved();
      vi.useFakeTimers({ toFake: ["Date"] });
      for (const token of [t.agent.token, t.cred]) expect((await get(`${t.base}/state`, token)).status).toBe(200);
      const by = { role: "tenant_admin", tenantId: t.id, credentialHash: await hashToken(t.cred) } as const;
      const done = scope === "workspace" ? await registry().deleteWorkspace(t.id, "main", by) : await registry().deleteTenant(t.id, by, undefined);
      expect(done.ok).toBe(true);
      for (const token of [t.agent.token, t.cred]) {
        const r = await get(`${t.base}/state`, token);
        expect([r.status, r.body], scope).toEqual([401, { error: "unauthorized", message: "Invalid or revoked token." }]);
      }
      // Nothing was written to the purged workspace by those requests.
      const rows = await runInDurableObject(env.COORDINATOR.get(env.COORDINATOR.idFromName(`${t.id}:main`)), (i) => (i as unknown as { storedRows(): number }).storedRows());
      expect(rows).toBe(0);
      vi.setSystemTime(Date.now() + RESOLVE_CACHE_MS);
      expect((await get(`${t.base}/state`, t.agent.token)).status).toBe(401);
      expect((await get(`${t.base}/state`, t.cred)).status).toBe(scope === "workspace" ? 404 : 401);
      vi.useRealTimers();
    }
    expect(JSON.stringify(logged.mock.calls)).not.toContain("security_event");
  });
});
