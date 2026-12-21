import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../../src/index";
import { signWebhookBody } from "../../src/github/signature";
import { FakeGitHub } from "../github-fake";
import { fixture, REPO } from "../github-fixtures";

// Issue 107: a posted check follows the leases. Every claim and release re-checks the watched
// pull requests it touches, including one that lands while a check is being posted, and none of
// it runs on the agent's request. Takeovers, escalations and expiry are in github.test.ts.

const OPERATOR = env.API_TOKEN as string;
const ORIGIN = "https://alm.example.test";
const WORKSPACE = "example-org.example-repo"; // the default mapping for the fixtures' repository
/** The delay docs/design.md documents ("Freshness") when GitHub answers. */
const DOCUMENTED_DELAY_MS = 10_000;

let fake: FakeGitHub;
/** Runs while GitHub is handling a check run: before the fake answers, after it recorded the run. */
let whilePosting: (() => Promise<void>) | undefined;
/** Answer the next check run with an error although GitHub recorded it. */
let loseReply = false;
let clocked: DurableObjectStub | undefined;

beforeEach(() => {
  fake = new FakeGitHub({ appId: env.GITHUB_APP_ID!, publicKeyPem: env.TEST_GITHUB_APP_PUBLIC_KEY!, apiUrl: env.GITHUB_API_URL });
  whilePosting = undefined;
  loseReply = false;
  vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
    const res = await fake.fetch(input, init);
    if (init?.method !== "POST" || !input.endsWith("/check-runs")) return res;
    const hook = whilePosting;
    whilePosting = undefined;
    await hook?.();
    if (!loseReply) return res;
    loseReply = false;
    return new Response("{}", { status: 502 });
  });
});
afterEach(async () => {
  vi.unstubAllGlobals();
  if (clocked) await setClock(clocked, Date.now);
  clocked = undefined;
});

async function rest(path: string, token: string, body?: unknown): Promise<any> {
  const res = await worker.fetch(
    new Request(`${ORIGIN}/v1/workspaces/${WORKSPACE}/${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    env,
  );
  expect(res.status, path).toBe(200);
  return res.json();
}

const claim = (token: string, key: string) => rest("claim", token, { key, nonce: crypto.randomUUID() });
const conclusions = () => fake.checkRuns.map((r) => r.body.conclusion);

async function setClock(stub: DurableObjectStub, now: () => number): Promise<void> {
  await runInDurableObject(stub, (instance) => {
    const o = instance as any; // the engine and watcher keep their clocks in private fields
    o.engine.now = now;
    o.github.now = now;
  });
}

/** One workspace for the file, so each test starts by emptying it. The pull request names no agent, as in the issue. */
async function setup(opts: { frozen: boolean }) {
  const admin = (await rest("tokens", OPERATOR, { role: "admin" })).token as string;
  const stub = env.COORDINATOR.get(env.COORDINATOR.idFromName(WORKSPACE));
  await stub.githubForget(REPO.id, 7);
  for (const lease of (await rest("state", admin)).leases) await rest("revoke", admin, { agentId: lease.agentId });
  const b = await rest("agents", admin, { name: "agent-b" });
  if (opts.frozen) {
    // Ahead of real time, so a due check waits for settle() instead of the runtime's own alarm (issue 048).
    const at = Date.now() + 30_000;
    await setClock(stub, () => at);
    clocked = stub;
  }
  return { b, stub };
}

async function sendPull(action: string, edit: (pull: any) => void = () => {}): Promise<void> {
  const payload = fixture("pull_request.opened");
  payload.action = action;
  payload.pull_request.head.ref = "issue-72-rate-limits";
  payload.pull_request.body = "No agent named here.";
  edit(payload.pull_request);
  fake.setPull(REPO.fullName, 7, payload.pull_request, fixture("pulls.files"));
  const body = JSON.stringify(payload);
  const res = await worker.fetch(
    new Request(`${ORIGIN}/github/webhook`, {
      method: "POST",
      headers: { "x-github-event": "pull_request", "x-hub-signature-256": await signWebhookBody(env.GITHUB_WEBHOOK_SECRET!, body) },
      body,
    }),
    env,
  );
  expect(res.status).toBe(202);
}

async function settle(stub: DurableObjectStub) {
  for (let i = 0; i < 3; i++) await runDurableObjectAlarm(stub);
}

describe("a posted merge check follows the leases (docs/issues/107)", () => {
  it("turns a green check red after a claim on a changed path, and green after the release, by itself and in the documented time", async () => {
    const { b } = await setup({ frozen: false }); // real clock: the runtime fires the alarm, as deployed
    const within = async (expected: string[]) => {
      const start = Date.now();
      await vi.waitFor(() => expect(conclusions()).toEqual(expected), { timeout: DOCUMENTED_DELAY_MS, interval: 20 });
      expect(Date.now() - start).toBeLessThan(DOCUMENTED_DELAY_MS);
    };
    await sendPull("opened");
    await within(["success"]);
    const held = await claim(b.token, "path:src/api/client.ts");
    expect(held.status).toBe("granted");
    await within(["success", "failure"]);
    expect(fake.latest()!.body.output.title).toBe("Blocked: 1 lease held by other agents");
    await rest("release", b.token, { leaseId: held.lease.id });
    await within(["success", "failure", "success"]);
  }, 30_000);

  it("does not lose a claim that lands while a new pull request's first check is being posted", async () => {
    const { b, stub } = await setup({ frozen: true });
    whilePosting = async () => void (await claim(b.token, "path:src/api/client.ts"));
    await sendPull("opened");
    await settle(stub);
    expect(conclusions()).toEqual(["success", "failure"]);
  });

  it("does not lose a claim on a newly added file that lands while a push is being checked", async () => {
    const { b, stub } = await setup({ frozen: true });
    await sendPull("opened");
    await settle(stub);
    const sha = "2".repeat(40);
    await sendPull("synchronize", (pull) => {
      pull.head.sha = sha;
      pull.changed_files = 4;
    });
    fake.setPull(REPO.fullName, 7, {}, [...fixture("pulls.files"), { filename: "src/new.ts", status: "added" }]);
    whilePosting = async () => void (await claim(b.token, "path:src/new.ts"));
    await settle(stub);
    expect(fake.runsFor(sha).map((r) => r.body.conclusion)).toEqual(["success", "failure"]);
  });

  it("answers claims and releases without calling GitHub, and posts once for a burst", async () => {
    const { b, stub } = await setup({ frozen: true });
    await sendPull("opened");
    await settle(stub);
    const calls = fake.calls.length;

    const keys = ["path:docs/api.md", "path:docs/client.md", "path:src/api/client.ts", "path:src/api/retry.ts"];
    const held = [];
    for (const key of keys) held.push(await claim(b.token, key));
    expect(fake.calls).toHaveLength(calls); // nothing on the request path
    await settle(stub);
    expect(conclusions()).toEqual(["success", "failure"]);
    expect(fake.latest()!.body.output.title).toBe("Blocked: 4 leases held by other agents");

    for (const h of held) await rest("release", b.token, { leaseId: h.lease.id });
    await settle(stub);
    expect(conclusions()).toEqual(["success", "failure", "success"]);
  });

  it("posts once for a burst that lands while a check is being posted", async () => {
    const { b, stub } = await setup({ frozen: true });
    await sendPull("opened");
    whilePosting = async () => {
      for (const key of ["path:docs/api.md", "path:docs/client.md", "path:src/api/client.ts"]) await claim(b.token, key);
    };
    await settle(stub);
    expect(conclusions()).toEqual(["success", "failure"]);
    expect(fake.latest()!.body.output.title).toBe("Blocked: 3 leases held by other agents");
  });

  it("does not trust its record of the last run when GitHub's reply to a newer one was lost", async () => {
    const { b, stub } = await setup({ frozen: true });
    await sendPull("opened");
    await settle(stub);
    loseReply = true;
    const held = await claim(b.token, "path:src/api/client.ts");
    await settle(stub);
    expect(conclusions()).toEqual(["success", "failure"]); // GitHub shows red; the service only saw an error
    await rest("release", b.token, { leaseId: held.lease.id });
    await runInDurableObject(stub, (i, state) => void state.storage.sql.exec("UPDATE github_pulls SET due_at = ?", (i as any).github.now())); // the retry's time comes
    await settle(stub);
    expect(conclusions()).toEqual(["success", "failure", "success"]);
  });

  it("says so when the workspace has no live lease at all, as when agents claim in another one", async () => {
    const { b, stub } = await setup({ frozen: true });
    await sendPull("opened");
    await settle(stub);
    expect(fake.latest()!.body.output.summary).toContain("**No live leases:**");
    await claim(b.token, "path:assets/");
    await sendPull("edited");
    await settle(stub);
    expect(fake.latest()!.body.output.summary).not.toContain("**No live leases:**");
  });
});
