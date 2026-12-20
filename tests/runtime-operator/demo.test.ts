import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { AlmClient } from "../../src/client/client";
import { CoordinationEngine } from "../../src/core/engine";
import { SqlStore } from "../../src/do/sql-store";
import worker from "../../src/index";
import { RESOURCES, SANDBOX_DIR, SANDBOX_FILE, readLedger, runRetire, runSetup, verifyBeat, type Beat } from "../../examples/demo/lib";

// Runs in the "runtime-operator" project: API_TOKEN is bound, as in the deployment. Drives the
// demo's setup and its six beats (docs/demo.md) against the real Worker, Durable Object, SQLite
// and alarm, with the same client calls the CLI makes, and checks each beat with the harness's
// own ledger verifiers. The live demo replaces two things: real waits instead of 1 s TTLs and a
// shifted clock, and the real GitHub App instead of calling checkChange directly.

const OPERATOR = env.API_TOKEN as string;
const ORIGIN = "https://example.test";
const workerFetch = (input: string | URL | Request, init?: RequestInit) => worker.fetch(new Request(input, init), env);
const stubFor = (ws: string) => env.COORDINATOR.get(env.COORDINATOR.idFromName(ws));
/** Runs code inside the workspace's Durable Object (typed loosely: the RPC types recurse too deep here). */
const inObject = <R>(ws: string, fn: (instance: any, state: DurableObjectState) => R | Promise<R>): Promise<R> =>
  runInDurableObject(stubFor(ws) as DurableObjectStub, fn as (instance: unknown, state: DurableObjectState) => Promise<unknown>) as Promise<R>;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function mcpTool(ws: string, token: string, name: string, args: Record<string, unknown>) {
  const transport = new StreamableHTTPClientTransport(new URL(`${ORIGIN}/mcp/${ws}`), {
    fetch: workerFetch,
    requestInit: { headers: { authorization: `Bearer ${token}` } },
  });
  const client = new Client({ name: "demo-test", version: "1.0.0" });
  await client.connect(transport);
  try {
    return (await client.callTool({ name, arguments: args })).structuredContent as any;
  } finally {
    await client.close();
  }
}

describe("demo harness against the Worker", () => {
  it("sets up the workspace and plays beats 1 to 6", async () => {
    const ws = "Demo-Owner.demo-repo";
    const setup = await runSetup({ url: ORIGIN, workspace: ws, github: "demo-login", operatorToken: OPERATOR, fetch: workerFetch });
    const make = (token: string) => new AlmClient({ baseUrl: ORIGIN, workspace: ws, token, fetch: workerFetch });
    const admin = make(setup.adminToken);
    const id = Object.fromEntries(setup.state.agents.map((a) => [a.name, a.id]));
    const alpha = make(setup.agentTokens["laptop-alpha"]);
    const bravo = make(setup.agentTokens["laptop-bravo"]);
    const charlie = make(setup.agentTokens["cloud-charlie"]);
    const verify = async (beat: Beat) => verifyBeat(beat, await readLedger(admin));

    // Setup: the admin token works, the resources are defined, the agents are registered.
    expect((await admin.state()).resources.map((r) => [r.key, r.rank]).sort()).toEqual(RESOURCES.map((r) => [r.key, r.rank]).sort());
    expect((await readLedger(admin)).filter((e) => e.event === "agent_registered").map((e) => e.agentId)).toEqual(Object.values(id));
    for (const v of ["1", "2", "3", "4", "5", "6"] as const) expect((await verify(v)).ok).toBe(false);

    // Beat 1: ordered claims, then a rank refusal; releasing the higher lease lets the lower one in.
    const mig = await alpha.claim("migrations", { ttlMs: 600_000 });
    const dep = await alpha.claim("deploy:staging", { ttlMs: 600_000 });
    expect([mig.status, dep.status]).toEqual(["granted", "granted"]);
    expect(await alpha.claim("db:schema")).toMatchObject({ status: "rank_violation", highestHeld: { key: "deploy:staging", rank: 30 } });
    expect(await verify("1")).toMatchObject({ ok: true });
    if (dep.status !== "granted") throw new Error("unreachable");
    expect(await alpha.release(dep.lease.id)).toBe(true);
    expect((await alpha.claim("db:schema")).status).toBe("granted");
    for (const l of await alpha.heartbeat()) await alpha.release(l.id);

    // Beat 2: a directory lease blocks a glob under it, across agents (and machines).
    const dir = await bravo.claim(`path:${SANDBOX_DIR}`, { ttlMs: 600_000, purpose: "demo: reorganise the sandbox" });
    expect(dir.status).toBe("granted");
    const glob = await charlie.claim(`path:${SANDBOX_DIR}**/*.md`);
    expect(glob).toMatchObject({ status: "conflict", holders: [{ agentId: id["laptop-bravo"], key: `path:${SANDBOX_DIR}` }] });
    expect((await mcpTool(ws, setup.agentTokens["cloud-charlie"], "who_holds", { key: `path:${SANDBOX_FILE}` })).leases.map((l: any) => l.agentId)).toEqual([id["laptop-bravo"]]);
    expect(await verify("2")).toMatchObject({ ok: true });
    if (dir.status !== "granted") throw new Error("unreachable");
    await bravo.release(dir.lease.id);

    // Beat 3: a covering path lease fences writes to a file; after it lapses and is re-granted, its token is stale.
    const t1 = await bravo.claim(`path:${SANDBOX_DIR}`, { ttlMs: 1000 });
    if (t1.status !== "granted") throw new Error(`beat 3 claim: ${t1.status}`);
    const fileKey = `path:${SANDBOX_FILE}`;
    const token = setup.agentTokens["laptop-bravo"];
    expect(await mcpTool(ws, token, "validate_fence", { key: fileKey, fencingToken: t1.lease.fencingToken })).toMatchObject({ valid: true, lease: { key: `path:${SANDBOX_DIR}`, agentId: id["laptop-bravo"] } });
    await sleep(1100);
    const t2 = await alpha.claim(fileKey);
    if (t2.status !== "granted") throw new Error(`beat 3 re-grant: ${t2.status}`);
    expect(t2.lease.fencingToken).toBeGreaterThan(t1.lease.fencingToken);
    expect(await mcpTool(ws, token, "validate_fence", { key: fileKey, fencingToken: t1.lease.fencingToken })).toMatchObject({ valid: false, problem: "superseded", currentToken: t2.lease.fencingToken });
    expect(await mcpTool(ws, token, "validate_fence", { key: fileKey, fencingToken: t2.lease.fencingToken })).toMatchObject({ valid: true, lease: { agentId: id["laptop-alpha"] } });
    expect(await verify("3")).toMatchObject({ ok: true });
    await alpha.release(t2.lease.id);

    // Beat 4: the holder dies (no more heartbeats); the alarm expires its lease; another agent gets a higher token.
    const dead = await charlie.claim("migrations", { ttlMs: 1000, purpose: "demo: migration 42" });
    if (dead.status !== "granted") throw new Error(`beat 4 claim: ${dead.status}`);
    expect((await alpha.claim("migrations")).status).toBe("conflict");
    await sleep(1100);
    // The alarm may already have fired by itself during the sleep; if it is still pending, fire it now.
    await runDurableObjectAlarm(stubFor(ws));
    const ledger = await readLedger(admin);
    expect(ledger.at(-1)).toMatchObject({ event: "expire", key: "migrations", agentId: id["cloud-charlie"] }); // the alarm did it, before anyone claimed
    const next = await alpha.claim("migrations");
    if (next.status !== "granted") throw new Error(`beat 4 re-grant: ${next.status}`);
    expect(next.lease.fencingToken).toBeGreaterThan(dead.lease.fencingToken);
    expect(await verify("4")).toMatchObject({ ok: true });
    await alpha.release(next.lease.id);

    // Beat 5: a hung holder (alive, no heartbeats). Takeover is refused while the heartbeat is fresh,
    // then granted once it is stale (over 3 x 60 s) and the probe confirms. The taker holds nothing,
    // so the ranked rule on takeover (#34) cannot refuse it.
    const hung = await bravo.claim("deploy:staging", { ttlMs: 15 * 60_000 });
    if (hung.status !== "granted") throw new Error(`beat 5 claim: ${hung.status}`);
    expect(await charlie.heartbeat()).toEqual([]);
    expect(await charlie.takeover({ leaseId: hung.lease.id, probeConfirmedFree: true })).toEqual({ status: "denied", reason: "heartbeat_fresh" });
    expect((await verify("5")).ok).toBe(false);
    await inObject(ws, (instance, state) => {
      instance.engine = new CoordinationEngine(new SqlStore(state.storage), () => Date.now() + 4 * 60_000);
    });
    expect(await charlie.takeover({ leaseId: hung.lease.id, probeConfirmedFree: false })).toEqual({ status: "denied", reason: "probe_not_confirmed" });
    const taken = await charlie.takeover({ leaseId: hung.lease.id, probeConfirmedFree: true });
    expect(taken).toMatchObject({ status: "granted", previousHolder: id["laptop-bravo"] });
    if (taken.status !== "granted") throw new Error("unreachable");
    expect(taken.lease.fencingToken).toBeGreaterThan(hung.lease.fencingToken);
    expect(await verify("5")).toMatchObject({ ok: true });
    await charlie.release(taken.lease.id);

    // Beat 6: bravo's lease on the sandbox file blocks a change that alpha's pull request makes,
    // because setup bound alpha to the login that authors it; after the release the change passes.
    const held = await bravo.claim(fileKey, { ttlMs: 600_000, purpose: "demo: rewriting the sandbox notes" });
    if (held.status !== "granted") throw new Error(`beat 6 claim: ${held.status}`);
    const check = () =>
      inObject(ws, (instance) =>
        instance.engine.checkChange({ agentId: id["laptop-alpha"], identity: { provider: "github", login: "Demo-Login" }, paths: [SANDBOX_FILE] }),
      );
    const red = await check();
    expect(red).toMatchObject({ ok: false, actor: { status: "recognised", agentName: "laptop-alpha" }, blocking: [{ lease: { agentId: id["laptop-bravo"], key: fileKey } }] });
    expect(await verify("6")).toMatchObject({ ok: true, summary: expect.stringMatching(/should fail/) });
    // Another login naming alpha is not alpha (identity binding from setup's meta.github).
    const imposter = await inObject(ws, (instance) =>
      instance.engine.checkChange({ agentId: id["laptop-alpha"], identity: { provider: "github", login: "someone-else" }, paths: [SANDBOX_FILE] }),
    );
    expect(imposter.actor.status).toBe("identity_mismatch");
    await bravo.release(held.lease.id);
    expect(await check()).toMatchObject({ ok: true, blocking: [] });
    expect(await verify("6")).toMatchObject({ ok: true, summary: expect.stringMatching(/ended \(release\)/) });

    expect((await admin.state()).leases).toEqual([]);

    // Retire: every demo credential stops working.
    expect(setup.state.adminTokenId).toMatch(/\S/);
    const retired = await runRetire({ state: setup.state, adminToken: setup.adminToken, fetch: workerFetch });
    expect(retired).toHaveLength(4);
    for (const c of [alpha, bravo, charlie, admin]) await expect(c.state()).rejects.toMatchObject({ status: 401 });
  });

  it("refuses a wrong operator secret without echoing it", async () => {
    const wrong = "not-the-operator-secret";
    const error = await runSetup({ url: ORIGIN, workspace: "demo-wrong", github: "demo-login", operatorToken: wrong, fetch: workerFetch }).then(() => new Error("no error"), (e: unknown) => e as Error);
    expect(error.message).toMatch(/Could not mint the admin token: unauthorized/);
    expect(error.message).not.toContain(wrong);
  });
});
