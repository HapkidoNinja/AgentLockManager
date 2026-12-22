import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WebhookBody } from "../../src/core/webhook-protocol";
import { verifyWebhook, WEBHOOK_HEADERS } from "../../src/core/webhook-protocol";
import worker from "../../src/index";
import { captured } from "../log-guard";

// The tenant security webhook and the operator's reason (docs/issues/074), through the real Worker, the tenant
// registry's SQLite and its own alarm, with a fake endpoint in place of the network. The acceptance lines:
//   - the webhook fires within 60 s of each operator action (a restore's is in restore.test.ts);
//   - an operator call without a reason gives 400.
// The rules alone (retries, the bound on the queue, signatures) are tests/tenant-webhook.test.ts.

const OPERATOR = env.API_TOKEN as string;
let counter = 0;

interface Reply { status: number; body: any; headers: Headers }
async function call(method: string, path: string, token?: string, body?: unknown): Promise<Reply> {
  const headers: Record<string, string> = token === undefined ? {} : { authorization: `Bearer ${token}` };
  const res = await worker.fetch(new Request(`https://example.test${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }), env);
  return { status: res.status, body: await res.json().catch(() => null), headers: res.headers };
}
const post = (path: string, token?: string, body: unknown = {}) => call("POST", path, token, body);
const get = (path: string, token?: string) => call("GET", path, token);
const registry = () => env.TENANTS.get(env.TENANTS.idFromName("registry"));
const rows = (query: string, ...bindings: unknown[]) => runInDurableObject(registry(), (_i, s) => s.storage.sql.exec(query, ...bindings).toArray());

/** The fake endpoints: every request that reached one, and how each host answers. */
interface Got { url: string; at: number; headers: Headers; raw: string; body: WebhookBody }
let got: Got[] = [];
let answers: Record<string, () => Promise<Response>> = {};
beforeEach(() => {
  got = [];
  answers = {};
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    expect(init.redirect).toBe("manual");
    const raw = init.body as string;
    got.push({ url, at: Date.now(), headers: new Headers(init.headers), raw, body: JSON.parse(raw) });
    return (answers[new URL(url).host] ?? (async () => new Response(null, { status: 204 })))();
  });
});
afterEach(async () => {
  // Nothing may go out once the fake is gone.
  await rows("DELETE FROM webhook_queue");
  vi.unstubAllGlobals();
});

/** Waits for the registry's own alarm to send it; nothing here fires the alarm. */
const arrival = (tenant: string, event: string, host?: string) =>
  vi.waitFor(() => {
    const g = got.find((x) => x.body.tenantId === tenant && x.body.event === event && (!host || new URL(x.url).host === host));
    if (!g) throw new Error(`no ${event} yet`);
    return g;
  }, { timeout: 15_000, interval: 20 });

const verified = (g: Got, secret: string) => verifyWebhook(secret, { timestamp: g.headers.get(WEBHOOK_HEADERS.timestamp), signature: g.headers.get(WEBHOOK_HEADERS.signature), body: g.raw }, g.at);

async function makeTenant() {
  const id = `hook${++counter}x${Math.random().toString(36).slice(2, 6)}`;
  const { code } = (await post("/v1/tenants", OPERATOR, { id, reason: "test" })).body.enrollment;
  const enrolled = (await post(`/v1/tenants/${id}/enroll`, undefined, { code })).body;
  return { id, t: `/v1/tenants/${id}`, code: code as string, cred: enrolled.credential as string, recovery: enrolled.recoveryCode as string };
}
async function hooked(host = `h${counter}.example.com`) {
  const tenant = await makeTenant();
  const url = `https://${host}/in/${crypto.randomUUID()}`;
  const set = await post(`${tenant.t}/webhook`, tenant.cred, { url });
  expect(set.status, JSON.stringify(set.body)).toBe(200);
  await arrival(tenant.id, "webhook_set");
  return { ...tenant, url, secret: set.body.secret as string };
}

describe("an operator call without a reason", () => {
  const ROUTES: [string, string, Record<string, unknown>][] = [
    ["POST", "/v1/tenants", { id: "never-made" }],
    ["POST", ":t/enrollment", {}],
    ["POST", ":t/suspend", {}],
    ["POST", ":t/resume", {}],
    ["POST", ":t/limits", { workspaces: 3 }],
    ["POST", ":t/installations", { installationId: 740001 }],
    ["POST", ":t/installations/remove", { installationId: 740001 }],
    ["POST", ":t/workspaces/main/restore", { minutesAgo: 10 }],
    ["DELETE", ":t", {}],
  ];

  it.each(ROUTES)("gives 400: %s %s", async (method, route, body) => {
    const tenant = await makeTenant();
    await post(`${tenant.t}/workspaces`, tenant.cred, { name: "main" });
    const path = route.replace(":t", tenant.t);
    const before = [(await get(tenant.t, OPERATOR)).body, (await get(`${tenant.t}/events`, OPERATOR)).body];
    for (const bad of [{}, { reason: null }, { reason: "" }, { reason: "  " }, { reason: 7 }, { reason: "x".repeat(513) }, { reason: "two\nlines" }, { reason: `leaked: ${tenant.cred}` }]) {
      const r = await call(method, path, OPERATOR, { ...body, ...bad });
      expect([r.status, r.body.error, r.body.field], JSON.stringify(bad)).toEqual([400, "invalid_input", "reason"]);
      expect(JSON.stringify(r.body)).not.toContain(tenant.cred);
    }
    expect([(await get(tenant.t, OPERATOR)).body, (await get(`${tenant.t}/events`, OPERATOR)).body]).toEqual(before);
  });

  it("gives 400 for a DELETE with no body at all, and the tenant's own administrator needs no reason", async () => {
    const tenant = await makeTenant();
    expect(await call("DELETE", tenant.t, OPERATOR)).toMatchObject({ status: 400, body: { field: "reason", message: expect.stringContaining("reason is required") } });
    expect((await call("DELETE", tenant.t, tenant.cred)).status).toBe(200);
  });
});

describe("the webhook", () => {
  it("fires within 60 s of each operator action, signed, with the reason, and holds no secret", async () => {
    const tenant = await hooked();
    const actions: [string, string, Record<string, unknown>][] = [
      ["tenant_suspended", "suspend", {}],
      ["tenant_resumed", "resume", {}],
      ["tenant_limits_changed", "limits", { workspaces: 7 }],
      ["installation_bound", "installations", { installationId: 740100 }],
      ["installation_unbound", "installations/remove", { installationId: 740100 }],
    ];
    const check = async (event: string, reason: string, began: number) => {
      const g = await arrival(tenant.id, event);
      expect(g.at - began).toBeLessThan(60_000);
      expect(g.url).toBe(tenant.url);
      expect(await verified(g, tenant.secret)).toBe(true);
      expect(g.body).toMatchObject({ event, tenantId: tenant.id, actor: { role: "operator" }, reason: { untrusted_text: reason } });
      expect(g.headers.get(WEBHOOK_HEADERS.id)).toBe(g.body.id);
      expect(g.raw).not.toMatch(/alm[a-z]*_/);
      return g;
    };
    for (const [event, route, body] of actions) {
      const reason = `because of ${event}`;
      const began = Date.now();
      expect((await post(`${tenant.t}/${route}`, OPERATOR, { ...body, reason })).status).toBe(200);
      const g = await check(event, reason, began);
      const events = await get(`${tenant.t}/events?since=${g.body.seq - 1}`, tenant.cred);
      expect(events.body[0]).toMatchObject({ seq: g.body.seq, event, reason });
      expect(events.headers.get("x-untrusted-fields")).toBe("reason, detail");
    }
    const began = Date.now();
    expect((await call("DELETE", tenant.t, OPERATOR, { reason: "pilot ended" })).body.tombstone.reason).toBe("pilot ended");
    await check("tenant_deletion_started", "pilot ended", began);
    await check("tenant_deleted", "pilot ended", began);
    // The deletion is complete: neither the address nor the secret is left once the last notice has gone.
    await vi.waitFor(async () => expect(await rows("SELECT id FROM webhook_queue WHERE tenant_id = ?", tenant.id)).toEqual([]));
    expect(await rows("SELECT * FROM webhooks WHERE tenant_id = ?", tenant.id)).toEqual([]);
  }, 60_000);

  it("fires for credential events", async () => {
    const tenant = await hooked();
    expect((await post(`${tenant.t}/enroll`, undefined, { code: tenant.code })).status).toBe(401); // the used code, tried again
    expect((await arrival(tenant.id, "tenant_enrollment_refused")).body.actor.role).toBe("enrollment_code");
    const cred = (await post(`${tenant.t}/rotate`, tenant.cred)).body.credential;
    expect((await arrival(tenant.id, "tenant_credential_rotated")).body.actor).toEqual({ role: "tenant_admin", tenantId: tenant.id });
    await post(`${tenant.t}/recover`, undefined, { recoveryCode: tenant.recovery });
    const g = await arrival(tenant.id, "tenant_credential_recovered");
    expect(await verified(g, tenant.secret)).toBe(true);
    for (const x of got) for (const secret of [tenant.cred, cred, tenant.recovery, tenant.code, tenant.secret]) expect(x.raw).not.toContain(secret);
  });

  it("that hangs or fails neither delays nor fails the action, nor another tenant's notice", async () => {
    const slow = await hooked("slow.example.com");
    const broken = await hooked("broken.example.com");
    const fine = await hooked("fine.example.com");
    let release!: () => void;
    const held = new Promise<Response>((resolve) => (release = () => resolve(new Response())));
    answers["slow.example.com"] = () => held;
    answers["broken.example.com"] = async () => { throw new TypeError("no route to host"); };
    for (const tenant of [slow, broken, fine]) {
      const began = Date.now();
      expect((await post(`${tenant.t}/suspend`, OPERATOR, { reason: "test" })).status).toBe(200);
      expect((await get(tenant.t, OPERATOR)).body.status).toBe("suspended");
      expect(Date.now() - began).toBeLessThan(2_000); // the slow endpoint is given 5 s
    }
    const g = await arrival(fine.id, "tenant_suspended");
    expect(g.at - g.body.ts).toBeLessThan(4_000);
    // Actions on the slow tenant itself do not wait either.
    const began = Date.now();
    expect((await post(`${slow.t}/resume`, OPERATOR, { reason: "test" })).status).toBe(200);
    expect(Date.now() - began).toBeLessThan(2_000);
    await vi.waitFor(async () => expect((await get(`${broken.t}/webhook`, broken.cred)).body.webhook).toMatchObject({ pending: 1, lastFailure: { error: "network" } }), { timeout: 5_000 });
    release(); // so that the next test does not find the registry's alarm still waiting for it
  }, 30_000);

  it("retries with the same id and a fresh signature", async () => {
    const tenant = await hooked();
    answers[new URL(tenant.url).host] = async () => new Response("nope", { status: 500 });
    await post(`${tenant.t}/suspend`, OPERATOR, { reason: "test" });
    const first = await arrival(tenant.id, "tenant_suspended");
    await vi.waitFor(async () => expect((await get(`${tenant.t}/webhook`, tenant.cred)).body.webhook.lastFailure).toMatchObject({ error: "http_status", status: 500 }));
    delete answers[new URL(tenant.url).host];
    got = [];
    await rows("UPDATE webhook_queue SET next_at = 0 WHERE tenant_id = ?", tenant.id); // the 10 s are over
    await runDurableObjectAlarm(registry());
    const second = await arrival(tenant.id, "tenant_suspended");
    expect(second.body).toEqual(first.body);
    expect(Number(second.headers.get(WEBHOOK_HEADERS.timestamp))).toBeGreaterThanOrEqual(Number(first.headers.get(WEBHOOK_HEADERS.timestamp)));
    expect(await verified(second, tenant.secret)).toBe(true);
    await vi.waitFor(async () => expect((await get(`${tenant.t}/webhook`, tenant.cred)).body.webhook).toMatchObject({ pending: 0, undelivered: 0, lastDeliveredAt: expect.any(Number) }));
  });

  it("gives up on a redirect without following it, and logs neither the address nor the reason", async () => {
    const tenant = await hooked();
    answers[new URL(tenant.url).host] = async () => new Response(null, { status: 307, headers: { location: "https://169.254.169.254/" } });
    await post(`${tenant.t}/suspend`, OPERATOR, { reason: "a very particular reason" });
    await vi.waitFor(async () => expect((await get(`${tenant.t}/webhook`, tenant.cred)).body.webhook).toMatchObject({ pending: 0, undelivered: 1, lastFailure: { error: "redirect", status: 307 } }));
    expect(got.filter((g) => g.url.includes("169.254"))).toEqual([]);
    const line = captured().find((l) => l.includes("tenant_webhook_failed") && l.includes(tenant.id))!;
    expect(Object.keys(JSON.parse(line)).sort()).toEqual(["attempts", "error", "event", "name", "noticeId", "status", "tenantId", "ts", "type"]);
    const all = captured().join("\n");
    for (const hidden of [tenant.url, new URL(tenant.url).host, new URL(tenant.url).pathname, tenant.secret, "a very particular reason"]) expect(all).not.toContain(hidden);
  });
});

describe("the webhook's routes", () => {
  it("are the tenant administrator's: the operator, workspace admins and other tenants are refused", async () => {
    const tenant = await hooked();
    const other = await makeTenant();
    await post(`${tenant.t}/workspaces`, tenant.cred, { name: "main" });
    const admin = (await post(`${tenant.t}/workspaces/main/tokens`, tenant.cred, { role: "admin" })).body.token;
    for (const [token, status] of [[OPERATOR, 403], [other.cred, 401], [admin, 401], [undefined, 401]] as const) {
      expect((await get(`${tenant.t}/webhook`, token)).status).toBe(status);
      for (const route of ["webhook", "webhook/secret", "webhook/remove"]) expect((await post(`${tenant.t}/${route}`, token, { url: "https://evil.example.com/x" })).status, route).toBe(status);
    }
    expect((await get(`${tenant.t}/webhook`, tenant.cred)).body.webhook.host).toBe(new URL(tenant.url).host);
    expect((await get(tenant.t, OPERATOR)).body.securityWebhook).toBe(true);
    expect((await get(other.t, OPERATOR)).body.securityWebhook).toBe(false);
  });

  it("show a secret once, when it is issued, and sign with old and new after a change", async () => {
    const tenant = await hooked();
    expect(tenant.secret).toMatch(/^almhook_[\w-]{43}$/);
    const again = await post(`${tenant.t}/webhook`, tenant.cred, { url: tenant.url });
    expect(again.body).not.toHaveProperty("secret");
    got = [];
    const rotated = await post(`${tenant.t}/webhook/secret`, tenant.cred);
    expect(rotated.headers.get("cache-control")).toBe("no-store");
    expect(rotated.body.secret).not.toBe(tenant.secret);
    expect(rotated.body.webhook.previousSecretExpiresAt - rotated.body.webhook.secretIssuedAt).toBe(24 * 60 * 60_000);
    const g = await arrival(tenant.id, "webhook_secret_rotated");
    for (const secret of [tenant.secret, rotated.body.secret]) expect(await verified(g, secret)).toBe(true);
    const seen = JSON.stringify([(await get(`${tenant.t}/webhook`, tenant.cred)).body, (await get(tenant.t, tenant.cred)).body, (await get(`${tenant.t}/events`, tenant.cred)).body, (await get("/v1/tenants", OPERATOR)).body]);
    for (const hidden of [tenant.secret, rotated.body.secret, new URL(tenant.url).pathname]) expect(seen).not.toContain(hidden);
  });

  it("refuse an internal or plain http address and keep the one that was set", async () => {
    const tenant = await hooked();
    for (const url of ["http://hooks.example.com/x", "https://127.0.0.1/x", "https://192.168.1.1/x", "https://metadata.google.internal/x", undefined]) {
      expect(await post(`${tenant.t}/webhook`, tenant.cred, { url })).toMatchObject({ status: 400, body: { error: "invalid_input", field: "url" } });
    }
    expect((await get(`${tenant.t}/webhook`, tenant.cred)).body.webhook.host).toBe(new URL(tenant.url).host);
  });

  it("tell the old address when the webhook moves or goes", async () => {
    const tenant = await hooked("before.example.com");
    got = [];
    await post(`${tenant.t}/webhook`, tenant.cred, { url: "https://after.example.com/x" });
    for (const host of ["before.example.com", "after.example.com"]) expect(await verified(await arrival(tenant.id, "webhook_set", host), tenant.secret)).toBe(true);
    expect((await post(`${tenant.t}/webhook/remove`, tenant.cred)).body).toEqual({ removed: true });
    expect(await verified(await arrival(tenant.id, "webhook_removed", "after.example.com"), tenant.secret)).toBe(true);
    expect((await get(`${tenant.t}/webhook`, tenant.cred)).body).toEqual({ webhook: null });
    expect((await post(`${tenant.t}/webhook/secret`, tenant.cred)).status).toBe(404);
  });

  it("do not exist for the default tenant, whose workspaces have only the operator", async () => {
    expect((await get("/v1/tenants/default/webhook", OPERATOR)).status).toBe(403);
    expect((await post("/v1/tenants/default/webhook", "almt_made_up", { url: "https://x.example.com" })).status).toBe(401);
  });
});
