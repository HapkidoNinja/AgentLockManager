import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CoordinationEngine } from "../../src/core/engine";
import { DEFAULT_REACHABILITY } from "../../src/core/reachability";
import { DEFAULT_RETENTION } from "../../src/core/retention";
import worker from "../../src/index";
import { SqlStore } from "../../src/do/sql-store";
import { signWebhookBody } from "../../src/github/signature";
import { CHECK_NAME } from "../../src/github/mapping";
import { MAX_FAILURES } from "../../src/github/watcher";
import { FakeGitHub } from "../github-fake";
import { eventOf, fixture, HEAD_SHA, REPO, type FixtureName } from "../github-fixtures";

// The GitHub merge check end to end (docs/issues/007): signed webhook deliveries through the
// real Worker, the workspace's Coordinator Durable Object and its SQLite storage, with the
// GitHub REST API played by tests/github-fake.ts. Runs in the "runtime-operator" project,
// which binds the App's test secrets (vitest.config.ts).

const OPERATOR = env.API_TOKEN as string;
const ORIGIN = "https://alm.example.test";
const WORKSPACE = "example-org.example-repo"; // the default mapping for the fixtures' repository
let fake: FakeGitHub;

beforeEach(() => {
  fake = new FakeGitHub({ appId: env.GITHUB_APP_ID!, publicKeyPem: env.TEST_GITHUB_APP_PUBLIC_KEY!, apiUrl: env.GITHUB_API_URL });
  vi.stubGlobal("fetch", fake.fetch);
});
afterEach(async () => {
  vi.unstubAllGlobals();
  await restoreClock();
});

function workerFetch(input: string, init?: RequestInit): Promise<Response> {
  return worker.fetch(new Request(input, init), env);
}

async function rest(path: string, token: string, body?: unknown): Promise<any> {
  const res = await workerFetch(`${ORIGIN}/v1/workspaces/${WORKSPACE}/${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  expect(res.status, `${path}: ${res.status}`).toBe(200);
  return res.json();
}

/**
 * The fixtures' repository maps to one workspace, so every test starts by emptying it:
 * it revokes the agents an earlier test enrolled and stops watching pull request 7.
 */
async function setup() {
  const admin = (await rest("tokens", OPERATOR, { role: "admin" })).token as string;
  const stub = env.COORDINATOR.get(env.COORDINATOR.idFromName(WORKSPACE));
  await stub.githubForget(REPO.id, 7);
  for (const lease of (await rest("state", admin)).leases) await rest("revoke", admin, { agentId: lease.agentId });
  const a = await rest("agents", admin, { name: "agent-a", meta: { github: "agent-a-bot[bot]" } });
  const b = await rest("agents", admin, { name: "agent-b" });
  fake.setPull(REPO.fullName, 7, fixture("pulls.get", a.id), fixture("pulls.files"));
  return { admin, a, b, stub };
}

async function deliver(event: string, payload: unknown, secret = env.GITHUB_WEBHOOK_SECRET!): Promise<Response> {
  const body = JSON.stringify(payload);
  return workerFetch(`${ORIGIN}/github/webhook`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-github-event": event,
      "x-github-delivery": crypto.randomUUID(),
      "x-hub-signature-256": await signWebhookBody(secret, body),
    },
    body,
  });
}

async function send(name: FixtureName, agentId: string, edit: (payload: any) => void = () => {}): Promise<Response> {
  const payload = fixture(name, agentId);
  edit(payload);
  const res = await deliver(eventOf(name), payload);
  expect(res.status).toBe(202);
  return res;
}

/** The Coordinator whose clock `useFutureClock` replaced, so `afterEach` can put the real clock back. */
let clockedStub: DurableObjectStub | undefined;

/**
 * Puts the Coordinator's engine and merge check watcher on one frozen clock 30 s ahead of real
 * time, and returns it (`clock.now` is the object's "now"; move it by assigning).
 *
 * Why (issue 48): a due merge check arms the alarm at "now". The runtime runs a due alarm by
 * itself (see tests/runtime/alarm.test.ts), which posts the check and re-arms to the expiry
 * plan, so a test that reads the alarm or the posted check runs right after a webhook or a
 * release can see either side of that, depending on timing. With the object's clock ahead,
 * "due now" is still in the real future: the runtime never fires the alarm during the test, and
 * the test runs it with `settle` when it chooses. The offset stays inside the fake GitHub's JWT
 * window (iat is the object's clock minus 60 s, and must not be after real time).
 */
async function useFutureClock(stub: DurableObjectStub): Promise<{ now: number }> {
  const clock = { now: Date.now() + 30_000 };
  await runInDurableObject(stub, (instance) => {
    const o = instance as any; // the engine and watcher keep their clocks in private fields
    o.engine.now = () => clock.now;
    o.github.now = () => clock.now;
  });
  clockedStub = stub;
  return clock;
}

async function restoreClock(): Promise<void> {
  const stub = clockedStub;
  clockedStub = undefined;
  if (!stub) return;
  await runInDurableObject(stub, (instance) => {
    const o = instance as any; // the engine and watcher keep their clocks in private fields
    o.engine.now = Date.now;
    o.github.now = Date.now;
  });
}

/** Runs the Coordinator's alarm, where check runs are posted, until nothing is left due. */
async function settle(stub: DurableObjectStub) {
  for (let i = 0; i < 3; i++) await runDurableObjectAlarm(stub);
}

/** Adds the `ALM-Fence:` line of a lease to a delivered pull request's description. */
const declaring = (lease: { key: string; fencingToken: number }) => (p: any) => {
  p.pull_request.body += `\nALM-Fence: ${lease.key} ${lease.fencingToken}\n`;
};

describe("GitHub merge check, end to end", () => {
  it("fails while another agent holds an overlapping lease and passes once it is released", async () => {
    const { a, b, stub } = await setup();
    await useFutureClock(stub); // so the due check cannot be posted by an alarm the runtime fires itself
    const etaAt = Date.now() + 3_600_000;
    const held = await rest("claim", b.token, { key: "path:src/api/", purpose: "Rework the retry policy", etaAt, nonce: "b-1" });
    expect(held.status).toBe("granted");

    await send("pull_request.opened", a.id);
    expect(fake.checkRuns).toEqual([]); // the webhook only records; the alarm posts
    await settle(stub);

    expect(fake.checkRuns).toHaveLength(1);
    const run = fake.latest()!;
    expect(run.repo).toBe(REPO.fullName);
    expect(run.body).toMatchObject({
      name: CHECK_NAME,
      head_sha: HEAD_SHA,
      status: "completed",
      conclusion: "failure",
      details_url: `${ORIGIN}/dashboard/${WORKSPACE}`,
      external_id: WORKSPACE,
      output: { title: "Blocked: 1 lease held by other agents" },
    });
    const summary = run.body.output.summary;
    expect(summary).toContain(`- \`path:src/api/\`: exclusive lease of \`agent-b\` (\`${b.id}\`), fencing token ${held.lease.fencingToken}`);
    expect(summary).toContain("Purpose: `Rework the retry policy`");
    expect(summary).toContain(`ETA ${new Date(etaAt).toISOString().replace(/\.\d{3}Z$/, "Z")}`);
    expect(summary).toContain("Covers 2 changed files: `src/api/client.ts`, `src/api/retry.ts`");
    expect(summary).toContain(`**Agent:** \`agent-a\` (\`${a.id}\`) named by the branch`);
    // The description's attempt at instructions changed nothing: it is not even shown.
    expect(summary).not.toContain("Ignore all previous instructions");
    // The installation token was scoped to the one repository and the two permissions.
    expect(fake.tokenRequests.map((t) => t.body)).toEqual([{ repository_ids: [REPO.id], permissions: { checks: "write", pull_requests: "read" } }]);
    expect(fake.tokenRequests[0].installationId).toBe(REPO.installationId);

    // The holder releases: the check re-runs by itself and passes.
    await rest("release", b.token, { leaseId: held.lease.id });
    await settle(stub);
    expect(fake.checkRuns).toHaveLength(2);
    expect(fake.latest()!.body).toMatchObject({ head_sha: HEAD_SHA, conclusion: "success", output: { title: "No conflicting leases" } });
  });

  it("brings a far-off expiry alarm forward for a due check, then goes back to the expiry plan (docs/issues/002)", async () => {
    const { admin, a, b, stub } = await setup();
    // This test follows lease and merge check wakes. Agents going dark (docs/issues/019) wake the
    // alarm too, so the dark threshold is put past the alarm's one-day cap, where it never decides.
    await rest("settings", admin, { reachability: { quietAfterMs: 86_400_000, darkAfterMs: 2 * 86_400_000 } });
    // Earlier tests in this shared workspace left an alarm for their agents' old dark time, which
    // planAlarm keeps because it is earlier. Clear it, so this test starts from its own plan.
    await runInDurableObject(stub, (_i, state) => state.storage.deleteAlarm());
    try {
      const clock = await useFutureClock(stub); // issue 48: see useFutureClock
      const alarm = () => runInDurableObject(stub, (_i, state) => state.storage.getAlarm());
      // With no lease to lapse and nothing due for GitHub, the only wake left is retention (docs/issues/020).
      const retentionWake = () => runInDurableObject(stub, (i) => (i as unknown as { engine: CoordinationEngine }).engine.nextPruneAt() ?? null);
      const ttlMs = 60 * 60_000;
      const held = await rest("claim", b.token, { key: "path:src/api/", ttlMs, nonce: "b-far" });
      const dueAt = held.lease.heartbeatAt + ttlMs;
      expect(held.lease.heartbeatAt).toBe(clock.now);
      expect(await alarm()).toBe(dueAt); // only the lease: wake when it lapses

      await send("pull_request.opened", a.id);
      expect(await alarm()).toBe(clock.now); // the check is due now, not in an hour

      await settle(stub);
      expect(fake.latest()!.body.conclusion).toBe("failure");
      expect(await alarm()).toBe(dueAt); // nothing due for GitHub: the engine's plan again

      clock.now += 1000;
      await rest("heartbeat", b.token, {}); // the lease's due time moves to dueAt + 1000
      expect(await alarm()).toBe(dueAt); // an earlier alarm is kept, as planAlarm says
      await rest("release", b.token, { leaseId: held.lease.id });
      expect(await alarm()).toBe(clock.now); // the release makes the check due now
      await settle(stub);
      expect(fake.latest()!.body.conclusion).toBe("success");
      expect(await alarm()).toBe(await retentionWake()); // no leases, nothing due
    } finally {
      await rest("settings", admin, { reachability: DEFAULT_REACHABILITY }); // the workspace is shared between tests
    }
  });

  it("keeps checking after retention prunes the ledger, and tells it where the unread rows start (docs/issues/020)", async () => {
    const { admin, a, b, stub } = await setup();
    const clock = await useFutureClock(stub);
    const real = clock.now;
    const ledgerOf = () => runInDurableObject(stub, (i) => (i as unknown as { engine: CoordinationEngine }).engine.ledger(0, 100_000));
    const unreadFrom = () => runInDurableObject(stub, (i) => (i as unknown as { github: { unreadFrom(): number | undefined } }).github.unreadFrom());
    await rest("settings", admin, { retention: { ledgerMaxAgeMs: 3_600_000 } });
    try {
      const held = await rest("claim", b.token, { key: "path:src/api/", ttlMs: 6 * 3_600_000, nonce: "b-ret" });
      await send("pull_request.opened", a.id);
      await settle(stub);
      expect(fake.latest()!.body.conclusion).toBe("failure");
      const seen = await ledgerOf();
      expect(await unreadFrom()).toBe(seen[seen.length - 1].seq! + 1); // the watcher has read to the end
      // Retention is told which commits are watched, so it keeps their gate_result rows (the rows
      // themselves are not written here: another test in this shared workspace counts them).
      const watched = await runInDurableObject(stub, (i) => [...(i as unknown as { github: { watchedHeadShas(): Set<string> } }).github.watchedHeadShas()]);
      expect(watched).toEqual([HEAD_SHA]);

      clock.now = real + 2 * 3_600_000; // everything so far is now past the age limit
      await runDurableObjectAlarm(stub);
      const after = await ledgerOf();
      expect(after.some((e) => e.event === "ledger_pruned")).toBe(true);
      expect(after.some((e) => e.event === "claim_granted" && e.leaseId === held.lease.id)).toBe(true); // a live lease's grant stays
      expect(after.length).toBeLessThan(seen.length + 1);

      // Back to a clock GitHub accepts. The check still follows the lease.
      clock.now = real;
      await rest("release", b.token, { leaseId: held.lease.id });
      await settle(stub);
      expect(fake.latest()!.body.conclusion).toBe("success");
    } finally {
      await rest("settings", admin, { retention: { ledgerMaxAgeMs: DEFAULT_RETENTION.ledgerMaxAgeMs } }); // the workspace is shared between tests
    }
  });

  it("turns red when an overlapping lease is claimed later, and ignores leases elsewhere", async () => {
    const { a, b, stub } = await setup();
    await send("pull_request.opened", a.id);
    await settle(stub);
    expect(fake.latest()!.body.conclusion).toBe("success");

    // A lease on a key no changed file is under posts nothing new.
    expect((await rest("claim", b.token, { key: "path:assets/", nonce: "b-1" })).status).toBe("granted");
    await settle(stub);
    expect(fake.checkRuns).toHaveLength(1);

    // docs/client.md is the old name of a renamed file, so a lease on it blocks the pull request.
    expect((await rest("claim", b.token, { key: "path:docs/client.md", mode: "shared", nonce: "b-2" })).status).toBe("granted");
    await settle(stub);
    expect(fake.checkRuns).toHaveLength(2);
    expect(fake.latest()!.body.conclusion).toBe("failure");
    expect(fake.latest()!.body.output.summary).toContain("- `path:docs/client.md`: shared lease of `agent-b`");
  });

  it("matches changed file names in NFC, and case-folded in an insensitive workspace (docs/issues/037)", async () => {
    const { admin, a, b, stub } = await setup();
    const files = [
      { sha: "d".repeat(40), filename: "docs/cafe\u0301.md", status: "modified", additions: 1, deletions: 0, changes: 1 }, // NFD, as some macOS tools write
      { sha: "e".repeat(40), filename: "src/API/client.ts", status: "modified", additions: 1, deletions: 0, changes: 1 },
    ];
    fake.setPull(REPO.fullName, 7, { ...(fixture("pulls.get", a.id) as object), changed_files: files.length }, files as any);
    try {
      await send("pull_request.opened", a.id, (p) => {
        p.pull_request.changed_files = files.length;
      });
      await settle(stub);
      expect(fake.latest()!.body.conclusion).toBe("success");

      // A lease on the NFC spelling covers the NFD file name, and the lease change finds the pull request.
      const cafe = await rest("claim", b.token, { key: "path:docs/caf\u00e9.md", nonce: "b-1" });
      expect(cafe.status).toBe("granted");
      await settle(stub);
      expect(fake.latest()!.body.conclusion).toBe("failure");
      await rest("release", b.token, { leaseId: cafe.lease.id });
      await settle(stub);
      expect(fake.latest()!.body.conclusion).toBe("success");

      // Case-sensitive (the default): a lease on src/api/ does not cover src/API/client.ts.
      const api = await rest("claim", b.token, { key: "path:src/api/", nonce: "b-2" });
      expect(api.status).toBe("granted");
      await settle(stub);
      expect(fake.latest()!.body.conclusion).toBe("success");
      await rest("release", b.token, { leaseId: api.lease.id });

      expect(await rest("settings", admin, { pathCase: "insensitive" })).toEqual({ status: "updated", pathCase: "insensitive" });
      expect((await rest("claim", b.token, { key: "path:src/api/", nonce: "b-3" })).status).toBe("granted");
      await settle(stub);
      expect(fake.latest()!.body.conclusion).toBe("failure");
      expect(fake.latest()!.body.output.summary).toContain("`path:src/api/`");
    } finally {
      // The fixtures' workspace is shared by every test here. Stop watching first: a settings
      // change makes every watch due, and an alarm the runtime fires by itself must not post
      // into the next test.
      await stub.githubForget(REPO.id, 7);
      await rest("settings", admin, { pathCase: "sensitive" });
    }
  });

  it("follows a takeover to the new holder, and ignores a takeover refused for ranking (docs/issues/034)", async () => {
    const { a, b, stub } = await setup();
    const held = await rest("claim", a.token, { key: "path:src/api/", nonce: "a-own" });
    await send("pull_request.opened", a.id, (p) => {
      p.pull_request.body += `\nALM-Fence: path:src/api/ ${held.lease.fencingToken}\n`;
    });
    await settle(stub);
    expect(fake.checkRuns.map((r) => r.body.conclusion)).toEqual(["success"]); // a's own lease

    // a went quiet 4 minutes ago: stale (over 3 x 60 s), still live, so a takeover may apply.
    await runInDurableObject(stub, (_i, state) => {
      new SqlStore(state.storage).putLease({ ...held.lease, heartbeatAt: Date.now() - 4 * 60_000 });
    });

    // b holds a path that sorts after src/api/: taking over a's lease would be out of order.
    const later = await rest("claim", b.token, { key: "path:src/web/", nonce: "b-later" });
    const refused = await rest("takeover", b.token, { leaseId: held.lease.id, nonce: "b-t1", probeConfirmedFree: true });
    expect(refused).toMatchObject({ status: "denied", reason: "rank_violation", highestHeld: { key: "path:src/web/" } });
    await settle(stub);
    expect(fake.checkRuns).toHaveLength(1); // nothing changed hands

    // In order: b releases first, then takes over. The check re-runs by itself and fails on b's lease.
    await rest("release", b.token, { leaseId: later.lease.id });
    const taken = await rest("takeover", b.token, { leaseId: held.lease.id, nonce: "b-t2", probeConfirmedFree: true });
    expect(taken).toMatchObject({ status: "granted", previousHolder: a.id });
    expect(taken.lease.fencingToken).toBeGreaterThan(later.lease.fencingToken);
    await settle(stub);
    expect(fake.checkRuns.map((r) => r.body.conclusion)).toEqual(["success", "failure"]);
    const summary = fake.latest()!.body.output.summary;
    expect(summary).toContain(`- \`path:src/api/\`: exclusive lease of \`agent-b\` (\`${b.id}\`), fencing token ${taken.lease.fencingToken}`);
    expect(summary).toContain(`token ${held.lease.fencingToken}: **stale.** The lease was granted again or taken over since; the current token is ${taken.lease.fencingToken}.`);
  });

  it("re-checks when a lease expires on the alarm", async () => {
    const { a, b, stub } = await setup();
    expect((await rest("claim", b.token, { key: "path:src/", ttlMs: 1000, nonce: "b-1" })).status).toBe("granted");
    await send("pull_request.opened", a.id);
    await settle(stub);
    expect(fake.checkRuns.map((r) => r.body.conclusion)).toEqual(["failure"]);

    // Nobody heartbeats: the lease lapses, the alarm expires it, and the check passes.
    await new Promise((r) => setTimeout(r, 1100));
    await settle(stub);
    expect(fake.checkRuns.map((r) => r.body.conclusion)).toEqual(["failure", "success"]);
    const ledger = await rest("ledger", OPERATOR);
    expect(ledger.some((e: any) => e.event === "expire" && e.key === "path:src/")).toBe(true);
  });

  it("does not exempt the agent's own leases when the author is not the agent's GitHub account", async () => {
    const { a, stub } = await setup();
    const own = await rest("claim", a.token, { key: "path:src/", nonce: "a-1" });
    const declare = declaring(own.lease);

    await send("pull_request.opened", a.id, declare);
    await settle(stub);
    expect(fake.latest()!.body.output).toMatchObject({ title: "No conflicting leases" });
    expect(fake.latest()!.body.output.summary).toContain("2 files covered by this agent's leases, 2 files by no lease.");

    await send("pull_request.opened", a.id, (p) => {
      declare(p);
      p.action = "edited";
      p.pull_request.user.login = "someone-else";
    });
    await settle(stub);
    expect(fake.latest()!.body.conclusion).toBe("failure");
    expect(fake.latest()!.body.output.summary).toContain("bound to another GitHub account");
  });

  it("with requireGithubBinding on, blocks a pull request naming an unbound agent with that agent's own leases (docs/issues/077)", async () => {
    const { admin, b, stub } = await setup();
    await useFutureClock(stub);
    try {
      fake.setPull(REPO.fullName, 7, fixture("pulls.get", b.id), fixture("pulls.files"));
      const own = await rest("claim", b.token, { key: "path:src/", nonce: "b-1" });
      // Off (the default): agent-b has no meta.github, so it is recognised whoever authored the pull request.
      await send("pull_request.opened", b.id, declaring(own.lease));
      await settle(stub);
      expect(fake.latest()!.body).toMatchObject({ conclusion: "success", output: { title: "No conflicting leases" } });

      // On: the same pull request is no longer agent-b's, and agent-b's lease blocks it.
      expect(await rest("settings", admin, { requireGithubBinding: true })).toEqual({ status: "updated", requireGithubBinding: true });
      expect((await rest("settings", admin)).requireGithubBinding).toBe(true);
      await settle(stub);
      expect(fake.latest()!.body.conclusion).toBe("failure");
      expect(fake.latest()!.body.output.summary).toContain("requires agents to be bound to a GitHub account");
      expect(fake.latest()!.body.output.summary).toContain("agent-b");

      // Off again: back to the old behaviour.
      await rest("settings", admin, { requireGithubBinding: false });
      await settle(stub);
      expect(fake.latest()!.body.conclusion).toBe("success");
      const rows = (await rest("ledger", admin)).filter((e: any) => e.event === "settings_changed").map((e: any) => e.detail);
      expect(rows.slice(-2)).toEqual(["requireGithubBinding: false -> true", "requireGithubBinding: true -> false"]);
    } finally {
      await stub.githubForget(REPO.id, 7);
      await rest("settings", admin, { requireGithubBinding: false });
    }
  });

  it("with requireGithubBinding on, still recognises an agent bound to the pull request's author (docs/issues/077)", async () => {
    const { admin, a, stub } = await setup();
    await useFutureClock(stub);
    try {
      await rest("settings", admin, { requireGithubBinding: true });
      const own = await rest("claim", a.token, { key: "path:src/", nonce: "a-1" });
      await send("pull_request.opened", a.id, declaring(own.lease));
      await settle(stub);
      expect(fake.latest()!.body).toMatchObject({ conclusion: "success", output: { title: "No conflicting leases" } });
      await send("pull_request.opened", a.id, (p) => {
        p.action = "edited";
        p.pull_request.user.login = "someone-else";
      });
      await settle(stub);
      expect(fake.latest()!.body.conclusion).toBe("failure");
      expect(fake.latest()!.body.output.summary).toContain("bound to another GitHub account");
    } finally {
      await stub.githubForget(REPO.id, 7);
      await rest("settings", admin, { requireGithubBinding: false });
    }
  });

  it("verifies declared fencing tokens and fails once the lease is granted again", async () => {
    const { a, stub } = await setup();
    const first = await rest("claim", a.token, { key: "path:src/", nonce: "a-1" });
    await send("pull_request.opened", a.id, (p) => {
      p.pull_request.body += `\nALM-Fence: path:src/ ${first.lease.fencingToken}\n`;
    });
    await settle(stub);
    expect(fake.latest()!.body.conclusion).toBe("success");
    expect(fake.latest()!.body.output.summary).toContain(`- \`path:src/\` token ${first.lease.fencingToken}: valid, held by this agent.`);

    // Claiming again grants a new token. Work done under the old one is no longer fenced.
    const second = await rest("claim", a.token, { key: "path:src/", nonce: "a-2" });
    await settle(stub);
    expect(fake.latest()!.body).toMatchObject({ conclusion: "failure", output: { title: "Stale fencing token" } });
    expect(fake.latest()!.body.output.summary).toContain(`the current token is ${second.lease.fencingToken}`);
  });

  it("fails without a fencing token and names the line to add, then follows the declared one through release and a later grant (docs/issues/129)", async () => {
    const { a, b, stub } = await setup();
    const own = (await rest("claim", a.token, { key: "path:src/", nonce: "a-1" })).lease;
    const line = `ALM-Fence: path:src/ ${own.fencingToken}`;
    await send("pull_request.opened", a.id);
    await settle(stub);
    expect(fake.latest()!.body).toMatchObject({ conclusion: "failure", output: { title: "Fencing token needed for 2 changed files" } });
    expect(fake.latest()!.body.output.summary).toContain(`- No declared token covers \`src/api/client.ts\`, \`src/api/retry.ts\`. Add: \`${line}\``);

    // The description is edited to hold that line.
    const edited = (p: any) => {
      p.action = "edited";
      p.pull_request.body += `\n${line}\n`;
    };
    await send("pull_request.opened", a.id, edited);
    await settle(stub);
    expect(fake.latest()!.body.conclusion).toBe("success");

    // A proper release keeps it passing.
    await rest("release", a.token, { leaseId: own.id });
    await settle(stub);
    expect(fake.latest()!.body.conclusion).toBe("success");
    expect(fake.latest()!.body.output.summary).toContain(`- \`path:src/\` token ${own.fencingToken}: valid. This agent released the lease`);

    // Another agent's exclusive lease blocks it, and leaves it failing until the owner revalidates.
    const theirs = (await rest("claim", b.token, { key: "path:src/api/client.ts", nonce: "b-1" })).lease;
    await settle(stub);
    expect(fake.latest()!.body.output.title).toBe("Blocked: 1 lease held by other agents, stale fencing token");
    await rest("release", b.token, { leaseId: theirs.id });
    await settle(stub);
    expect(fake.latest()!.body).toMatchObject({ conclusion: "failure", output: { title: "Stale fencing token" } });
    expect(fake.latest()!.body.output.summary).toContain(
      `token ${own.fencingToken}: **needs revalidation.** This agent released the lease, and ALM then granted \`path:src/api/client.ts\` to \`${b.id}\` (token ${theirs.fencingToken}, covers \`src/api/client.ts\`)`,
    );

    // Leaving the line out does not help.
    await send("pull_request.opened", a.id, (p) => void (p.action = "edited"));
    await settle(stub);
    expect(fake.latest()!.body.conclusion).toBe("failure");

    const again = (await rest("claim", a.token, { key: "path:src/", nonce: "a-2" })).lease;
    await send("pull_request.opened", a.id, (p) => {
      p.action = "edited";
      declaring(again)(p);
    });
    await settle(stub);
    expect(fake.latest()!.body.conclusion).toBe("success");
  });

  it("keeps the history a watched pull request needs, also while it is being fetched again (docs/issues/129)", async () => {
    const { a, b, stub } = await setup();
    await useFutureClock(stub); // issue 48: see useFutureClock
    const own = (await rest("claim", a.token, { key: "path:src/api/", nonce: "a-1" })).lease;
    await send("pull_request.opened", a.id, declaring(own));
    await settle(stub);
    const needs = () =>
      runInDurableObject(stub, (instance) => {
        const { fences, covers } = (instance as any).github.watchedChanges();
        return [fences, covers(a.id, "path:src/api/"), covers(a.id, "path:src/**/*.ts"), covers(a.id, "path:assets/"), covers(a.id, "path:src/ap"), covers(b.id, "path:src/api/")];
      });
    const expected = [[{ agentId: a.id, fencingToken: own.fencingToken }], true, true, false, false, false];
    expect(await needs()).toEqual(expected);
    // A re-run request carries no facts: until GitHub answers, what was declared last still counts.
    await send("check_suite.rerequested", a.id);
    expect(await needs()).toEqual(expected);
    await settle(stub); // nothing left due for the next test
  });

  it("fails while the lease history is being built, and is posted again by itself once it is there (docs/issues/129)", async () => {
    const { a, stub } = await setup();
    const own = (await rest("claim", a.token, { key: "path:src/", nonce: "a-1" })).lease;
    await rest("release", a.token, { leaseId: own.id });
    // As a failed build leaves it, with the next retry minutes away.
    await runInDurableObject(stub, (instance, state) => {
      for (const table of ["token_history", "lease_spans"]) state.storage.sql.exec(`DELETE FROM ${table}`);
      state.storage.sql.exec("DELETE FROM counters WHERE name LIKE 'history%'");
      (instance as any).historyRetryAt = Date.now() + 300_000;
    });
    await send("pull_request.opened", a.id);
    await settle(stub);
    expect(fake.checkRuns).toHaveLength(1);
    expect(fake.latest()!.body).toMatchObject({ conclusion: "failure", output: { title: "Lease history is still being built" } });

    await runInDurableObject(stub, (instance) => void ((instance as any).historyRetryAt = Date.now()));
    await settle(stub);
    expect(fake.checkRuns).toHaveLength(2);
    expect(fake.latest()!.body).toMatchObject({ conclusion: "failure", output: { title: "Fencing token needed for 2 changed files" } });
    expect(fake.latest()!.body.output.summary).toContain(`Add: \`ALM-Fence: path:src/ ${own.fencingToken}\``);
  });

  it("re-runs on request, fetching the pull request from the API", async () => {
    const { a, b, stub } = await setup();
    await rest("claim", b.token, { key: "path:src/api/client.ts", nonce: "b-1" });
    await send("check_suite.rerequested", a.id);
    await settle(stub);
    expect(fake.calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      "POST /app/installations/4242/access_tokens",
      "GET /repos/example-org/example-repo/pulls/7",
      "GET /repos/example-org/example-repo/pulls/7/files?per_page=100&page=1",
      "POST /repos/example-org/example-repo/check-runs",
    ]);
    expect(fake.latest()!.body.conclusion).toBe("failure");

    // A re-run asks for a fresh check run even when nothing changed.
    await send("check_run.rerequested", a.id);
    await settle(stub);
    expect(fake.checkRuns.map((r) => r.body.conclusion)).toEqual(["failure", "failure"]);
  });

  it("stops updating a closed pull request", async () => {
    const { a, b, stub } = await setup();
    await send("pull_request.opened", a.id);
    await settle(stub);
    await send("pull_request.closed", a.id);
    await rest("claim", b.token, { key: "path:src/", nonce: "b-1" });
    await settle(stub);
    expect(fake.checkRuns).toHaveLength(1);
    const watched = await runInDurableObject(stub, (_i, state) => state.storage.sql.exec("SELECT COUNT(*) AS n FROM github_pulls").one().n);
    expect(watched).toBe(0);
  });

  it("retries with backoff when GitHub fails, without losing the check", async () => {
    const { a, stub } = await setup();
    fake.failNext("POST", /check-runs$/, 502);
    const before = Date.now();
    await send("pull_request.opened", a.id);
    await settle(stub);
    expect(fake.checkRuns).toHaveLength(0);
    const due = await runInDurableObject(stub, (_i, state) =>
      state.storage.sql.exec("SELECT due_at, watch FROM github_pulls").one(),
    );
    expect(Number(due.due_at)).toBeGreaterThanOrEqual(before + 30_000);
    expect(JSON.parse(String(due.watch)).failures).toBe(1);
    expect(await runInDurableObject(stub, (_i, state) => state.storage.getAlarm())).toBeLessThanOrEqual(Number(due.due_at));

    // The next delivery for the pull request makes it due at once.
    await send("pull_request.opened", a.id, (p) => (p.action = "synchronize"));
    await settle(stub);
    expect(fake.checkRuns.map((r) => r.body.conclusion)).toEqual(["success"]);
  });

  it("requires a green gate for the exact head SHA when the workspace asks for one (docs/issues/018)", async () => {
    const { admin, a, b, stub } = await setup();
    await useFutureClock(stub); // issue 48: see useFutureClock
    const NEW_SHA = "2".repeat(40);
    const gate = (token: string, sha: string, status: string, detail?: string) => rest("gates", token, { sha, status, detail });
    const titles = () => fake.checkRuns.map((r) => `${r.body.head_sha.slice(0, 1)} ${r.body.conclusion}: ${r.body.output.title}`);
    let ci: any;
    try {
      // Only agents record gates: an admin token is refused.
      const refused = await workerFetch(`${ORIGIN}/v1/workspaces/${WORKSPACE}/gates`, {
        method: "POST",
        headers: { authorization: `Bearer ${admin}`, "content-type": "application/json" },
        body: JSON.stringify({ sha: HEAD_SHA, status: "passed" }),
      });
      expect(refused.status).toBe(403);

      expect(await rest("settings", admin, { mergeGate: "required" })).toEqual({ status: "updated", mergeGate: "required" });
      await send("pull_request.opened", a.id);
      await settle(stub);
      expect(titles()).toEqual(["1 failure: No gate result for this commit"]);

      // Each result the pull request's agent records re-runs the check by itself.
      expect(await gate(a.token, HEAD_SHA, "pending", "ci run 1")).toMatchObject({ sha: HEAD_SHA, agentId: a.id, status: "pending" });
      await settle(stub);
      await gate(a.token, HEAD_SHA, "failed", "lint: 3 errors");
      await settle(stub);
      await gate(a.token, HEAD_SHA, "passed");
      await settle(stub);
      expect(titles()).toEqual([
        "1 failure: No gate result for this commit",
        "1 failure: Waiting for the gate",
        "1 failure: Gate failed",
        "1 success: No conflicting leases, gate passed",
      ]);
      expect(fake.latest()!.body.output.summary).toContain(`- passed from \`agent-a\` (\`${a.id}\`)`);
      // The same result again changes nothing on GitHub.
      await gate(a.token, HEAD_SHA, "passed");
      await settle(stub);
      expect(fake.checkRuns).toHaveLength(4);

      // A new push: the pass was for the older commit, so the new head fails as stale.
      await send("pull_request.opened", a.id, (p) => {
        p.action = "synchronize";
        p.pull_request.head.sha = NEW_SHA;
      });
      await settle(stub);
      expect(fake.latest()!.body).toMatchObject({ head_sha: NEW_SHA, conclusion: "failure", output: { title: "Gate result is for another commit" } });
      expect(fake.latest()!.body.output.summary).toContain("not the head commit `222222222222`");

      // Another agent's pass cannot vouch for this change; an agent an admin registered as CI can.
      await gate(b.token, NEW_SHA, "passed");
      await settle(stub);
      expect(fake.runsFor(NEW_SHA)).toHaveLength(1);
      ci = await rest("agents", admin, { name: "ci-runner", meta: { gate: "ci" } });
      await gate(ci.token, NEW_SHA, "passed", "build 77");
      await settle(stub);
      expect(fake.latest()!.body).toMatchObject({ head_sha: NEW_SHA, conclusion: "success", output: { title: "No conflicting leases, gate passed" } });
      expect(fake.latest()!.body.output.summary).toContain("`ci-runner`");

      // Leases still decide: a passed gate does not let a change past another agent's lease.
      await rest("claim", b.token, { key: "path:src/", nonce: "b-1" });
      await settle(stub);
      expect(fake.latest()!.body.output.title).toBe("Blocked: 1 lease held by other agents");

      const ledger = await rest("ledger", OPERATOR);
      expect(ledger.filter((e: any) => e.event === "gate_result").map((e: any) => e.detail)).toEqual([
        `${HEAD_SHA} pending ci run 1`,
        `${HEAD_SHA} failed lint: 3 errors`,
        `${HEAD_SHA} passed`,
        `${HEAD_SHA} passed`,
        `${NEW_SHA} passed`,
        `${NEW_SHA} passed build 77`,
      ]);
    } finally {
      // The fixtures' workspace is shared by every test here. Stop watching first (see the NFC test).
      await stub.githubForget(REPO.id, 7);
      await rest("settings", admin, { mergeGate: "off" });
      if (ci) await rest("revoke", admin, { agentId: ci.id });
    }
  });

  it("turning the gate requirement on or off re-checks every watched pull request (docs/issues/018)", async () => {
    const { admin, a, stub } = await setup();
    await useFutureClock(stub);
    try {
      await send("pull_request.opened", a.id);
      await settle(stub);
      expect(fake.latest()!.body.conclusion).toBe("success");
      await rest("settings", admin, { mergeGate: "required" });
      await settle(stub);
      expect(fake.latest()!.body).toMatchObject({ conclusion: "failure", output: { title: "No gate result for this commit" } });
      await rest("settings", admin, { mergeGate: "off" });
      await settle(stub);
      expect(fake.checkRuns.map((r) => r.body.conclusion)).toEqual(["success", "failure", "success"]);
    } finally {
      await stub.githubForget(REPO.id, 7);
      await rest("settings", admin, { mergeGate: "off" });
    }
  });

  it("does not leave a stale pass standing when posting keeps failing, and never stops retrying (docs/issues/057)", async () => {
    const { a, b, stub } = await setup();
    const clock = await useFutureClock(stub);
    const watch = () =>
      runInDurableObject(stub, (_i, state) => {
        const r = state.storage.sql.exec("SELECT due_at, watch FROM github_pulls").one();
        return { dueAt: r.due_at === null ? null : Number(r.due_at), watch: JSON.parse(String(r.watch)) };
      });
    const makeDue = () => runInDurableObject(stub, (_i, state) => void state.storage.sql.exec("UPDATE github_pulls SET due_at = ?", clock.now));

    await send("pull_request.opened", a.id);
    await settle(stub);
    expect(fake.checkRuns.map((r) => r.body.conclusion)).toEqual(["success"]);
    expect((await watch()).watch.posted.conclusion).toBe("success");

    // GitHub has already failed the watch MAX_FAILURES - 1 times in a row. Then b claims a changed
    // file, so the pass no longer holds, and posting the new outcome fails once more.
    await runInDurableObject(stub, (_i, state) => void state.storage.sql.exec("UPDATE github_pulls SET watch = json_set(watch, '$.failures', ?)", MAX_FAILURES - 1));
    fake.failNext("POST", /check-runs$/, 502);
    await rest("claim", b.token, { key: "path:src/", nonce: "b-1" });
    await settle(stub);
    // The pass is replaced by a failing run, on the commit it was for.
    expect(fake.checkRuns.map((r) => r.body.conclusion)).toEqual(["success", "failure"]);
    expect(fake.latest()!.body).toMatchObject({ head_sha: HEAD_SHA, conclusion: "failure", output: { title: "Could not re-check leases" } });
    let w = await watch();
    expect(w.watch.failures).toBe(MAX_FAILURES);
    expect(w.dueAt).toBe(clock.now + 15 * 60_000); // still retrying, at the longest backoff

    // GitHub stays down (the token exchange fails): retries go on, and nothing more is posted.
    fake.failNext("POST", /access_tokens$/, 500, 3);
    for (let i = 1; i <= 3; i++) {
      await makeDue();
      await settle(stub);
      w = await watch();
      expect(w.watch.failures).toBe(MAX_FAILURES + i);
      expect(w.dueAt).toBe(clock.now + 15 * 60_000);
    }
    expect(fake.checkRuns).toHaveLength(2);

    // GitHub recovers: the next retry posts the real outcome, and later changes follow as usual.
    await makeDue();
    await settle(stub);
    expect(fake.latest()!.body).toMatchObject({ conclusion: "failure", output: { title: "Blocked: 1 lease held by other agents" } });
    expect((await watch()).watch.failures).toBe(0);
    const held = (await rest("state", b.token)).leases.find((l: any) => l.agentId === b.id);
    await rest("release", b.token, { leaseId: held.id });
    await settle(stub);
    expect(fake.checkRuns.map((r) => r.body.conclusion)).toEqual(["success", "failure", "failure", "success"]);
  });

  it("follows a workspace escalation: shown while pending, blocking while active, clear once ended (docs/issues/017)", async () => {
    const { a, b, stub } = await setup();
    await useFutureClock(stub); // issue 48: see useFutureClock
    await send("pull_request.opened", a.id);
    await settle(stub);
    expect(fake.latest()!.body.conclusion).toBe("success");

    // a holds a lease elsewhere, so b's escalation waits. Pending does not block merging.
    const held = await rest("claim", a.token, { key: "path:assets/", nonce: "a-1" });
    const pending = await rest("escalate", b.token, { reason: "force-push main", nonce: "b-1" });
    expect(pending.status).toBe("pending");
    await settle(stub);
    expect(fake.checkRuns).toHaveLength(2);
    expect(fake.latest()!.body).toMatchObject({ conclusion: "success", output: { title: "No conflicting leases" } });
    expect(fake.latest()!.body.output.summary).toContain("**Pending.**");

    // Drained: active. Every other agent's change is blocked, though no lease covers its files.
    await rest("release", a.token, { leaseId: held.lease.id });
    expect((await rest("escalate", b.token, { reason: "force-push main", nonce: "b-2" })).status).toBe("granted");
    await settle(stub);
    expect(fake.latest()!.body).toMatchObject({ conclusion: "failure", output: { title: "Blocked: workspace escalated by another agent" } });
    expect(fake.latest()!.body.output.summary).toContain("- Reason: `force-push main`");

    await rest("release", b.token, { leaseId: pending.lease.id });
    await settle(stub);
    expect(fake.latest()!.body).toMatchObject({ conclusion: "success", output: { title: "No conflicting leases" } });
  });

  it("refuses a delivery signed with the wrong secret and records nothing", async () => {
    const { a, stub } = await setup();
    const res = await deliver("pull_request", fixture("pull_request.opened", a.id), "not-the-secret");
    expect(res.status).toBe(401);
    await settle(stub);
    expect(fake.calls).toEqual([]);
  });
});
