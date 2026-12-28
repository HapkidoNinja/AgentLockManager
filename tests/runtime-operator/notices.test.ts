import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, inject, it, vi } from "vitest";
import { WAIT_LIMITS } from "../../src/core/waiting";
import worker from "../../src/index";
import { signWebhookBody } from "../../src/github/signature";
import { FakeGitHub } from "../github-fake";
import { eventOf, fixture, HEAD_SHA, REPO } from "../github-fixtures";
import { captured } from "../log-guard";
import type { SlackRequest } from "../slack-fake";

// Messages about waiting agents (docs/issues/144) with real credentials: who may set the address, a suspended tenant, a
// deleted workspace, and a merge check that is due while Slack hangs. The rest is tests/runtime/notices.test.ts.

const OPERATOR = env.API_TOKEN as string;
const SLACK = inject("slackOrigin");
let counter = 0;

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function call(method: string, path: string, token?: string, body?: unknown) {
  const res = await worker.fetch(
    new Request(`https://example.test${path}`, { method, headers: token ? { authorization: `Bearer ${token}` } : {}, body: body === undefined ? undefined : JSON.stringify(body) }),
    env,
  );
  return { status: res.status, body: (await res.json().catch(() => null)) as any };
}

function slack(answers: string) {
  const channel = `s3cr3t-operator-${++counter}`;
  const real = globalThis.fetch;
  const seen = async () => (await (await real(`${SLACK}/seen/${channel}`)).json()) as SlackRequest[];
  return {
    channel, seen,
    url: `${SLACK}/services/${channel}/${answers}`,
    letGo: () => real(`${SLACK}/release/${channel}`, { method: "POST" }),
    arrived: (n: number) => vi.waitFor(async () => expect(await seen()).toHaveLength(n), { timeout: 4_000, interval: 20 }),
  };
}

/** Lets the workspace send to loopback, and gives it a clock that only the test moves. */
async function clocked(stub: DurableObjectStub, ahead = 0) {
  const clock = { now: Date.now() + ahead };
  await runInDurableObject(stub, (instance) => {
    const o = instance as any;
    o.env = { ...env, ALLOW_LOCAL_PROBES: "true" };
    o.open();
    o.engine.now = () => clock.now;
    o.github.now = () => clock.now;
  });
  return clock;
}
const idle = (stub: DurableObjectStub) => vi.waitFor(() => runInDurableObject(stub, (i) => expect((i as any).noticeRun).toBeUndefined()), { timeout: 8_000, interval: 20 });

/** A tenant's workspace where `waiter` has waited for what `holder` has for as long as it takes. */
async function scene(answers: string) {
  const s = slack(answers);
  const tenant = `note${counter}x${Math.random().toString(36).slice(2, 6)}`;
  const { code } = (await call("POST", "/v1/tenants", OPERATOR, { id: tenant, reason: "test" })).body.enrollment;
  const cred = (await call("POST", `/v1/tenants/${tenant}/enroll`, undefined, { code })).body.credential as string;
  return { ...s, tenant, cred, ...(await fill(s.url, tenant, cred)) };
}

/** Creates the workspace "main" of a tenant, up to the moment when its first message is due. */
async function fill(url: string, tenant: string, cred: string) {
  expect((await call("POST", `/v1/tenants/${tenant}/workspaces`, cred, { name: "main" })).status).toBeLessThan(300);
  const base = `/v1/tenants/${tenant}/workspaces/main`;
  const post = (path: string, token: string, body: unknown = {}) => call("POST", `${base}/${path}`, token, body);
  const stub = env.COORDINATOR.get(env.COORDINATOR.idFromName(`${tenant}:main`));
  const clock = await clocked(stub);
  const admin = (await post("tokens", cred, { role: "admin" })).body.token as string;
  await post("resources", admin, { key: "res:a", rank: 10 });
  const [holder, waiter] = await Promise.all(["holder", "waiter"].map(async (name) => (await post("agents", admin, { name })).body as { id: string; token: string }));
  expect((await post("notice-address", admin, { kind: "slack", url })).status).toBe(200);
  await post("claim", holder.token, { key: "res:a", nonce: "h" });
  const ask = async () => (await post("claim", waiter.token, { key: "res:a", nonce: crypto.randomUUID(), wait: { pingAfterMs: 30_000 } })).body.wait;
  clock.now = (await ask()).pingAt;
  const ledger = async (...names: string[]) => ((await call("GET", `${base}/ledger?since=0`, admin)).body as any[]).filter((e) => names.includes(e.event));
  return { base, admin, holder, waiter, post, stub, clock, ask, ledger, alarm: () => runDurableObjectAlarm(stub), idle: () => idle(stub) };
}

const noSecretInLogs = (channel: string) => expect(captured().some((line) => line.includes(channel))).toBe(false);

describe("the address routes", () => {
  it("are for an admin, the tenant's administrator and nobody else, and the ledger says who", async () => {
    const s = await scene("200");
    for (const token of [s.holder.token, s.waiter.token]) {
      expect((await call("GET", `${s.base}/notice-address`, token)).status).toBe(403);
      expect((await s.post("notice-address", token, { kind: "slack", url: s.url })).status).toBe(403);
      expect((await s.post("notice-address/remove", token)).status).toBe(403);
    }
    expect((await call("GET", `${s.base}/notice-address`, OPERATOR)).status).toBe(403);
    expect((await call("GET", `${s.base}/notice-address`, s.cred)).body.address).toMatchObject({ kind: "slack", undelivered: 0 });
    expect((await s.post("notice-address/remove", s.cred)).body).toEqual({ removed: true });
    const rows = await s.ledger("notice_address_set", "notice_address_removed");
    expect(rows.map((e) => e.actor.role)).toEqual(["admin", "tenant_admin"]);
    expect(JSON.stringify(rows)).not.toContain(s.channel);
  });

  it("the message names the workspace, not the tenant", async () => {
    const s = await scene("200");
    await s.alarm();
    await s.arrived(1);
    await s.idle();
    const text = JSON.stringify((await s.seen())[0].body);
    expect(text).toContain('"Workspace main"');
    expect(text).not.toContain(s.tenant);
  });
});

describe("a suspended tenant", () => {
  it("is sent nothing, and hears of what is still true once it is resumed", async () => {
    const s = await scene("200");
    expect((await call("POST", `/v1/tenants/${s.tenant}/suspend`, OPERATOR, { reason: "test" })).status).toBe(200);
    await s.alarm();
    await s.idle();
    expect(await s.seen()).toEqual([]);
    expect((await call("POST", `/v1/tenants/${s.tenant}/resume`, OPERATOR, { reason: "test" })).status).toBe(200);
    expect((await call("GET", `${s.base}/notice-address`, s.admin)).body.address).toMatchObject({ lastFailure: { error: "suspended" } });
    s.clock.now += WAIT_LIMITS.retryDelaysMs[0];
    await s.alarm();
    await s.arrived(1);
    await s.idle();
    expect((await s.ledger("notice_delivered")).map((e) => e.detail)).toEqual(["ping: attempt 2"]);
  });
});

describe("a deleted workspace", () => {
  it("sends nothing more, and a message that was on its way leaves nothing behind", async () => {
    const s = await scene("hang,200");
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    await s.alarm();
    await s.arrived(1);
    expect((await call("DELETE", s.base, s.cred)).status).toBe(200);
    const left = () => runInDurableObject(s.stub, async (i, state) => ({ rows: (i as unknown as { storedRows(): number }).storedRows(), alarm: await state.storage.getAlarm() }));
    expect(await left()).toEqual({ rows: 0, alarm: null });
    await s.letGo();
    await new Promise((r) => setTimeout(r, 200)); // the answer arrives, for nobody
    expect(await left()).toEqual({ rows: 0, alarm: null });
    await s.alarm();
    await s.idle();
    expect(await s.seen()).toHaveLength(1);
    expect(errors.mock.calls).toEqual([]);
    noSecretInLogs(s.channel);
  });

  it("whose name is used again does not get its messages from the old run", async () => {
    const s = await scene("hang,200");
    await s.alarm();
    await s.arrived(1);
    expect((await call("DELETE", s.base, s.cred)).status).toBe(200);
    const again = await fill(s.url, s.tenant, s.cred);
    s.clock.now = again.clock.now; // due by the old run's clock too
    await s.letGo();
    await new Promise((r) => setTimeout(r, 200));
    expect(await s.seen()).toHaveLength(1);
    await again.alarm(); // the new workspace's own run
    await s.arrived(2);
    await again.idle();
    expect((await again.ledger("notice_delivered")).map((e) => e.detail)).toEqual(["ping: attempt 1"]);
  });
});

describe("a workspace that is stopped for a restore", () => {
  it("records nothing about a message that was on its way, and sends it again if the restore is called off", async () => {
    const s = await scene("hang,200");
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const freeze = (frozen: boolean) => runInDurableObject(s.stub, (i) => void ((i as any).store.frozen = frozen));
    await s.alarm();
    await s.arrived(1);
    await freeze(true);
    await s.letGo();
    await s.idle();
    expect(errors.mock.calls).toEqual([]);
    await freeze(false);
    expect(await s.ledger("notice_delivered")).toEqual([]);
    s.clock.now += WAIT_LIMITS.retryDelaysMs[0];
    await s.alarm();
    await s.arrived(2);
    await s.idle();
    expect((await s.ledger("notice_delivered")).map((e) => e.detail)).toEqual(["ping: attempt 2"]);
  });
});

describe("a merge check that is due in the same alarm", () => {
  it("is posted while Slack hangs", async () => {
    const s = slack("hang");
    const github = new FakeGitHub({ appId: env.GITHUB_APP_ID!, publicKeyPem: env.TEST_GITHUB_APP_PUBLIC_KEY!, apiUrl: env.GITHUB_API_URL });
    const real = globalThis.fetch;
    vi.stubGlobal("fetch", (input: any, init?: RequestInit) => (String(input?.url ?? input).startsWith(SLACK) ? real(input, init) : github.fetch(input, init)));
    const base = "/v1/workspaces/example-org.example-repo"; // the default mapping for the fixtures' repository
    const stub = env.COORDINATOR.get(env.COORDINATOR.idFromName("example-org.example-repo"));
    const clock = await clocked(stub, 30_000);
    const post = async (path: string, token: string, body: unknown) => (await call("POST", `${base}/${path}`, token, body)).body;
    const [a, b] = [await post("agents", OPERATOR, { name: "agent-a", meta: { github: "agent-a-bot[bot]" } }), await post("agents", OPERATOR, { name: "agent-b" })];
    github.setPull(REPO.fullName, 7, fixture("pulls.get", a.id), fixture("pulls.files"));
    await post("notice-address", OPERATOR, { kind: "slack", url: s.url });
    await post("claim", b.token, { key: "path:src/api/", nonce: "b1" });
    const { wait } = await post("claim", a.token, { key: "path:src/api/", nonce: "a1", wait: { pingAfterMs: 30_000 } });
    const body = JSON.stringify(fixture("pull_request.opened", a.id));
    const delivered = await worker.fetch(new Request("https://example.test/github/webhook", {
      method: "POST", body,
      headers: { "content-type": "application/json", "x-github-event": eventOf("pull_request.opened"), "x-github-delivery": crypto.randomUUID(), "x-hub-signature-256": await signWebhookBody(env.GITHUB_WEBHOOK_SECRET!, body) },
    }), env);
    expect(delivered.status).toBe(202);
    expect(github.checkRuns).toEqual([]);

    clock.now = wait.pingAt;
    const began = Date.now();
    await runDurableObjectAlarm(stub);
    expect(Date.now() - began).toBeLessThan(4_000); // an attempt has 5 s
    expect(github.checkRuns.length).toBeGreaterThan(0);
    expect(github.checkRuns[0]).toMatchObject({ body: { head_sha: HEAD_SHA } });
    await s.arrived(1);
    expect(await runInDurableObject(stub, (i) => (i as any).noticeRun)).toBeDefined(); // still out
    await s.letGo();
    await idle(stub);
    noSecretInLogs(s.channel);
  });
});
