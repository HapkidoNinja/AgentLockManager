import { env, runInDurableObject } from "cloudflare:test";
import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AlmClient, AlmError } from "../../src/client/client";
import { SqlStore } from "../../src/do/sql-store";
import worker from "../../src/index";

// Signed grants through the Worker and the workspace's Durable Object, with the typed client (docs/design.md "Signed grants").
// The rules are tested in tests/grants.suite.ts, and a real database's answer in tests/postgres/service.test.ts.

const OPERATOR = env.API_TOKEN as string;
let counter = 0;

async function setup() {
  const workspace = `grants-${++counter}`;
  const as = (token: string) => new AlmClient({ baseUrl: "https://example.test", workspace, token, retries: 0, fetch: (url, init) => worker.fetch(new Request(url, init), env) });
  const admin = as(OPERATOR);
  await admin.defineResource({ key: "backfill", rank: 1 });
  const agents = [await admin.registerAgent({ name: "a" }), await admin.registerAgent({ name: "b" })];
  const { target, secret } = await admin.defineGrantTarget({ resource: "db1", keys: ["backfill"] });
  return { workspace, admin, a: as(agents[0].token), b: as(agents[1].token), aId: agents[0].id, target, secret: secret! };
}

const read = (grant: string) => {
  const [version, kid, payload, signature] = grant.split(".");
  return { version, kid, signature, signedText: `${version}.${kid}.${payload}`, payload: JSON.parse(Buffer.from(payload, "hex").toString("utf8")) };
};

describe("signed grants through the Worker", () => {
  it("signs for the owner with the target's key, on the service's clock", async () => {
    const t = await setup();
    expect(t.target).toMatchObject({ resource: "db1", workspace: t.workspace, keys: ["backfill"], maxLifeMs: 300_000 });
    const claim = await t.a.claim("backfill");
    if (claim.status !== "granted") throw new Error(claim.status);
    const r = await t.a.grant({ leaseId: claim.lease.id, resource: "db1", epoch: "e1" });
    if (r.status !== "granted") throw new Error(r.reason);
    const g = read(r.grant);
    expect(g).toMatchObject({ version: "alm1", kid: t.target.kid });
    expect(g.signature).toBe(createHmac("sha256", t.secret).update(g.signedText).digest("hex"));
    expect(g.payload).toEqual({
      workspace: t.workspace, resource: "db1", key: "backfill", agent: t.aId, generation: claim.lease.fencingToken, epoch: "e1",
      issued: new Date(r.issuedAt).toISOString(), expires: new Date(r.expiresAt).toISOString(),
    });
    expect(r.expiresAt - r.issuedAt).toBe(300_000);
    expect(r.fencingToken).toBe(claim.lease.fencingToken);
  });

  it("ignores a workspace, an agent's rights, a generation or a time that a request names", async () => {
    const t = await setup();
    const claim = await t.a.claim("backfill");
    if (claim.status !== "granted") throw new Error(claim.status);
    const more = { workspace: "other", generation: 99, fencingToken: 99, issued: 1, expires: 9e15, expiresAt: 9e15, maxLifeMs: 9e9, kid: "k1", key: "other" };
    const r = await t.a.grant({ leaseId: claim.lease.id, resource: "db1", epoch: "e1", ...more } as never);
    if (r.status !== "granted") throw new Error(r.reason);
    expect(read(r.grant).payload).toMatchObject({ workspace: t.workspace, key: "backfill", generation: claim.lease.fencingToken });
    expect(r.expiresAt - r.issuedAt).toBe(300_000);
    const defined = await t.admin.defineGrantTarget({ resource: "db2", keys: ["backfill"], workspace: "other" } as never);
    expect(defined.target.workspace).toBe(t.workspace);
  });

  it("refuses everyone but the owner, and a revoked owner", async () => {
    const t = await setup();
    const claim = await t.a.claim("backfill");
    if (claim.status !== "granted") throw new Error(claim.status);
    const ask = { leaseId: claim.lease.id, resource: "db1", epoch: "e1" };
    expect(await t.b.grant(ask)).toEqual({ status: "denied", reason: "not_owner" });
    const status = (p: Promise<unknown>) => p.then(() => 200, (e: AlmError) => e.status);
    expect(await status(t.admin.grant(ask))).toBe(403); // the operator is not an agent
    for (const call of [t.a.listGrantTargets(), t.a.issueGrantKey("db1"), t.a.activateGrantKey("db1", t.target.kid), t.a.removeGrantTarget("db1"), t.a.defineGrantTarget({ resource: "x", keys: ["backfill"] })]) {
      expect(await status(call)).toBe(403);
    }
    await t.admin.revoke({ agentId: t.aId });
    expect(await status(t.a.grant(ask))).toBe(401);
  });

  it("rotates in two steps, and stops when the target is removed", async () => {
    const t = await setup();
    const claim = await t.a.claim("backfill");
    if (claim.status !== "granted") throw new Error(claim.status);
    const kid = async () => {
      const r = await t.a.grant({ leaseId: claim.lease.id, resource: "db1", epoch: "e1" });
      return r.status === "granted" ? read(r.grant).kid : r.reason;
    };
    const next = await t.admin.issueGrantKey("db1");
    expect(await kid()).toBe(t.target.kid);
    expect((await t.admin.activateGrantKey("db1", next.kid)).oldGrantsEndBy).toBeGreaterThan(Date.now());
    expect(await kid()).toBe(next.kid);
    expect(await t.admin.listGrantTargets()).toEqual([next.target].map(({ nextKid: _, ...rest }) => ({ ...rest, kid: next.kid })));
    expect(await t.admin.removeGrantTarget("db1")).toBe(true);
    expect(await kid()).toBe("unknown_target");
  });
});

describe("a lease that ends while its grant is being issued", () => {
  afterEach(() => void vi.restoreAllMocks());

  /** Holds the next call of one step of crypto.subtle: resolves `reached` when it is made, and lets it go on after `release`. */
  function hold(step: "importKey" | "digest") {
    const real = crypto.subtle[step].bind(crypto.subtle) as (...args: unknown[]) => Promise<unknown>;
    let release!: () => void;
    let arrive!: () => void;
    const reached = new Promise<void>((r) => (arrive = r));
    const gate = new Promise<void>((r) => (release = r));
    let first = true;
    vi.spyOn(crypto.subtle, step).mockImplementation((async (...args: unknown[]) => {
      if (first) {
        first = false;
        arrive();
        await gate;
      }
      return real(...args);
    }) as never);
    return { reached, release };
  }

  type Setup = Awaited<ReturnType<typeof setup>>;
  /** Each way a lease ends, and the owner that follows. */
  const ends: [string, (t: Setup, leaseId: string) => Promise<number>][] = [
    ["release", async (t, leaseId) => {
      await t.a.release(leaseId);
      return next(await t.b.claim("backfill"));
    }],
    ["revocation", async (t) => {
      await t.admin.revoke({ agentId: t.aId });
      return next(await t.b.claim("backfill"));
    }],
    ["takeover", async (t, leaseId) => {
      const stub = env.COORDINATOR.get(env.COORDINATOR.idFromName(t.workspace));
      // The heartbeat is four minutes old, as if the time had passed.
      await runInDurableObject(stub, (_i, state) => {
        const store = new SqlStore(state.storage);
        store.putLease({ ...store.getLease(leaseId)!, heartbeatAt: Date.now() - 4 * 60_000 });
      });
      return next(await t.b.takeover({ leaseId, probeConfirmedFree: true }));
    }],
  ];
  const next = (r: { status: string; lease?: { fencingToken: number } }): number => {
    if (r.status !== "granted" || !r.lease) throw new Error(r.status);
    return r.lease.fencingToken;
  };
  const events = async (t: Setup) => (await t.admin.ledger()).filter((e) => ["grant_issued", "grant_denied", "release", "takeover"].includes(e.event)).map((e) => e.event);

  it.each(ends)("%s after the decision: the reply is the old decision, not a new right", async (how, end) => {
    const t = await setup();
    const claim = await t.a.claim("backfill");
    if (claim.status !== "granted") throw new Error(claim.status);
    const ask = { leaseId: claim.lease.id, resource: "db1", epoch: "e1" };
    const signing = hold("importKey");
    const asked = t.a.grant(ask);
    await signing.reached;
    const successor = await end(t, claim.lease.id); // the other requests run while the signature is held
    const endedAt = Date.now();
    await new Promise((r) => setTimeout(r, 20));
    signing.release();
    const r = await asked;
    if (r.status !== "granted") throw new Error(r.reason);
    // It says exactly what was true at the decision, so a resource that has seen the successor refuses it.
    expect(read(r.grant).payload).toMatchObject({ agent: t.aId, generation: claim.lease.fencingToken, issued: new Date(r.issuedAt).toISOString(), expires: new Date(r.expiresAt).toISOString() });
    expect(r.issuedAt).toBeLessThanOrEqual(endedAt);
    // Its life runs from the decision, which the ledger dates, and not from the signature.
    // The row is written just after the decision reads the clock, so it can be a moment later, and never earlier.
    const row = (await t.admin.ledger()).find((e) => e.event === "grant_issued")!;
    expect(r.issuedAt).toBeLessThanOrEqual(row.ts);
    expect(row.detail).toContain(` life=${r.expiresAt - r.issuedAt}ms`);
    expect(r.expiresAt - r.issuedAt).toBeLessThanOrEqual(300_000);
    expect(successor).toBeGreaterThan(r.fencingToken);
    expect(await events(t)).toEqual(["grant_issued", how === "takeover" ? "takeover" : "release"]);
    if (how === "revocation") await expect(t.a.grant(ask)).rejects.toMatchObject({ status: 401 });
    else expect(await t.a.grant(ask)).toEqual({ status: "denied", reason: "not_owner" });
  });

  it.each(ends)("%s before the decision, with the request already on its way: no grant", async (how, end) => {
    const t = await setup();
    const claim = await t.a.claim("backfill");
    if (claim.status !== "granted") throw new Error(claim.status);
    const arriving = hold("digest"); // the first thing done with a request is to hash its token
    const signed = vi.spyOn(crypto.subtle, "sign");
    const asked = t.a.grant({ leaseId: claim.lease.id, resource: "db1", epoch: "e1" }).then((r) => (r.status === "denied" ? r.reason : r.status), (e: AlmError) => e.status);
    await arriving.reached;
    await end(t, claim.lease.id);
    arriving.release();
    expect(await asked).toBe(how === "revocation" ? 401 : "not_owner");
    expect(signed).not.toHaveBeenCalled();
    expect(await events(t)).not.toContain("grant_issued");
  });

  it("a key that is replaced meanwhile: signed with the old one, and over before that may be dropped", async () => {
    const t = await setup();
    const claim = await t.a.claim("backfill");
    if (claim.status !== "granted") throw new Error(claim.status);
    const { kid } = await t.admin.issueGrantKey("db1");
    const signing = hold("importKey");
    const asked = t.a.grant({ leaseId: claim.lease.id, resource: "db1", epoch: "e1" });
    await signing.reached;
    const { oldGrantsEndBy } = await t.admin.activateGrantKey("db1", kid);
    signing.release();
    const r = await asked;
    if (r.status !== "granted") throw new Error(r.reason);
    expect(read(r.grant).kid).toBe(t.target.kid);
    expect(r.expiresAt).toBeLessThanOrEqual(oldGrantsEndBy!);
  });
});
