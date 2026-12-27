import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { CoordinationEngine } from "../../src/core/engine";
import worker from "../../src/index";

// Waiting agents (docs/issues/143) with real credentials: whose wait it is, and what is left after deletion. The new
// route's place in the credential matrices is in tests/redteam/surface.ts and tenancy.test.ts.

const OPERATOR = env.API_TOKEN as string;
const URL_SECRET = "https://hooks.example.com/services/T0/B0/not-a-real-one";
let counter = 0;

async function call(method: string, path: string, token?: string, body?: unknown) {
  const res = await worker.fetch(
    new Request(`https://example.test${path}`, { method, headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) }),
    env,
  );
  return { status: res.status, body: (await res.json().catch(() => null)) as any };
}

/** A tenant's workspace where `holder` has the resource and `waiter` waits for it. */
async function scene() {
  const tenant = `wait${++counter}x${Math.random().toString(36).slice(2, 6)}`;
  const { code } = (await call("POST", "/v1/tenants", OPERATOR, { id: tenant, reason: "test" })).body.enrollment;
  const cred = (await call("POST", `/v1/tenants/${tenant}/enroll`, undefined, { code })).body.credential as string;
  await call("POST", `/v1/tenants/${tenant}/workspaces`, cred, { name: "main" });
  const base = `/v1/tenants/${tenant}/workspaces/main`;
  const post = (path: string, token: string, body: unknown) => call("POST", `${base}/${path}`, token, body);
  const admin = (await post("tokens", cred, { role: "admin" })).body.token as string;
  await post("resources", admin, { key: "res:a", rank: 10 });
  const [holder, waiter, other] = await Promise.all(["holder", "waiter", "other"].map(async (name) => (await post("agents", admin, { name })).body as { id: string; token: string }));
  await post("claim", holder.token, { key: "res:a", nonce: "h" });
  const { wait } = (await post("claim", waiter.token, { key: "res:a", nonce: "w", wait: {} })).body;
  const stub = env.COORDINATOR.get(env.COORDINATOR.idFromName(`${tenant}:main`));
  const engine = <T>(fn: (e: CoordinationEngine) => T) => runInDurableObject(stub, (i) => fn((i as any).engine));
  const waits = async () => (await call("GET", `${base}/state`, admin)).body.waits as { id: string }[];
  return { base, cred, admin, holder, waiter, other, wait, post, stub, engine, waits };
}

describe("a wait belongs to the agent of the token", () => {
  it("nobody else can withdraw it, and learns nothing about it by trying", async () => {
    const s = await scene();
    const unknown = await s.post("wait/withdraw", s.other.token, { waitId: "no-such-wait" });
    for (const token of [s.other.token, s.holder.token]) {
      expect(await s.post("wait/withdraw", token, { waitId: s.wait.id })).toEqual(unknown);
      expect((await s.post("wait/withdraw", token, { waitId: s.wait.id, agentId: s.waiter.id })).status).toBe(403);
    }
    for (const token of [s.admin, s.cred]) expect((await s.post("wait/withdraw", token, { waitId: s.wait.id })).status).toBe(403);
    expect(await s.waits()).toEqual([expect.objectContaining({ id: s.wait.id, agentId: s.waiter.id })]);
    expect(await s.post("wait/withdraw", s.waiter.token, { waitId: s.wait.id })).toEqual({ status: 200, body: { withdrawn: true } });
    expect(await s.waits()).toEqual([]);
  });

  it("ends when its agent is revoked, and only an admin sets the limit", async () => {
    const s = await scene();
    expect((await s.post("settings", s.waiter.token, { waiting: { pingAfterMs: 60_000 } })).status).toBe(403);
    expect((await s.post("settings", s.admin, { waiting: { pingAfterMs: 60_000 } })).body.status).toBe("updated");
    expect((await s.post("revoke", s.admin, { agentId: s.waiter.id })).status).toBe(200);
    expect(await s.waits()).toEqual([]);
  });
});

describe("deleting the workspace", () => {
  it("leaves no wait, notice or address behind, and no alarm for them", async () => {
    const s = await scene();
    await s.engine((e) => void e.setNoticeAddress({ kind: "slack", url: URL_SECRET }));
    await runInDurableObject(s.stub, (_i, state) => {
      state.storage.sql.exec("UPDATE waits SET wait = json_set(wait, '$.since', ?)", Date.now() - 10 * 60_000);
    });
    expect(await s.engine((e) => e.takeNotice()?.attempt)).toBe(1);
    const count = () =>
      runInDurableObject(s.stub, async (i, state) => ({
        waiting: Number(state.storage.sql.exec("SELECT (SELECT COUNT(*) FROM waits) + (SELECT COUNT(*) FROM wait_notices) + (SELECT COUNT(*) FROM secrets) AS n").one().n),
        all: (i as unknown as { storedRows(): number }).storedRows(),
        alarm: await state.storage.getAlarm(),
      }));
    expect((await count()).waiting).toBe(3);
    expect((await call("DELETE", s.base, s.cred)).status).toBe(200);
    expect(await count()).toEqual({ waiting: 0, all: 0, alarm: null });
  });
});
