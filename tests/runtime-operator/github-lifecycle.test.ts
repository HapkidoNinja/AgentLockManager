import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../../src/index";
import { RESYNC_CRON } from "../../src/github/resync";
import { signWebhookBody } from "../../src/github/signature";
import { MAX_FAILURES } from "../../src/github/watcher";
import { FakeGitHub } from "../github-fake";
import { eventOf, fixture, HEAD_SHA, REPO, type FixtureName } from "../github-fixtures";

// The GitHub installation lifecycle, resync and merge-check alerts (docs/issues/076) end to end: signed
// deliveries and admin requests through the real Worker, tenant registry and Coordinators, with a fake GitHub.

const OPERATOR = env.API_TOKEN as string;
const ORIGIN = "https://alm.example.test";
const WS = "example-org.example-repo";
const ALERT_URL = "https://hooks.example.test/alert";
const NEW_SHA = "2222222222222222222222222222222222222222";
const REINSTALLED = 4343; // the installation id in installation.created.json
const REPO_DATA = { id: REPO.id, full_name: REPO.fullName };

let fake: FakeGitHub;
let alerts: string[];
let alertStatus: number;
let clocks: DurableObjectStub[] = [];
let counter = 0;

beforeEach(async () => {
  fake = new FakeGitHub({ appId: env.GITHUB_APP_ID!, publicKeyPem: env.TEST_GITHUB_APP_PUBLIC_KEY!, apiUrl: env.GITHUB_API_URL });
  alerts = [];
  alertStatus = 200;
  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    if (request.url !== ALERT_URL) return fake.fetch(request);
    alerts.push(((await request.json()) as { text: string }).text);
    return new Response("ok", { status: alertStatus });
  });
  // Installation ids are unique in the registry, so an earlier test's tenant must let go of the fixtures' ids.
  for (const t of (await api("GET", "/v1/tenants", OPERATOR)).body as { id: string; installations: number[], reason: "test" }[]) {
    for (const installationId of t.installations) await api("POST", `/v1/tenants/${t.id}/installations/remove`, OPERATOR, { installationId, reason: "test" });
  }
});

afterEach(async () => {
  vi.unstubAllGlobals();
  for (const stub of clocks) {
    await runInDurableObject(stub, (instance) => {
      const o = instance as any;
      o.engine.now = Date.now;
      o.github.now = Date.now;
    });
  }
  clocks = [];
});

async function api(method: string, path: string, token?: string, body?: unknown, over: Record<string, unknown> = {}): Promise<{ status: number; body: any }> {
  const res = await worker.fetch(
    new Request(`${ORIGIN}${path}`, {
      method,
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body === undefined ? {} : { "content-type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    { ...env, ...over } as typeof env,
  );
  return { status: res.status, body: await res.json() };
}

async function deliver(event: string, payload: unknown, over: Record<string, unknown> = {}, secret = env.GITHUB_WEBHOOK_SECRET!): Promise<{ status: number; body: any }> {
  const body = JSON.stringify(payload);
  const res = await worker.fetch(
    new Request(`${ORIGIN}/github/webhook`, {
      method: "POST",
      headers: { "x-github-event": event, "x-github-delivery": crypto.randomUUID(), "x-hub-signature-256": await signWebhookBody(secret, body) },
      body,
    }),
    { ...env, ...over } as typeof env,
  );
  return { status: res.status, body: await res.json() };
}

const send = (name: FixtureName, agentId = "agent-a", edit: (p: any) => void = () => {}, over: Record<string, unknown> = {}) => {
  const payload = fixture(name, agentId);
  edit(payload);
  return deliver(eventOf(name), payload, over);
};

const coordinator = (tenantId: string, workspace: string) => env.COORDINATOR.get(env.COORDINATOR.idFromName(tenantId === "default" ? workspace : `${tenantId}:${workspace}`));

/** A tenant that owns the fixtures' installation and workspace, with one agent, on a clock 30 s ahead (see github.test.ts, issue 48). */
async function tenant(opts: { bind?: boolean; workspaces?: string[] } = {}) {
  const id = `gh${++counter}x${Math.random().toString(36).slice(2, 6)}`;
  const created = await api("POST", "/v1/tenants", OPERATOR, { id, reason: "test" });
  const cred = (await api("POST", `/v1/tenants/${id}/enroll`, undefined, { code: created.body.enrollment.code })).body.credential as string;
  for (const name of opts.workspaces ?? [WS]) expect((await api("POST", `/v1/tenants/${id}/workspaces`, cred, { name })).status).toBe(201);
  if (opts.bind !== false) await bind(id, REPO.installationId);
  const base = `/v1/tenants/${id}/workspaces/${WS}`;
  const agent = (await api("POST", `${base}/agents`, cred, { name: "agent-a", meta: { github: "agent-a-bot[bot]" } })).body as { id: string; token: string };
  const other = (await api("POST", `${base}/agents`, cred, { name: "agent-b" })).body as { id: string; token: string };
  const stub = coordinator(id, WS);
  const clock = await futureClock(stub);
  fake.setPull(REPO.fullName, 7, fixture("pulls.get", agent.id), fixture("pulls.files"));
  return { id, cred, base, agent, other, stub, clock };
}

async function bind(id: string, installationId: number) {
  expect((await api("POST", `/v1/tenants/${id}/installations`, OPERATOR, { installationId, reason: "test" })).status).toBe(200);
}

/** Freezes the Coordinator's clock ahead of real time, so the runtime never fires a due alarm by itself during the test. */
async function futureClock(stub: DurableObjectStub): Promise<{ now: number }> {
  const clock = { now: Date.now() + 30_000 };
  await runInDurableObject(stub, (instance) => {
    const o = instance as any;
    o.engine.now = () => clock.now;
    o.github.now = () => clock.now;
  });
  clocks.push(stub);
  return clock;
}

async function settle(stub: DurableObjectStub) {
  for (let i = 0; i < 3; i++) await runDurableObjectAlarm(stub);
}

/** The pull requests a Coordinator watches, by number. */
function watched(stub: DurableObjectStub): Promise<{ number: number; watch: any }[]> {
  return runInDurableObject(stub, (_i, state) =>
    (state.storage.sql.exec("SELECT number, watch FROM github_pulls ORDER BY number").toArray() as { number: number; watch: string }[]).map((r) => ({ number: r.number, watch: JSON.parse(r.watch) })),
  );
}
const numbers = async (stub: DurableObjectStub) => (await watched(stub)).map((w) => w.number);

function setAlertUrl(stub: DurableObjectStub, url: string | undefined): Promise<void> {
  return runInDurableObject(stub, (instance) => {
    const w = (instance as any).github;
    w.env = { ...w.env, ALERT_WEBHOOK_URL: url };
  });
}

function runCron(cron: string, over: Record<string, unknown> = {}) {
  const waits: Promise<unknown>[] = [];
  const ctx = { waitUntil: (p: Promise<unknown>) => void waits.push(p), passThroughOnException() {} } as unknown as ExecutionContext;
  return worker.scheduled({ cron } as ScheduledController, { ...env, ...over } as any, ctx).then(() => Promise.all(waits));
}

describe("installation lifecycle (recorded payloads)", () => {
  it("uninstall: unbinds the installation, records the event and forgets its watches in every workspace of the tenant", async () => {
    const t = await tenant({ workspaces: [WS, "other"] });
    // A repository that was renamed: watched in a workspace its present name does not map to.
    const old = coordinator(t.id, "other");
    await futureClock(old);
    await old.githubTrack({ ref: { workspace: "other", repoId: 77, repo: "example-org/other", number: 3, installationId: REPO.installationId } }, t.id);
    await send("pull_request.opened", t.agent.id);
    expect(await numbers(t.stub)).toEqual([7]);

    expect(await send("installation.deleted")).toMatchObject({ status: 202, body: { forgotten: 2 } });

    expect(await numbers(t.stub)).toEqual([]);
    expect(await numbers(old)).toEqual([]);
    const files = await runInDurableObject(t.stub, (_i, s) => s.storage.sql.exec("SELECT COUNT(*) AS n FROM github_pull_files").one().n);
    expect(files).toBe(0);
    expect((await api("GET", `/v1/tenants/${t.id}`, OPERATOR)).body.installations).toEqual([]);
    const events = (await api("GET", `/v1/tenants/${t.id}/events`, t.cred)).body;
    expect(events.at(-1)).toMatchObject({ event: "installation_deleted", installationId: REPO.installationId, actor: { role: "github" } });
  });

  it("uninstall: is repeatable, and leaves another installation's watches alone", async () => {
    const t = await tenant();
    await send("pull_request.opened", t.agent.id);
    await t.stub.githubTrack({ ref: { workspace: WS, repoId: 88, repo: "elsewhere/repo", number: 9, installationId: 999 } }, t.id);
    await send("installation.deleted");
    expect((await send("installation.deleted")).status).toBe(202);
    expect(await numbers(t.stub)).toEqual([9]);
  });

  it("uninstall: a workspace that cannot be told leaves the installation bound, so a redelivery finishes it", async () => {
    const t = await tenant();
    await send("pull_request.opened", t.agent.id);
    const broken = { idFromName: (n: string) => env.COORDINATOR.idFromName(n), get: () => ({ githubForgetInstallation: async () => Promise.reject(new Error("injected")) }) };
    expect((await send("installation.deleted", "agent-a", () => {}, { COORDINATOR: broken })).status).toBe(500);
    expect((await api("GET", `/v1/tenants/${t.id}`, OPERATOR)).body.installations).toEqual([REPO.installationId]);
    expect((await send("installation.deleted")).body.forgotten).toBe(1);
    expect((await api("GET", `/v1/tenants/${t.id}`, OPERATOR)).body.installations).toEqual([]);
  });

  it("uninstall: a suspended tenant's watches are forgotten too", async () => {
    const t = await tenant();
    await send("pull_request.opened", t.agent.id);
    await api("POST", `/v1/tenants/${t.id}/suspend`, OPERATOR, { reason: "test" });
    expect((await send("installation.deleted")).body.forgotten).toBe(1);
    expect(await numbers(t.stub)).toEqual([]);
  });

  it("uninstall: an installation of the default tenant forgets the watches of the repositories it lists", async () => {
    const stub = coordinator("default", WS);
    await futureClock(stub);
    await send("pull_request.opened");
    expect(await numbers(stub)).toEqual([7]);
    expect((await send("installation.deleted")).body.forgotten).toBe(1);
    expect(await numbers(stub)).toEqual([]);
  });

  it("reinstall: is pending for the operator, even where a tenant is required, and is never bound by the delivery", async () => {
    const t = await tenant();
    await send("installation.deleted");
    expect(await send("installation.created", "agent-a", () => {}, { GITHUB_REQUIRE_TENANT: "true" })).toMatchObject({ status: 202, body: { installation: "pending" } });

    const pending = await api("GET", "/v1/github/installations/pending", OPERATOR);
    expect(pending.status).toBe(200);
    expect(pending.body).toContainEqual(expect.objectContaining({ installationId: REINSTALLED, account: "example-org" }));
    expect((await api("GET", `/v1/tenants/${t.id}`, OPERATOR)).body.installations).toEqual([]);

    // Not the operator: refused, whoever they are.
    expect((await api("GET", "/v1/github/installations/pending")).status).toBe(401);
    expect((await api("GET", "/v1/github/installations/pending", t.cred)).status).toBe(401);

    await bind(t.id, REINSTALLED);
    const after = (await api("GET", "/v1/github/installations/pending", OPERATOR)).body as { installationId: number }[];
    expect(after.map((p) => p.installationId)).not.toContain(REINSTALLED);
  });

  it("reinstall: once bound, a resync watches the open pull requests again and re-posts over the old result", async () => {
    const t = await tenant();
    await send("pull_request.opened", t.agent.id);
    await settle(t.stub);
    expect(fake.checkRuns.map((r) => r.body.conclusion)).toEqual(["success"]);
    await send("installation.deleted");
    // While the App was away another agent took the files, so the old pass on GitHub is no longer true.
    expect((await api("POST", `${t.base}/claim`, t.other.token, { key: "path:src/api/", nonce: "b-1" })).body.status).toBe("granted");

    await send("installation.created");
    await bind(t.id, REINSTALLED);
    fake.setInstallation(REINSTALLED, [REPO_DATA]);
    expect(await api("POST", `/v1/tenants/${t.id}/github/resync`, t.cred)).toMatchObject({ status: 200, body: { ok: true, tracked: 1 } });
    await settle(t.stub);
    expect(fake.checkRuns.map((r) => r.body.conclusion)).toEqual(["success", "failure"]);
  });

  it("repository removal: forgets that repository's pull requests only, and keeps the installation bound", async () => {
    const t = await tenant();
    await send("pull_request.opened", t.agent.id);
    await t.stub.githubTrack({ ref: { workspace: WS, repoId: 2002, repo: "example-org/kept", number: 5, installationId: REPO.installationId } }, t.id);
    expect(await send("installation_repositories.removed")).toMatchObject({ status: 202, body: { forgotten: 1 } });
    expect(await numbers(t.stub)).toEqual([5]);
    expect((await api("GET", `/v1/tenants/${t.id}`, OPERATOR)).body.installations).toEqual([REPO.installationId]);
  });

  it("refuses an unsigned uninstall and changes nothing", async () => {
    const t = await tenant();
    await send("pull_request.opened", t.agent.id);
    expect((await deliver("installation", fixture("installation.deleted"), {}, "wrong")).status).toBe(401);
    expect(await numbers(t.stub)).toEqual([7]);
    expect((await api("GET", `/v1/tenants/${t.id}`, OPERATOR)).body.installations).toEqual([REPO.installationId]);
  });
});

describe("resync", () => {
  const resync = (t: { id: string; cred: string }) => api("POST", `/v1/tenants/${t.id}/github/resync`, t.cred);

  it("recovers a dropped 'opened' delivery: the open pull request is watched and its check is posted", async () => {
    const t = await tenant();
    fake.setInstallation(REPO.installationId, [REPO_DATA]);
    expect(await numbers(t.stub)).toEqual([]); // the delivery never came
    expect(await resync(t)).toMatchObject({ status: 200, body: { ok: true, installations: 1, repositories: 1, openPulls: 1, tracked: 1, refreshed: 0, failures: 0 } });
    await settle(t.stub);
    expect(fake.runsFor(HEAD_SHA)).toHaveLength(1);
    expect(fake.latest()!.body).toMatchObject({ conclusion: "success", details_url: `${ORIGIN}/dashboard/${t.id}/${WS}` });
    // The token that lists repositories is read-only.
    expect(fake.tokenRequests[0].body).toEqual({ permissions: { pull_requests: "read" } });
  });

  it("the hourly cron recovers a dropped delivery without anyone asking", async () => {
    const t = await tenant();
    fake.setInstallation(REPO.installationId, [REPO_DATA]);
    await runCron(RESYNC_CRON, { GITHUB_REQUIRE_TENANT: "true" });
    await settle(t.stub);
    expect(fake.runsFor(HEAD_SHA)).toHaveLength(1);
  });

  it("recovers a dropped 'synchronize' and a dropped 'closed', and leaves a current watch alone", async () => {
    const t = await tenant();
    fake.setInstallation(REPO.installationId, [REPO_DATA]);
    await send("pull_request.opened", t.agent.id);
    await settle(t.stub);
    expect((await resync(t)).body).toMatchObject({ tracked: 0, refreshed: 0 });
    await settle(t.stub);
    expect(fake.checkRuns).toHaveLength(1);

    const pushed = fixture("pulls.get", t.agent.id);
    pushed.head.sha = NEW_SHA;
    fake.setPull(REPO.fullName, 7, pushed, fixture("pulls.files"));
    await runInDurableObject(env.TENANTS.get(env.TENANTS.idFromName("registry")), (i) => (i as any).lastResync.clear());
    expect((await resync(t)).body).toMatchObject({ refreshed: 1 });
    await settle(t.stub);
    expect(fake.runsFor(NEW_SHA)).toHaveLength(1);

    fake.setPull(REPO.fullName, 7, { ...pushed, state: "closed" }, fixture("pulls.files"));
    await runInDurableObject(env.TENANTS.get(env.TENANTS.idFromName("registry")), (i) => (i as any).lastResync.clear());
    expect((await resync(t)).body).toMatchObject({ openPulls: 0, refreshed: 1 });
    await settle(t.stub);
    expect(await numbers(t.stub)).toEqual([]);
  });

  it("never fails open (057): a failed or partial listing forgets nothing, posts nothing and answers 502", async () => {
    const t = await tenant();
    fake.setInstallation(REPO.installationId, [REPO_DATA]);
    await api("POST", `${t.base}/claim`, t.other.token, { key: "path:src/api/", nonce: "b-1" });
    await send("pull_request.opened", t.agent.id);
    await settle(t.stub);
    expect(fake.latest()!.body.conclusion).toBe("failure");
    fake.failNext("GET", /\/pulls$/, 500);
    expect(await resync(t)).toMatchObject({ status: 502, body: { ok: false, failures: 1 } });
    await settle(t.stub);
    expect(await numbers(t.stub)).toEqual([7]);
    expect(fake.checkRuns).toHaveLength(1);
  });

  it("keeps a failing watch's failure count, so a resync cannot postpone the failing run of issue 057", async () => {
    const t = await tenant();
    fake.setInstallation(REPO.installationId, [REPO_DATA]);
    await send("pull_request.opened", t.agent.id);
    fake.failNext("GET", /\/files$/, 500, 3);
    for (let i = 0; i < 3; i++) {
      await runDurableObjectAlarm(t.stub);
      t.clock.now += 16 * 60_000;
    }
    t.clock.now = Date.now() + 30_000;
    const pushed = fixture("pulls.get", t.agent.id);
    pushed.head.sha = NEW_SHA;
    fake.setPull(REPO.fullName, 7, pushed, fixture("pulls.files"));
    expect((await resync(t)).body.refreshed).toBe(1);
    expect((await watched(t.stub))[0].watch.failures).toBe(3);
  });

  it("is the tenant administrator's: refuses anyone else, a suspended tenant, and a repeat within a minute", async () => {
    const t = await tenant();
    const stranger = await tenant({ bind: false });
    fake.setInstallation(REPO.installationId, [REPO_DATA]);
    const path = `/v1/tenants/${t.id}/github/resync`;
    expect((await api("POST", path)).status).toBe(401);
    expect((await api("POST", path, stranger.cred)).status).toBe(401);
    expect((await api("POST", path, t.agent.token)).status).toBe(401);
    expect((await api("POST", path, OPERATOR)).status).toBe(403);
    expect((await api("GET", path, t.cred)).status).toBe(405);
    expect(fake.calls).toEqual([]);
    expect((await api("POST", path, t.cred)).status).toBe(200);
    expect((await api("POST", path, t.cred)).status).toBe(429);
    await api("POST", `/v1/tenants/${stranger.id}/suspend`, OPERATOR, { reason: "test" });
    expect((await api("POST", `/v1/tenants/${stranger.id}/github/resync`, stranger.cred)).status).toBe(403);
  });

  it("reaches only the tenant's own workspaces, and ignores repositories it has none for", async () => {
    const t = await tenant();
    fake.setInstallation(REPO.installationId, [REPO_DATA, { id: 5005, full_name: "example-org/unmapped" }]);
    fake.setPull("example-org/unmapped", 1, { ...fixture("pulls.get"), number: 1 }, []);
    expect((await resync(t)).body).toMatchObject({ repositories: 1, openPulls: 1, tracked: 1 });
    expect(await numbers(t.stub)).toEqual([7]);
  });

  it("stops at the tenant's watch limit (072), on request and from the cron, exactly where a webhook does", async () => {
    const t = await tenant();
    expect((await api("POST", `/v1/tenants/${t.id}/limits`, OPERATOR, { watchesPerWorkspace: 2, reason: "test" })).status).toBe(200);
    fake.setInstallation(REPO.installationId, [REPO_DATA]);
    for (const n of [8, 9]) fake.setPull(REPO.fullName, n, { ...fixture("pulls.get", t.agent.id), number: n }, fixture("pulls.files"));
    const open = (n: number) => send("pull_request.opened", t.agent.id, (p) => void (p.pull_request.number = p.number = n));

    // Three are open and two fit. The third is reported, not failed, and pushes nobody out.
    expect(await resync(t)).toMatchObject({ status: 200, body: { ok: true, openPulls: 3, tracked: 2, skipped: 1, failures: 0 } });
    const kept = await numbers(t.stub);
    expect(kept).toHaveLength(2);
    const left = [7, 8, 9].find((n) => !kept.includes(n))!;
    expect(await open(left)).toMatchObject({ status: 429, body: { error: "tenant_limit", limit: "watchesPerWorkspace" } });
    await runCron(RESYNC_CRON, { GITHUB_REQUIRE_TENANT: "true" });
    expect(await numbers(t.stub)).toEqual(kept);

    // Room again: the next hourly run takes it on.
    await t.stub.githubForget(REPO.id, kept[0], t.id);
    fake.setPull(REPO.fullName, kept[0], { ...fixture("pulls.get", t.agent.id), number: kept[0], state: "closed" }, fixture("pulls.files"));
    await runCron(RESYNC_CRON, { GITHUB_REQUIRE_TENANT: "true" });
    expect(await numbers(t.stub)).toEqual([kept[1], left].sort());
  });

  it("a pull request refused at the limit gets a failing check over its old pass, by delivery and from the cron, and a normal one when another closes (116)", async () => {
    const t = await tenant();
    await api("POST", `/v1/tenants/${t.id}/limits`, OPERATOR, { watchesPerWorkspace: 1, reason: "test" });
    fake.setInstallation(REPO.installationId, [REPO_DATA]);
    const event = (action: string, n: number, sha: string) =>
      send("pull_request.opened", t.agent.id, (p) => {
        p.action = action;
        p.pull_request.number = p.number = n;
        p.pull_request.head.sha = sha;
        const state = action === "closed" ? "closed" : "open";
        fake.setPull(REPO.fullName, n, { ...p.pull_request, state }, fixture("pulls.files"));
      });
    const titles = () => fake.runsFor(HEAD_SHA).map((r) => `${r.body.conclusion}: ${r.body.output.title}`);
    const pass = "success: No conflicting leases";
    const refused = "failure: Not checked: the workspace is at its watch limit";

    await event("opened", 7, HEAD_SHA);
    await settle(t.stub);
    await event("closed", 7, HEAD_SHA);
    await event("opened", 8, NEW_SHA);
    expect(await event("reopened", 7, HEAD_SHA)).toMatchObject({ status: 429, body: { error: "tenant_limit", limit: "watchesPerWorkspace" } });
    await settle(t.stub);
    expect(titles()).toEqual([pass, refused]);
    expect(fake.latest()!.body.output.summary).toContain("ask the operator to raise the limit (`watchesPerWorkspace`, at most 500)");

    // Room for one again: the one that waited longest is watched, and no other.
    expect((await event("opened", 9, "9".repeat(40))).status).toBe(429);
    await event("closed", 8, NEW_SHA);
    expect((await event("reopened", 8, NEW_SHA)).status).toBe(429);
    await settle(t.stub);
    expect(await numbers(t.stub)).toEqual([7]);
    expect(titles()).toEqual([pass, refused, pass]);

    // The same when the delivery that reopened it was lost.
    await event("closed", 7, HEAD_SHA); // 9 takes the place
    fake.setPull(REPO.fullName, 7, fixture("pulls.get", t.agent.id), fixture("pulls.files"));
    await settle(t.stub);
    await runCron(RESYNC_CRON, { GITHUB_REQUIRE_TENANT: "true" });
    await settle(t.stub);
    expect(await numbers(t.stub)).toEqual([9]);
    expect(titles()).toEqual([pass, refused, pass, refused]);
  });

  it("the default tenant's resync is the operator's, and does not exist in hosted mode", async () => {
    const stub = coordinator("default", WS);
    await futureClock(stub);
    await stub.githubForget(REPO.id, 7);
    fake.setInstallation(REPO.installationId, [REPO_DATA]);
    fake.setPull(REPO.fullName, 7, fixture("pulls.get"), fixture("pulls.files"));
    const path = "/v1/tenants/default/github/resync";
    expect((await api("POST", path, "almt_not-a-credential")).status).toBe(401);
    expect((await api("POST", path, OPERATOR, undefined, { HOSTED_MODE: "true" })).status).toBe(404);
    expect(await api("POST", path, OPERATOR)).toMatchObject({ status: 200, body: { tracked: 1 } });
    await stub.githubForget(REPO.id, 7);
  });

  it("the cron records an unowned installation as pending, skips a suspended one, and creates nothing where a tenant is required", async () => {
    fake.setInstallation(REPO.installationId, [REPO_DATA]);
    fake.setInstallation(5151, [REPO_DATA], true);
    fake.setPull(REPO.fullName, 7, fixture("pulls.get"), fixture("pulls.files"));
    await runCron(RESYNC_CRON, { GITHUB_REQUIRE_TENANT: "true" });
    const pending = (await api("GET", "/v1/github/installations/pending", OPERATOR)).body.map((p: any) => p.installationId);
    expect(pending).toEqual(expect.arrayContaining([REPO.installationId, 5151]));
    expect(fake.tokenRequests).toEqual([]);
  });
});

describe("alerts", () => {
  /** Runs the alarm `times` times, moving the clock past the longest backoff each time. */
  async function failFor(t: { stub: DurableObjectStub; clock: { now: number } }, times: number) {
    for (let i = 0; i < times; i++) {
      await runDurableObjectAlarm(t.stub);
      t.clock.now += 16 * 60_000;
    }
  }

  // The object's clock runs ahead here, so the fake must accept its JWTs: it uses the same clock.
  async function stuckTenant() {
    const t = await tenant();
    fake = new FakeGitHub({ appId: env.GITHUB_APP_ID!, publicKeyPem: env.TEST_GITHUB_APP_PUBLIC_KEY!, apiUrl: env.GITHUB_API_URL, now: () => t.clock.now });
    fake.setPull(REPO.fullName, 7, fixture("pulls.get", t.agent.id), fixture("pulls.files"));
    await setAlertUrl(t.stub, ALERT_URL);
    return t;
  }

  it("a GitHub that answers 500 fires exactly one alert, at the 8th failure", async () => {
    const t = await stuckTenant();
    fake.failNext("POST", /.*/, 500, 1000);
    await send("pull_request.opened", t.agent.id);
    await failFor(t, MAX_FAILURES - 1);
    expect(alerts).toEqual([]);
    await failFor(t, 1);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toContain(`${REPO.fullName}#7`);
    expect(alerts[0]).toContain(`${t.id}:${WS}`);
    await failFor(t, 6);
    // A push while it is still failing starts the count again, but it is the same outage.
    await send("pull_request.opened", t.agent.id);
    await failFor(t, MAX_FAILURES + 1);
    expect(alerts).toHaveLength(1);
  });

  it("alerts again for a new outage after the check recovered", async () => {
    const t = await stuckTenant();
    fake.failNext("POST", /access_tokens$/, 500, MAX_FAILURES);
    await send("pull_request.opened", t.agent.id);
    await failFor(t, MAX_FAILURES + 1);
    expect(alerts).toHaveLength(1);
    expect(fake.latest()!.body.conclusion).toBe("success");
    fake.failNext("POST", /access_tokens$/, 500, MAX_FAILURES);
    await send("pull_request.opened", t.agent.id);
    await failFor(t, MAX_FAILURES);
    expect(alerts).toHaveLength(2);
  });

  it("repeats an alert the webhook did not take, until it is delivered", async () => {
    const t = await stuckTenant();
    fake.failNext("POST", /.*/, 500, 1000);
    alertStatus = 500;
    await send("pull_request.opened", t.agent.id);
    await failFor(t, MAX_FAILURES);
    expect(alerts).toHaveLength(1);
    alertStatus = 200;
    await failFor(t, 3);
    expect(alerts).toHaveLength(2);
  });

  it("more than 10 signature failures in an hour fire one alert, and never let a delivery through", async () => {
    const registry = env.TENANTS.get(env.TENANTS.idFromName("registry"));
    await runInDurableObject(registry, (i) => {
      (i as any).env = { ...(i as any).env, ALERT_WEBHOOK_URL: ALERT_URL };
    });
    // Earlier tests in this file may have failed a signature: start from none.
    await runInDurableObject(registry, (_i, s) => void s.storage.kv.delete("github:signature_failures"));
    const bad = () => deliver("pull_request", fixture("pull_request.opened"), {}, "wrong");
    for (let i = 0; i < 10; i++) expect((await bad()).status).toBe(401);
    expect(alerts).toEqual([]);
    for (let i = 0; i < 5; i++) expect((await bad()).status).toBe(401);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatch(/signature/i);
    expect(alerts[0]).not.toContain("sha256=");
  });
});
