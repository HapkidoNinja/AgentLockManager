import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runDoctor } from "../../src/client/doctor";
import worker from "../../src/index";
import "../../src/mcp/server"; // loaded here, not inside the first test that calls /mcp (tests/mcp-preload.test.ts)
import { signWebhookBody } from "../../src/github/signature";
import { FakeGitHub } from "../github-fake";
import { eventOf, fixture, HEAD_SHA, REPO } from "../github-fixtures";

// Pilot metrics (docs/issues/087) with the operator secret bound, as in a deployment: who may read
// them, and merge checks blocked by leases, which the watcher records as it posts them.

const OPERATOR = env.API_TOKEN as string;
const ORIGIN = "https://alm.example.test";
const WORKSPACE = "example-org.example-repo"; // the default mapping for the fixtures' repository
let fake: FakeGitHub;

beforeEach(() => {
  fake = new FakeGitHub({ appId: env.GITHUB_APP_ID!, publicKeyPem: env.TEST_GITHUB_APP_PUBLIC_KEY!, apiUrl: env.GITHUB_API_URL });
  vi.stubGlobal("fetch", fake.fetch);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

async function call(path: string, token: string | undefined, body?: unknown) {
  const res = await worker.fetch(
    new Request(`${ORIGIN}${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    env,
  );
  return { status: res.status, body: (await res.json()) as any };
}

const rest = (path: string, token: string | undefined, body?: unknown) => call(`/v1/workspaces/${WORKSPACE}/${path}`, token, body);

/** Sets the clock of the Coordinator's engine and merge check watcher. */
async function setClock(stub: DurableObjectStub, now: () => number) {
  await runInDurableObject(stub, (instance) => {
    const o = instance as any; // the engine and watcher keep their clocks in private fields
    o.engine.now = now;
    o.github.now = now;
  });
}

/** Runs `fn` on the Coordinator instance behind `stub`, private fields and all. */
async function inCoordinator(stub: DurableObjectStub, fn: (instance: any) => unknown) {
  await runInDurableObject(stub, async (instance) => void (await fn(instance)));
}

/** What purge() does (issue 071); purge() itself refuses the default tenant's workspaces. */
async function emptyStorage(coordinator: any) {
  await coordinator.ctx.storage.deleteAll();
  coordinator.open();
}

async function deliver(agentId: string) {
  const body = JSON.stringify(fixture("pull_request.opened", agentId));
  const res = await worker.fetch(
    new Request(`${ORIGIN}/github/webhook`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-github-event": eventOf("pull_request.opened"),
        "x-github-delivery": crypto.randomUUID(),
        "x-hub-signature-256": await signWebhookBody(env.GITHUB_WEBHOOK_SECRET!, body),
      },
      body,
    }),
    env,
  );
  expect(res.status).toBe(202);
}

describe("alm doctor and the metrics", () => {
  // Its check claims and releases a key of its own (issue 082). That is a diagnostic, not agent work.
  it("does not count the claim and release the doctor makes to check a setup", async () => {
    const ws = "metrics-doctor";
    const at = (path: string, token: string, body?: unknown) => call(`/v1/workspaces/${ws}/${path}`, token, body);
    const admin = (await at("tokens", OPERATOR, { role: "admin" })).body.token as string;
    const agent = (await at("agents", admin, { name: "agent-a" })).body;
    const workerFetch = (input: string, init?: RequestInit) => worker.fetch(new Request(input, init), env);
    const checks = await runDoctor({ baseUrl: ORIGIN, workspace: ws, token: agent.token }, { fetch: workerFetch, timeoutMs: 20_000 });
    expect(checks.find((c) => c.name === "canary")?.status).toBe("ok");

    const ledger = (await at("ledger", admin)).body as { event: string; key?: string }[];
    expect(ledger.some((e) => e.event === "claim_granted" && e.key?.startsWith("path:~alm-doctor/"))).toBe(true);
    expect((await at("metrics", admin)).body.totals).toMatchObject({ claimsGranted: 0, holds: 0, medianHoldMs: null, activeAgents: 0 });
  });
});

describe("merge checks in the metrics", () => {
  it("counts a head commit blocked by leases once, then passed once, however often it is checked", async () => {
    const admin = (await rest("tokens", OPERATOR, { role: "admin" })).body.token as string;
    const a = (await rest("agents", admin, { name: "agent-a", meta: { github: "agent-a-bot[bot]" } })).body;
    const b = (await rest("agents", admin, { name: "agent-b" })).body;
    fake.setPull(REPO.fullName, 7, fixture("pulls.get", a.id), fixture("pulls.files"));
    const stub = env.COORDINATOR.get(env.COORDINATOR.idFromName(WORKSPACE));
    // A frozen clock ahead of real time, so only these settles run the alarm (see github.test.ts).
    const at = Date.now() + 30_000;
    await setClock(stub, () => at);
    const settle = async () => {
      for (let i = 0; i < 3; i++) await runDurableObjectAlarm(stub);
    };
    const checks = async () => (await rest("metrics", admin)).body.totals.mergeChecks;

    try {
      const held = (await rest("claim", b.token, { key: "path:src/api/", nonce: "m-1" })).body;
      expect(held.status).toBe("granted");
      await deliver(a.id);
      await settle();
      await deliver(a.id); // the same commit asked for again: posted again, not counted again
      await settle();
      expect(fake.checkRuns.length).toBeGreaterThan(1);
      expect(await checks()).toEqual({ passed: 0, blockedByLeases: 1, failedOther: 0 });

      await rest("release", b.token, { leaseId: held.lease.id });
      await settle();
      expect(fake.latest()!.body.conclusion).toBe("success");
      expect(await checks()).toEqual({ passed: 1, blockedByLeases: 1, failedOther: 0 });

      const rows = (await rest("ledger", admin)).body.filter((e: any) => e.event === "merge_check");
      expect(rows.map((e: any) => [e.agentId, e.detail])).toEqual([
        [a.id, `${HEAD_SHA} blocked pr=7 blocking=1`],
        [a.id, `${HEAD_SHA} passed pr=7 blocking=0`],
      ]);
    } finally {
      await setClock(stub, Date.now);
    }
  });
});

describe("a merge check in flight when its workspace is deleted", () => {
  // Deletion (issue 071) empties the storage and rebuilds the Coordinator. A check run being posted
  // at that moment comes back afterwards: recording its verdict would write into the deleted workspace.
  it("writes no merge_check row into the emptied storage", async () => {
    const stub = env.COORDINATOR.get(env.COORDINATOR.idFromName(WORKSPACE));
    await inCoordinator(stub, emptyStorage); // start empty: an earlier verdict for this commit would hide a write
    const admin = (await rest("tokens", OPERATOR, { role: "admin" })).body.token as string;
    const a = (await rest("agents", admin, { name: "agent-a", meta: { github: "agent-a-bot[bot]" } })).body;
    fake.setPull(REPO.fullName, 7, fixture("pulls.get", a.id), fixture("pulls.files"));
    const at = Date.now() + 30_000;
    await setClock(stub, () => at);
    let coordinator: any;
    await inCoordinator(stub, (instance) => void (coordinator = instance));
    let purged = false;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const response = await fake.fetch(input as any, init);
      if (!purged && request.method === "POST" && request.url.endsWith("/check-runs")) {
        purged = true;
        await emptyStorage(coordinator);
      }
      return response;
    });

    await deliver(a.id);
    await runDurableObjectAlarm(stub);
    expect(purged).toBe(true);
    await inCoordinator(stub, (instance) => expect(instance.engine.ledger(0)).toEqual([]));
  });
});

describe("who may read the metrics", () => {
  it("allows workspace admins and the operator, and refuses agents and nobody", async () => {
    const admin = (await rest("tokens", OPERATOR, { role: "admin" })).body.token as string;
    const agent = (await rest("agents", admin, { name: "reader" })).body;
    expect((await rest("metrics", admin)).status).toBe(200);
    expect((await rest("metrics", OPERATOR)).status).toBe(200);
    expect((await rest("metrics", agent.token)).status).toBe(403);
    expect((await rest("metrics", undefined)).status).toBe(401);
  });

  it("allows a tenant's administrator and workspace admin in that tenant only", async () => {
    const make = async (id: string) => {
      const created = (await call("/v1/tenants", OPERATOR, { id, reason: "test" })).body;
      const cred = (await call(`/v1/tenants/${id}/enroll`, undefined, { code: created.enrollment.code })).body.credential as string;
      await call(`/v1/tenants/${id}/workspaces`, cred, { name: "main" });
      const base = `/v1/tenants/${id}/workspaces/main`;
      return { cred, base, admin: (await call(`${base}/tokens`, cred, { role: "admin" })).body.token as string };
    };
    const one = await make("metrics-one");
    const two = await make("metrics-two");
    expect((await call(`${one.base}/metrics`, one.cred)).status).toBe(200);
    expect((await call(`${one.base}/metrics?days=30`, one.admin)).body.window.days).toBe(30);
    for (const token of [two.cred, two.admin, OPERATOR]) {
      expect([401, 403, 404]).toContain((await call(`${one.base}/metrics`, token)).status);
    }
  });
});
