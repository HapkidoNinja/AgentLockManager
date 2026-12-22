import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../../src/index";
import type { Coordinator } from "../../src/do/coordinator";
import { pullFacts } from "../../src/github/mapping";
import { signWebhookBody } from "../../src/github/signature";
import { MAX_FAILURES, MAX_REFUSED, MAX_WATCHES } from "../../src/github/watcher";
import { FakeGitHub } from "../github-fake";
import { fixture, HEAD_SHA, REPO } from "../github-fixtures";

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
/** Runs while GitHub is answering the next list of changed files. */
let whileListing: (() => Promise<void>) | undefined;
/** Answer the next check run with an error although GitHub recorded it. */
let loseReply = false;
let clocked: DurableObjectStub | undefined;
/** GitHub's clock, for a test that moves the workspace's. */
let fakeNow = Date.now;

beforeEach(() => {
  fake = new FakeGitHub({ appId: env.GITHUB_APP_ID!, publicKeyPem: env.TEST_GITHUB_APP_PUBLIC_KEY!, apiUrl: env.GITHUB_API_URL, now: () => fakeNow() });
  fakeNow = Date.now;
  whilePosting = undefined;
  whileListing = undefined;
  loseReply = false;
  vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
    const res = await fake.fetch(input, init);
    if (/\/pulls\/\d+\/files/.test(input)) {
      const hook = whileListing;
      whileListing = undefined;
      await hook?.();
    }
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
  if (clocked) await runInDurableObject(clocked, (i) => void ((i as any).store.frozen = false)); // in case a test failed while it was stopped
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
  await runInDurableObject(stub, (_i, state) => {
    for (const from of ["github_pulls", "github_pull_files", "github_refused", "github_meta WHERE name = 'refused_paced'"]) state.storage.sql.exec(`DELETE FROM ${from}`);
  });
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

describe("a check that finishes late never touches a newer watch of the pull request (docs/issues/117)", () => {
  const NEW_SHA = "7".repeat(40);
  const FILE = "path:src/api/client.ts"; // changed by 7
  type Stub = DurableObjectStub<Coordinator>;
  const own = () => env.COORDINATOR.get(env.COORDINATOR.idFromName(WORKSPACE)); // a stub works only in the context that made it
  const close = () => own().githubForget(REPO.id, 7);
  const reopen = (sha = HEAD_SHA) => sendPull("reopened", (pull) => void (pull.head.sha = sha));
  const runs = (sha = HEAD_SHA) => fake.runsFor(sha).map((r) => r.body.conclusion);
  const watch = (stub: Stub) => runInDurableObject(stub, (i) => (i as any).github.read(REPO.id, 7));
  const settled = async (stub: Stub, sha = HEAD_SHA) =>
    expect(await watch(stub)).toMatchObject({ dueAt: null, watch: { failures: 0, force: false, facts: { headSha: sha }, posted: { sha } } });
  const sql = (stub: Stub, text: string, ...args: unknown[]) => runInDurableObject(stub, (_i, state) => void state.storage.sql.exec(text, ...args));

  it("closed and reopened with a new commit while the old check is posted: the new commit gets its check", async () => {
    const { stub } = await setup({ frozen: true });
    whilePosting = async () => {
      await close();
      await reopen(NEW_SHA);
    };
    await sendPull("opened");
    await settle(stub);
    expect(runs(NEW_SHA)).toEqual(["success"]);
    await settled(stub, NEW_SHA);
  });

  it("the same while the files are being listed: and the old commit is not posted on any more", async () => {
    const { stub } = await setup({ frozen: true });
    whileListing = async () => {
      await close();
      await reopen(NEW_SHA);
    };
    await sendPull("opened");
    await settle(stub);
    expect(runs(NEW_SHA)).toEqual(["success"]);
    expect(runs()).toEqual([]);
    await settled(stub, NEW_SHA);
  });

  it("closed, a changed file claimed, and reopened with the same commit while its check is posted: it does not stay green", async () => {
    const { b, stub } = await setup({ frozen: true });
    whilePosting = async () => {
      await close();
      await claim(b.token, FILE); // seen by no watch
      await reopen();
    };
    await sendPull("opened");
    await settle(stub);
    expect(runs()).toEqual(["success", "failure"]);
    await settled(stub);
  });

  it("the same while the files are being listed: only the answer that holds is posted", async () => {
    const { b, stub } = await setup({ frozen: true });
    whileListing = async () => {
      await close();
      await claim(b.token, FILE);
      await reopen();
    };
    await sendPull("opened");
    await settle(stub);
    expect(runs()).toEqual(["failure"]);
    await settled(stub);
  });

  it("a release instead of a claim: it does not stay red", async () => {
    const { b, stub } = await setup({ frozen: true });
    const held = await claim(b.token, FILE);
    whilePosting = async () => {
      await close();
      await rest("release", b.token, { leaseId: held.lease.id });
      await reopen();
    };
    await sendPull("opened");
    await settle(stub);
    expect(runs()).toEqual(["failure", "success"]);
    await settled(stub);
  });

  it("closed and reopened twice during one post costs one more check", async () => {
    const { b, stub } = await setup({ frozen: true });
    whilePosting = async () => {
      await close();
      await reopen(NEW_SHA);
      await close();
      await claim(b.token, FILE);
      await reopen();
    };
    await sendPull("opened");
    await settle(stub);
    expect(runs(NEW_SHA)).toEqual([]);
    expect(runs()).toEqual(["success", "failure"]);
    await settled(stub);
  });

  it("closed and reopened again while the check of the reopened one is posted", async () => {
    const { b, stub } = await setup({ frozen: true });
    whilePosting = async () => {
      await close();
      await reopen();
      whilePosting = async () => {
        await close();
        await claim(b.token, FILE);
        await reopen();
      };
    };
    await sendPull("opened");
    await settle(stub);
    expect(runs()).toEqual(["success", "success", "failure"]);
    await settled(stub);
  });

  it("a push during the post, alone and after a reopen: the pushed commit gets its check", async () => {
    for (const reopened of [false, true]) {
      const { b, stub } = await setup({ frozen: true });
      fake.checkRuns.length = 0;
      whilePosting = async () => {
        if (reopened) await close();
        if (reopened) await reopen();
        await claim(b.token, FILE);
        await sendPull("synchronize", (pull) => void (pull.head.sha = NEW_SHA));
      };
      await sendPull("opened");
      await settle(stub);
      expect(runs()).toEqual(["success"]);
      expect(runs(NEW_SHA)).toEqual(["failure"]);
      await settled(stub, NEW_SHA);
    }
  });

  it("GitHub's reply to the old post is lost: the newer watch neither waits for its retry nor counts its failure", async () => {
    const { b, stub } = await setup({ frozen: true });
    loseReply = true;
    whilePosting = async () => {
      await close();
      await claim(b.token, FILE);
      await reopen();
    };
    await sendPull("opened");
    await settle(stub); // the clock stands still, so a watch waiting for a retry would not be checked
    expect(runs()).toEqual(["success", "failure"]);
    await settled(stub);
  });

  it("the workspace stops for a restore before the old answer is stored, and goes on: the newer watch is still checked", async () => {
    const { b, stub } = await setup({ frozen: true });
    const stop = (stopped: boolean, on: Stub) => runInDurableObject(on, (i) => void ((i as any).store.frozen = stopped));
    whilePosting = async () => {
      await close();
      await claim(b.token, FILE);
      await reopen();
      await stop(true, own());
    };
    await sendPull("opened");
    await runDurableObjectAlarm(stub);
    expect(runs()).toEqual(["success"]);
    expect(await watch(stub)).toMatchObject({ watch: { force: true, failures: 0, facts: { headSha: HEAD_SHA } } });
    expect((await watch(stub)).watch.posted).toBeUndefined();
    await stop(false, stub);
    await claim(b.token, "path:assets/"); // any request plans the alarm again
    await settle(stub);
    expect(runs()).toEqual(["success", "failure"]);
    await settled(stub);
  });

  it("closed and not reopened: nothing is stored, and nothing is posted if the post had not started", async () => {
    const { stub } = await setup({ frozen: true });
    whileListing = async () => void (await close());
    await sendPull("opened");
    await settle(stub);
    expect(runs()).toEqual([]);
    expect(await watch(stub)).toBeUndefined();
    loseReply = true;
    whilePosting = async () => void (await close());
    await sendPull("reopened");
    await settle(stub);
    expect(await watch(stub)).toBeUndefined();
  });

  it("a pass the newer watch never recorded is replaced too when its own checks keep failing", async () => {
    const { b, stub } = await setup({ frozen: true });
    whilePosting = async () => {
      await close();
      await claim(b.token, FILE);
      await reopen();
      fake.failNext("GET", /\/files$/, 503, 2);
    };
    await sendPull("opened");
    await settle(stub);
    expect(runs()).toEqual(["success"]);
    await sql(stub, "UPDATE github_pulls SET watch = json_set(watch, '$.failures', ?), due_at = 1", MAX_FAILURES - 1);
    await settle(stub);
    expect(runs()).toEqual(["success", "failure"]);
    expect(fake.latest()!.body.output.title).toBe("Could not re-check leases");
  });

  it("a push back to a commit that has a pass, whose checks keep failing: that pass is replaced, once", async () => {
    const { b, stub } = await setup({ frozen: true });
    await sendPull("opened");
    await settle(stub);
    await claim(b.token, FILE);
    await sendPull("synchronize", (pull) => void (pull.head.sha = NEW_SHA));
    await settle(stub);
    expect([runs(), runs(NEW_SHA)]).toEqual([["success"], ["failure"]]);
    await sendPull("synchronize");
    fake.failNext("GET", /\/files$/, 503, 3);
    for (let i = 0; i < 3; i++) {
      await sql(stub, "UPDATE github_pulls SET watch = json_set(watch, '$.failures', ?), due_at = 1", MAX_FAILURES - 1);
      await runDurableObjectAlarm(stub);
    }
    expect([runs(), runs(NEW_SHA)]).toEqual([["success", "failure"], ["failure"]]);
    expect(fake.latest()!.body.output.title).toBe("Could not re-check leases");
  });

  it("a watch stored before watches had an id is checked and settled as before", async () => {
    const { b, stub } = await setup({ frozen: true });
    await sendPull("opened");
    await settle(stub);
    await sql(stub, "UPDATE github_pulls SET watch = json_remove(watch, '$.id')");
    whilePosting = async () => void (await claim(b.token, "path:src/api/retry.ts"));
    await claim(b.token, FILE);
    await settle(stub);
    expect(runs()).toEqual(["success", "failure", "failure"]);
    await settled(stub);
  });
});

describe("a pull request refused at the watch limit keeps no passing check (docs/issues/072, docs/issues/116)", () => {
  const LIMIT = 1;
  const NOT_CHECKED = "Not checked: the workspace is at its watch limit";
  const OTHER_SHA = "8".repeat(40);
  const { id: repoId, fullName: repo, installationId } = REPO;
  const refTo = (number: number) => ({ workspace: WORKSPACE, repoId, repo, number, installationId });
  const shaOf = (number: number) => (number === 7 ? HEAD_SHA : String(number).padStart(40, "0"));
  const pullOf = (number: number, over: object = {}) => ({ ...fixture("pulls.get"), number, head: { ...fixture("pulls.get").head, sha: shaOf(number) }, ...over });
  type Stub = DurableObjectStub<Coordinator>;
  /** A delivery for a pull request, in a workspace that may watch LIMIT of them. */
  const track = (stub: Stub, number: number, over: object = {}) => stub.githubTrack({ ref: refTo(number), facts: pullFacts(pullOf(number, over)) }, "default", LIMIT);
  const close = (stub: Stub, number: number) => stub.githubForget(repoId, number, "default", LIMIT);
  const list = (stub: Stub, numbers: number[], complete = false) => {
    const { number: _, ...listed } = refTo(7);
    return stub.githubResync({ repo: listed, pulls: numbers.map((n) => pullFacts(pullOf(n))), complete }, "default", LIMIT);
  };
  const runs = (number = 7) => fake.runsFor(shaOf(number)).map((r) => (r.body.output.title === NOT_CHECKED ? "refused" : r.body.conclusion));

  /** Pull request 8, which takes the only place. It shares no changed file with 7. */
  function serveOther(): void {
    fake.setPull(repo, 8, pullOf(8, { changed_files: 1 }), [{ filename: "assets/logo.svg", status: "added" }]);
  }
  const query = (stub: Stub, sql: string, ...args: unknown[]) => runInDurableObject(stub, (_i, state) => state.storage.sql.exec(sql, ...args).toArray());
  /** The pull requests with a watch, those with stored files, those refused, and when the next check is due. */
  const stored = (stub: Stub) =>
    runInDurableObject(stub, (i, state) => {
      const numbers = (table: string) => state.storage.sql.exec(`SELECT DISTINCT number FROM ${table} ORDER BY number`).toArray().map((r) => Number(r.number));
      return { watches: numbers("github_pulls"), files: numbers("github_pull_files"), refused: numbers("github_refused"), due: (i as any).github.nextDueAt() as number | undefined };
    });
  const refusedAndTold = { watches: [8], files: [8], refused: [7], due: undefined };
  const advance = (stub: Stub, ms: number) =>
    runInDurableObject(stub, (i) => {
      const at = (i as any).github.now() + ms;
      (i as any).github.now = () => at;
      (i as any).engine.now = () => at;
      fakeNow = () => at;
    });

  /** The steps of issue 116 up to the reopening: 7 has a green check and is closed, and 8 takes the only place. */
  async function closedWhileGreen() {
    const { b, stub } = await setup({ frozen: true });
    fake.setPull(repo, 7, pullOf(7), fixture("pulls.files"));
    serveOther();
    expect(await track(stub, 7)).toBe(true);
    await settle(stub);
    expect(runs()).toEqual(["success"]);
    await close(stub, 7);
    expect(await track(stub, 8)).toBe(true);
    await settle(stub);
    return { b, stub };
  }

  it("reopened at the limit: the old green check is replaced by a failing one that says why and what to do", async () => {
    const { b, stub } = await closedWhileGreen();
    expect(await track(stub, 7)).toBe("tenant_limit");
    await claim(b.token, "path:src/api/client.ts"); // changed by 7
    await settle(stub);
    expect(runs()).toEqual(["success", "refused"]);
    const { conclusion, output } = fake.runsFor(HEAD_SHA).at(-1)!.body;
    expect(conclusion).toBe("failure");
    expect(output.summary).toContain("already watches 1 open pull request, the most it may");
    expect(output.summary).toContain("**What to do:**");
    expect(await stored(stub)).toEqual(refusedAndTold); // no watch and no files
  });

  it("refused by a resync: the same, on the commit GitHub gives when asked, not the one listed", async () => {
    const { stub } = await closedWhileGreen();
    expect(await list(stub, [7, 8])).toMatchObject({ tracked: 0, skipped: 1 });
    fake.setPull(repo, 7, pullOf(7, { head: { ref: "x", sha: OTHER_SHA } }), fixture("pulls.files"));
    await settle(stub);
    expect(runs()).toEqual(["success"]); // no longer the head
    expect(fake.runsFor(OTHER_SHA).map((r) => r.body.output.title)).toEqual([NOT_CHECKED]);
    expect(await list(stub, [7, 8])).toMatchObject({ skipped: 1 }); // lists the older commit: asked again, and told again
    await settle(stub);
    expect(fake.runsFor(OTHER_SHA)).toHaveLength(2);
  });

  it("is told once per commit, however often deliveries and resyncs name it, and again when someone asks for a re-run", async () => {
    const { stub } = await closedWhileGreen();
    for (let i = 0; i < 5; i++) await track(stub, 7);
    await settle(stub);
    const calls = fake.calls.length;
    for (let i = 0; i < 5; i++) {
      await track(stub, 7);
      await list(stub, [7, 8], true);
      await settle(stub);
    }
    expect(fake.calls).toHaveLength(calls);
    expect(runs()).toEqual(["success", "refused"]);
    expect(await stub.githubTrack({ ref: refTo(7) }, "default", LIMIT)).toBe("tenant_limit"); // "Re-run" names no commit
    await settle(stub);
    expect(runs()).toEqual(["success", "refused", "refused"]);
  });

  it("GitHub fails, or its reply is lost: tried again until the failing check is known to be there", async () => {
    const { stub } = await closedWhileGreen();
    fake.failNext("POST", /check-runs$/, 503, 2);
    await track(stub, 7);
    await settle(stub);
    expect(runs()).toEqual(["success"]);
    expect((await stored(stub)).due).toBeGreaterThan(0);
    await advance(stub, 30_000);
    await settle(stub);
    loseReply = true;
    await advance(stub, 60_000);
    await settle(stub);
    expect(runs()).toEqual(["success", "refused"]); // recorded by GitHub, but the service saw an error
    expect((await stored(stub)).due).toBeGreaterThan(0);
    await advance(stub, 120_000);
    await settle(stub);
    expect(runs()).toEqual(["success", "refused", "refused"]);
    expect(await stored(stub)).toEqual(refusedAndTold);
  });

  it("a commit GitHub does not know is looked up again instead of being tried forever", async () => {
    const { stub } = await closedWhileGreen();
    fake.failNext("POST", /check-runs$/, 422);
    await track(stub, 7);
    await settle(stub);
    fake.setPull(repo, 7, pullOf(7, { head: { ref: "x", sha: OTHER_SHA } }), fixture("pulls.files"));
    await advance(stub, 30_000);
    await settle(stub);
    expect(fake.runsFor(OTHER_SHA).map((r) => r.body.output.title)).toEqual([NOT_CHECKED]);
  });

  it("a passing check still being posted when it is refused is replaced too, and nothing is watched", async () => {
    const { b, stub } = await setup({ frozen: true });
    fake.setPull(repo, 7, pullOf(7), fixture("pulls.files"));
    serveOther();
    let refused: unknown;
    whilePosting = async () => {
      const own = env.COORDINATOR.get(env.COORDINATOR.idFromName(WORKSPACE)); // a stub works only in the context that made it
      await close(own, 7);
      await track(own, 8);
      refused = await track(own, 7); // reopened, but its place is taken
    };
    await track(stub, 7);
    await settle(stub);
    expect(refused).toBe("tenant_limit");
    expect(runs()).toEqual(["success", "refused"]);
    expect(await stored(stub)).toEqual(refusedAndTold);
    await claim(b.token, "path:src/api/client.ts");
    expect(await stored(stub)).toEqual(refusedAndTold);
  });

  it("once a watched pull request closes, it is watched again and its check follows the leases", async () => {
    const { b, stub } = await closedWhileGreen();
    await track(stub, 7);
    await settle(stub);
    await close(stub, 8);
    expect(await stored(stub)).toMatchObject({ watches: [7], refused: [] });
    await settle(stub);
    expect(runs()).toEqual(["success", "refused", "success"]);
    const held = await claim(b.token, "path:src/api/client.ts");
    await settle(stub);
    await rest("release", b.token, { leaseId: held.lease.id });
    await settle(stub);
    expect(runs()).toEqual(["success", "refused", "success", "failure", "success"]);
  });

  it("watched again while a check from before its refusal is still being posted: that one does not settle it", async () => {
    const { b, stub } = await setup({ frozen: true });
    fake.setPull(repo, 7, pullOf(7), fixture("pulls.files"));
    serveOther();
    whilePosting = async () => {
      const own = env.COORDINATOR.get(env.COORDINATOR.idFromName(WORKSPACE));
      await close(own, 7);
      await track(own, 8);
      await claim(b.token, "path:src/api/client.ts"); // seen by no watch
      expect(await track(own, 7)).toBe("tenant_limit");
      await close(own, 8);
    };
    await track(stub, 7);
    await settle(stub);
    expect(runs()).toEqual(["success", "failure"]);
  });

  it("an edit of a closed pull request is not refused, gets no check, and drops nobody", async () => {
    const { stub } = await closedWhileGreen();
    expect(await track(stub, 7, { state: "closed" })).toBe(true);
    await settle(stub);
    expect(runs()).toEqual(["success"]);
    expect(await stored(stub)).toEqual({ watches: [8], files: [8], refused: [], due: undefined });
  });

  it("a delivery or a resync takes it on too, once there is room", async () => {
    const byDelivery = (stub: Stub) => stub.githubTrack({ ref: refTo(7) }, "default", 2);
    const byResync = (stub: Stub) => stub.githubResync({ repo: refTo(7), pulls: [pullFacts(pullOf(7))], complete: false }, "default", 2);
    for (const again of [byDelivery, byResync]) {
      fake.checkRuns.length = 0;
      const { stub } = await closedWhileGreen();
      await track(stub, 7);
      await settle(stub);
      await again(stub); // the operator raised the limit
      await settle(stub);
      expect(await stored(stub)).toMatchObject({ watches: [7, 8], refused: [], due: undefined });
      expect(runs()).toEqual(["success", "refused", "success"]);
    }
  });

  it("closed while refused: forgotten, also when only a complete list shows it", async () => {
    const { stub } = await closedWhileGreen();
    await track(stub, 7);
    await settle(stub);
    await close(stub, 7);
    expect(await stored(stub)).toMatchObject({ watches: [8], refused: [], due: undefined });

    await track(stub, 7);
    await settle(stub);
    fake.setPull(repo, 7, pullOf(7, { state: "closed" }), fixture("pulls.files"));
    await list(stub, [8], true);
    await settle(stub);
    expect(await stored(stub)).toMatchObject({ watches: [8], refused: [], due: undefined });
    expect(runs().at(-1)).toBe("refused");
  });

  it("a watched pull request on the same commit cannot turn it green, and gets its own answer back when the refused one closes", async () => {
    const { b, stub } = await setup({ frozen: true });
    const same = { head: { ref: "x", sha: HEAD_SHA }, changed_files: 1 };
    fake.setPull(repo, 8, pullOf(8, same), [{ filename: "assets/logo.svg", status: "added" }]);
    await track(stub, 8, same);
    await settle(stub);
    await track(stub, 7);
    await settle(stub);
    expect(runs()).toEqual(["success", "refused"]);
    const held = await claim(b.token, "path:assets/");
    await settle(stub);
    await rest("release", b.token, { leaseId: held.lease.id });
    await settle(stub);
    expect(runs()).toEqual(["success", "refused", "failure", "success", "refused"]);
    await close(stub, 7);
    await settle(stub);
    expect(runs().at(-1)).toBe("success");
  });

  it("a flood of refused pull requests posts ten at once, then ten a minute, and stores a bounded number of rows", async () => {
    const { stub } = await closedWhileGreen();
    const flood = Array.from({ length: 25 }, (_, i) => 100 + i);
    for (const n of flood) expect(await track(stub, n)).toBe("tenant_limit");
    const told = () => fake.checkRuns.filter((r) => r.body.output.title === NOT_CHECKED).length;
    const calls = fake.calls.length;
    await settle(stub);
    expect(told()).toBe(10);
    expect(fake.calls.length - calls).toBeLessThanOrEqual(13); // and a token for each alarm
    await advance(stub, 60_000);
    await settle(stub);
    expect(told()).toBe(20);
    await advance(stub, 60_000);
    await settle(stub);
    expect(told()).toBe(25);

    // At the most rows: one already told makes room. If none is, nothing more is stored.
    const count = async () => Number((await query(stub, "SELECT COUNT(*) AS n FROM github_refused"))[0].n);
    await query(
      stub,
      `WITH RECURSIVE i(n) AS (SELECT 1000 UNION ALL SELECT n + 1 FROM i WHERE n < ?)
       INSERT INTO github_refused (repo_id, number, refusal, sha, due_at, mark, since) SELECT ?, n, '{}', NULL, 9e15, 'm', 9e15 FROM i`,
      1000 + MAX_REFUSED - (await count()) - 1, repoId,
    );
    expect(await count()).toBe(MAX_REFUSED);
    await track(stub, 7);
    expect(await count()).toBe(MAX_REFUSED);
    expect(await query(stub, "SELECT number FROM github_refused WHERE number IN (7, 100)")).toEqual([{ number: 7 }]);
    await query(stub, "UPDATE github_refused SET due_at = 9e15");
    await track(stub, 9);
    expect(await count()).toBe(MAX_REFUSED);
    await query(stub, "DELETE FROM github_refused");
  });

  it("one GitHub outage costs one refused attempt per alarm, not one per pull request", async () => {
    const { stub } = await closedWhileGreen();
    for (let n = 100; n < 110; n++) await track(stub, n);
    fake.failNext("POST", /access_tokens$/, 503, 100);
    const calls = fake.calls.length;
    await runDurableObjectAlarm(stub);
    expect(fake.calls.length - calls).toBe(1);
    await query(stub, "DELETE FROM github_refused");
  });

  it("an uninstalled App leaves no refused pull request behind", async () => {
    const { stub } = await closedWhileGreen();
    await track(stub, 7);
    expect(await stub.githubForgetInstallation(installationId, undefined, "default")).toBe(1); // the watch of 8
    expect(await stored(stub)).toEqual({ watches: [], files: [], refused: [], due: undefined });
  });

  it("after a restore of the workspace, a refused pull request is told again", async () => {
    const { stub } = await closedWhileGreen();
    await track(stub, 7);
    await settle(stub);
    await runInDurableObject(stub, (i) => (i as any).github.restored());
    await settle(stub);
    expect(runs()).toEqual(["success", "refused", "refused"]);
  });

  describe("the default tenant, which drops the least recently requested watch", () => {
    /** 7 is watched and green, and older than the watches that fill every other place. */
    async function full() {
      const { b, stub } = await setup({ frozen: true });
      fake.setPull(repo, 7, pullOf(7), fixture("pulls.files"));
      serveOther();
      await stub.githubTrack({ ref: refTo(7), facts: pullFacts(pullOf(7)) });
      await settle(stub);
      expect(runs()).toEqual(["success"]);
      await query(
        stub,
        `WITH RECURSIVE i(n) AS (SELECT 1000 UNION ALL SELECT n + 1 FROM i WHERE n < ?)
         INSERT INTO github_pulls (repo_id, number, watch, due_at, mark, updated_at) SELECT ?, n, json_object('ref', json(?), 'force', json('false'), 'failures', 0), NULL, 1, 9e15 FROM i`,
        1000 + MAX_WATCHES - 2, repoId, JSON.stringify(refTo(1000)),
      );
      return { b, stub, empty: () => query(stub, "DELETE FROM github_pulls WHERE number >= 1000") };
    }

    it("a pull request dropped to make room does not keep its green check, and a re-run watches it again", async () => {
      const { b, stub, empty } = await full();
      expect(await stub.githubTrack({ ref: refTo(8), facts: pullFacts(pullOf(8, { changed_files: 1 })) })).toBe(true); // 7 makes room
      await claim(b.token, "path:src/api/client.ts");
      await settle(stub);
      expect(runs(8)).toEqual(["success"]);
      expect(runs()).toEqual(["success", "refused"]);
      expect(fake.runsFor(HEAD_SHA).at(-1)!.body.output.summary).toContain("in the place of the one updated least recently");
      expect(await stored(stub)).toMatchObject({ files: [8], refused: [7] });

      await query(stub, "UPDATE github_pulls SET updated_at = 1 WHERE number = 1000"); // the next to go
      expect(await stub.githubTrack({ ref: refTo(7) })).toBe(true);
      await settle(stub);
      expect(runs()).toEqual(["success", "refused", "failure"]); // a normal check: the lease blocks it
      expect((await stored(stub)).refused).toEqual([1000]);
      await empty();
    });

    it("a pull request a resync leaves out does not keep one either", async () => {
      const { stub, empty } = await full();
      await query(stub, "DELETE FROM github_pulls WHERE number = 7"); // as before this fix: dropped, and still green
      await query(stub, "INSERT INTO github_pulls (repo_id, number, watch, due_at, mark, updated_at) SELECT repo_id, 5000, watch, due_at, mark, updated_at FROM github_pulls WHERE number = 1000");
      const { number: _, ...listed } = refTo(7);
      expect(await stub.githubResync({ repo: listed, pulls: [pullFacts(pullOf(7))], complete: false })).toMatchObject({ skipped: 1 });
      await settle(stub);
      expect(runs()).toEqual(["success", "refused"]);
      await empty();
    });
  });
});
