import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { AlmClient, LeaseDeniedError, LeaseLostError, RateLimitedError, pathKey } from "../../src/client/client";
import { RateLimiter } from "../../src/core/limits";
import worker from "../../src/index";

// Runs in the "runtime" Vitest project (workerd, real Durable Object and SQLite, open mode).
// The client talks to the real Worker through its fetch option. Even in open mode an agent
// needs its own token: the client never sends an agent id.

const BASE = "https://example.test";
const workerFetch = (input: string, init?: RequestInit) => worker.fetch(new Request(input, init), env);
const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

let counter = 0;

/** A workspace with a setup client (no token, open mode) and one enrolled agent per name. */
async function setup(...names: string[]) {
  const workspace = `client-ws-${++counter}`;
  const make = (token?: string) => new AlmClient({ baseUrl: BASE, workspace, token, fetch: workerFetch });
  const admin = make();
  await admin.defineResource({ key: "migrations", rank: 10 });
  await admin.defineResource({ key: "db:schema", rank: 20 });
  const agents = [];
  for (const name of names) {
    const a = await admin.registerAgent({ name });
    agents.push({ ...a, client: make(a.token) });
  }
  return { admin, agents };
}

describe("withLease against the real Worker", () => {
  it("holds a lease, heartbeats, hands out increasing fencing tokens, and releases", async () => {
    const { admin, agents } = await setup("a");
    const [a] = agents;

    const first = await a.client.withLease(
      "migrations",
      async ({ lease, fencingToken }) => {
        expect(lease.agentId).toBe(a.id); // identity came from the token
        const before = (await admin.state()).leases[0].heartbeatAt;
        await delay(80); // several 20 ms heartbeats
        const after = (await admin.state()).leases[0].heartbeatAt;
        expect(after).toBeGreaterThan(before);
        return fencingToken;
      },
      { ttlMs: 60_000, purpose: "migrate", heartbeatIntervalMs: 20 },
    );

    expect((await admin.state()).leases).toEqual([]); // released in finally
    const second = await a.client.withLease("migrations", ({ fencingToken }) => fencingToken);
    expect(second).toBeGreaterThan(first);

    const events = (await admin.ledger()).map((e) => e.event);
    expect(events).toContain("claim_granted");
    expect(events).toContain("heartbeat");
    expect(events.filter((e) => e === "release")).toHaveLength(2);
  });

  it("releases when fn throws", async () => {
    const { admin, agents } = await setup("a");
    await expect(
      agents[0].client.withLease("migrations", () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect((await admin.state()).leases).toEqual([]);
  });

  it("refuses a second agent while held, then lets it in after release", async () => {
    const { agents } = await setup("a", "b");
    const [a, b] = agents;
    await a.client.withLease("migrations", async () => {
      const err = await b.client.withLease("migrations", () => "never").catch((e) => e);
      expect(err).toBeInstanceOf(LeaseDeniedError);
      expect(err.result).toMatchObject({ status: "conflict", holders: [{ agentId: a.id }] });
    });
    await expect(b.client.withLease("migrations", () => "mine")).resolves.toBe("mine");
  });

  it("waits for the holder when waitMs is set", async () => {
    const { agents } = await setup("a", "b");
    const [a, b] = agents;
    const holder = a.client.withLease("migrations", () => delay(150));
    await delay(30);
    const waited = await b.client.withLease("migrations", ({ fencingToken }) => fencingToken, { waitMs: 5_000, pollMs: 25 });
    await holder;
    expect(waited).toBeGreaterThan(0);
  });

  it("enforces the ranked order, and the client reports it as a denied lease", async () => {
    const { agents } = await setup("a");
    const [a] = agents;
    await a.client.withLease("db:schema", async () => {
      const err = await a.client.withLease("migrations", () => "never").catch((e) => e);
      expect(err).toBeInstanceOf(LeaseDeniedError);
      expect(err.result.status).toBe("rank_violation");
    });
    // In ascending order, nested leases work.
    await a.client.withLease("migrations", () => a.client.withLease("db:schema", () => {}));
  });

  it("holds path leases that overlap by prefix", async () => {
    const { agents } = await setup("a", "b");
    const [a, b] = agents;
    await a.client.withLease(pathKey("src/api/"), async () => {
      const err = await b.client.withLease(pathKey("src/api/user.ts"), () => "never").catch((e) => e);
      expect(err).toBeInstanceOf(LeaseDeniedError);
      expect(err.result.status).toBe("conflict");
      await expect(b.client.withLease(pathKey("src/web/"), () => "ok")).resolves.toBe("ok");
    });
  });

  it("aborts fn and throws LeaseLostError when the agent is revoked mid-lease", async () => {
    const { admin, agents } = await setup("a");
    const [a] = agents;
    let aborted = false;
    const err = await a.client
      .withLease(
        "migrations",
        async ({ signal }) => {
          signal.addEventListener("abort", () => (aborted = true));
          await admin.revoke({ agentId: a.id });
          await delay(100);
        },
        { heartbeatIntervalMs: 20 },
      )
      .catch((e) => e);
    expect(aborted).toBe(true);
    expect(err).toBeInstanceOf(LeaseLostError);
    expect((await admin.state()).leases).toEqual([]);
  });

  it("returns the same lease for a retried claim with the same nonce", async () => {
    const { agents } = await setup("a");
    const [a] = agents;
    const one = await a.client.claim("migrations", { nonce: "n-1" });
    const two = await a.client.claim("migrations", { nonce: "n-1" });
    expect(one).toEqual(two);
    expect(one.status).toBe("granted");
  });
});

describe("rate limits against the real Worker", () => {
  it("surfaces 429 as RateLimitedError, then waits for Retry-After and claims once with the same nonce", async () => {
    const { admin, agents } = await setup("a");
    const [a] = agents;
    const workspace = `client-ws-${counter}`; // the name setup() just used
    const stub = env.COORDINATOR.get(env.COORDINATOR.idFromName(workspace));
    // Two requests of burst, then one token every 100 ms.
    await runInDurableObject(stub, (instance) => {
      (instance as any).limiter = new RateLimiter({ perToken: { burst: 2, perSecond: 10 }, perWorkspace: { burst: 1000, perSecond: 1000 } });
    });

    const impatient = new AlmClient({ baseUrl: BASE, workspace, token: a.token, fetch: workerFetch, rateLimitRetries: 0 });
    const outcomes = await Promise.allSettled([impatient.state(), impatient.state(), impatient.state(), impatient.state()]);
    const refused = outcomes.filter((o) => o.status === "rejected").map((o) => (o as PromiseRejectedResult).reason);
    expect(refused.length).toBeGreaterThan(0);
    expect(refused[0]).toBeInstanceOf(RateLimitedError);
    expect(refused[0]).toMatchObject({ status: 429, scope: "token" });
    expect(refused[0].retryAfterMs).toBeGreaterThan(0);

    // The default client rides the limit out and the claim is granted exactly once.
    // Four callers wake together and contend for single tokens, so allow more attempts than the default.
    const patient = new AlmClient({ baseUrl: BASE, workspace, token: a.token, fetch: workerFetch, rateLimitRetries: 20 });
    const results = await Promise.all([patient.claim("migrations", { nonce: "rl-1" }), patient.state(), patient.state(), patient.state()]);
    expect((results[0] as any).status).toBe("granted");
    await runInDurableObject(stub, (instance) => {
      (instance as any).limiter = new RateLimiter(); // admin shares the open-mode bucket; stop limiting it
    });
    expect((await admin.state()).leases).toHaveLength(1);
  });
});

describe("fence against the real Worker", () => {
  it("validates a write under a covering lease, then reports not_held and superseded", async () => {
    const { agents } = await setup("a", "b");
    const [a, b] = agents;
    const token = await a.client.withLease(pathKey("src/api/"), async ({ lease, fencingToken }) => {
      expect(await b.client.fence(pathKey("src/api/user.ts"), fencingToken)).toEqual({
        key: "path:src/api/user.ts",
        fencingToken,
        valid: true,
        lease: { id: lease.id, key: "path:src/api/", agentId: a.id, mode: "exclusive", fencingToken },
      });
      expect(await a.client.fence(pathKey("src/"), fencingToken)).toMatchObject({ valid: false, problem: "not_covering", lease: { id: lease.id } });
      return fencingToken;
    });
    expect(await a.client.fence(pathKey("src/api/user.ts"), token)).toEqual({ key: "path:src/api/user.ts", fencingToken: token, valid: false, problem: "not_held" });

    await b.client.withLease(pathKey("src/api/user.ts"), async ({ fencingToken }) => {
      expect(await a.client.fence(pathKey("src/api/user.ts"), token)).toEqual({
        key: "path:src/api/user.ts",
        fencingToken: token,
        valid: false,
        problem: "superseded",
        currentToken: fencingToken,
      });
    });
    await expect(a.client.fence("migrations", 1.5)).rejects.toMatchObject({ name: "InvalidInputError", field: "fencingToken" });
  });
});

describe("withEscalation against the real Worker (docs/issues/017)", () => {
  it("waits while another agent finishes, runs with a token valid for every key, then releases", async () => {
    const { admin, agents } = await setup("holder", "escalator", "newcomer");
    const [holder, escalator, newcomer] = agents;
    const held = await holder.client.claim("migrations");
    expect(held.status).toBe("granted");

    const order: string[] = [];
    const running = escalator.client.withEscalation(
      "drop the legacy tables",
      async ({ fencingToken, lease }) => {
        order.push("escalated");
        expect(lease.escalation?.state).toBe("active");
        expect((await admin.fence("db:schema", fencingToken)).valid).toBe(true);
        expect((await newcomer.client.claim("db:schema")).status).toBe("escalated");
        return fencingToken;
      },
      { waitMs: 10_000, pollMs: 20, ttlMs: 60_000 },
    );
    await delay(60);
    // Still pending: the newcomer holds nothing and may not start; the holder may finish.
    expect((await newcomer.client.claim("db:schema")).status).toBe("escalated");
    expect((await holder.client.claim("db:schema")).status).toBe("granted");
    order.push("drained");
    for (const l of (await admin.state()).leases.filter((x) => x.agentId === holder.id)) await holder.client.release(l.id);

    const token = await running;
    expect(order).toEqual(["drained", "escalated"]);
    expect(token).toBeGreaterThan((held as { lease: { fencingToken: number } }).lease.fencingToken);
    expect((await admin.state()).escalation).toBeUndefined();
    expect((await newcomer.client.claim("db:schema")).status).toBe("granted");
  });
});
