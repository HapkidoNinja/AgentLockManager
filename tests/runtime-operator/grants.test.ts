import { env } from "cloudflare:test";
import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { AlmClient, AlmError } from "../../src/client/client";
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
