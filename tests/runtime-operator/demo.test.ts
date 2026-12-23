import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { runCli } from "../../src/client/cli";
import { AlmClient } from "../../src/client/client";
import { CoordinationEngine } from "../../src/core/engine";
import { SqlStore } from "../../src/do/sql-store";
import worker from "../../src/index";
import { RESOURCES, SANDBOX_DIR, SANDBOX_FILE, readLedger, runRetire, runSetup, setupProbe, verifyBeat, type Beat } from "../../examples/demo/lib";
import { answerDemoProbe } from "../../examples/demo/probe";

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
/** Moves the workspace's clock to `ms` ahead of real time, so a lease lapses without a wait. Only ever move it forward. */
const setClockAhead = (ws: string, ms: number) =>
  inObject(ws, (instance, state) => {
    instance.engine = new CoordinationEngine(new SqlStore(state.storage), () => Date.now() + ms);
  });

/** Runs the `alm` CLI in process against the Worker, as a demo window would. */
async function alm(argv: string[], cliEnv: Record<string, string>) {
  let stdout = "";
  let stderr = "";
  const code = await runCli(argv, {
    env: cliEnv,
    stdout: (t) => void (stdout += t),
    stderr: (t) => void (stderr += t),
    runCommand: async () => 0,
    fetch: (input, init) => workerFetch(input, init),
  });
  return { code, stdout, stderr };
}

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

// The first /mcp request loads the MCP SDK, which can outlast a test's 5 s on a busy machine (see tests/runtime/limits.test.ts).
beforeAll(async () => {
  await import("../../src/mcp/server");
}, 60_000);

afterEach(() => vi.unstubAllGlobals());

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
    // `alm fence <key> <token>` as the runbook runs it (the real CLI, exit 0 or 6).
    const t1 = await bravo.claim(`path:${SANDBOX_DIR}`, { ttlMs: 1000 });
    if (t1.status !== "granted") throw new Error(`beat 3 claim: ${t1.status}`);
    const fileKey = `path:${SANDBOX_FILE}`;
    const almFence = (agent: string, key: string, token: number) =>
      alm(["fence", key, String(token)], { ALM_URL: ORIGIN, ALM_WORKSPACE: ws, ALM_TOKEN: setup.agentTokens[agent] });
    const valid1 = await almFence("laptop-bravo", fileKey, t1.lease.fencingToken);
    expect(valid1.code).toBe(0);
    expect(JSON.parse(valid1.stdout)).toMatchObject({ valid: true, lease: { key: `path:${SANDBOX_DIR}`, agentId: id["laptop-bravo"] } });
    await setClockAhead(ws, 2_000);
    const t2 = await alpha.claim(fileKey);
    if (t2.status !== "granted") throw new Error(`beat 3 re-grant: ${t2.status}`);
    expect(t2.lease.fencingToken).toBeGreaterThan(t1.lease.fencingToken);
    const stale = await almFence("laptop-bravo", fileKey, t1.lease.fencingToken);
    expect(stale.code).toBe(6);
    expect(JSON.parse(stale.stdout)).toMatchObject({ valid: false, problem: "superseded", currentToken: t2.lease.fencingToken });
    expect(stale.stderr).toMatch(/fence refused: .* superseded \(current token \d+\)/);
    expect(JSON.parse((await almFence("laptop-bravo", fileKey, t2.lease.fencingToken)).stdout)).toMatchObject({ valid: true, lease: { agentId: id["laptop-alpha"] } });
    expect(await verify("3")).toMatchObject({ ok: true });
    await alpha.release(t2.lease.id);

    // Beat 4: the holder dies (no more heartbeats); the alarm expires its lease; another agent gets a higher token.
    const dead = await charlie.claim("migrations", { ttlMs: 1000, purpose: "demo: migration 42" });
    if (dead.status !== "granted") throw new Error(`beat 4 claim: ${dead.status}`);
    expect((await alpha.claim("migrations")).status).toBe("conflict");
    await setClockAhead(ws, 4_000);
    // Fire the pending alarm now. One firing on its own is covered by tests/runtime/alarm.test.ts.
    await runDurableObjectAlarm(stubFor(ws));
    const ledger = await readLedger(admin);
    expect(ledger.at(-1)).toMatchObject({ event: "expire", key: "migrations", agentId: id["cloud-charlie"] }); // the alarm did it, before anyone claimed
    const next = await alpha.claim("migrations");
    if (next.status !== "granted") throw new Error(`beat 4 re-grant: ${next.status}`);
    expect(next.lease.fencingToken).toBeGreaterThan(dead.lease.fencingToken);
    expect(await verify("4")).toMatchObject({ ok: true });
    await alpha.release(next.lease.id);

    // Beat 5: a hung holder (alive, no heartbeats) on db:schema and deploy:staging. Takeover is refused
    // while the heartbeat is fresh, then granted once it is stale (over 3 x 60 s) and the probe
    // confirms. The taker holds nothing then, so ranking cannot refuse it. Holding deploy:staging, it
    // is refused db:schema with rank_violation (#34), stale heartbeat and probe notwithstanding.
    const hungLow = await bravo.claim("db:schema", { ttlMs: 15 * 60_000 });
    const hung = await bravo.claim("deploy:staging", { ttlMs: 15 * 60_000 });
    if (hungLow.status !== "granted" || hung.status !== "granted") throw new Error(`beat 5 claims: ${hungLow.status}, ${hung.status}`);
    expect(await charlie.heartbeat()).toEqual([]);
    expect(await charlie.takeover({ leaseId: hung.lease.id, probeConfirmedFree: true })).toEqual({ status: "denied", reason: "heartbeat_fresh" });
    expect((await verify("5")).ok).toBe(false);
    await setClockAhead(ws, 4 * 60_000);
    expect(await charlie.takeover({ leaseId: hung.lease.id, probeConfirmedFree: false })).toEqual({
      status: "denied",
      reason: "probe_not_confirmed",
      probe: { source: "client", confirmed: false },
    });
    const taken = await charlie.takeover({ leaseId: hung.lease.id, probeConfirmedFree: true });
    expect(taken).toMatchObject({ status: "granted", previousHolder: id["laptop-bravo"], probe: { source: "client", confirmed: true } });
    if (taken.status !== "granted") throw new Error("unreachable");
    expect(taken.lease.fencingToken).toBeGreaterThan(hung.lease.fencingToken);
    expect(await verify("5")).toMatchObject({ ok: true, summary: expect.stringMatching(/no rank_violation refusal/) });
    expect(await charlie.takeover({ leaseId: hungLow.lease.id, probeConfirmedFree: true })).toMatchObject({
      status: "denied",
      reason: "rank_violation",
      highestHeld: { key: "deploy:staging", rank: 30 },
    });
    const v5 = await verify("5");
    expect(v5).toMatchObject({ ok: true, summary: expect.stringMatching(/refused db:schema: rank_violation: holds deploy:staging@30/) });
    expect(v5.excerpt.map((e) => e.event)).toEqual(["claim_granted", "takeover_denied", "takeover_denied", "takeover", "takeover_denied"]);
    await charlie.release(taken.lease.id);

    // Beat 5, part 3 (optional, #16): the service asks the demo probe itself before a takeover of db:.
    // The probe's public URL (a tunnel, live) reaches examples/demo/probe.ts through a stubbed fetch.
    const PROBE_URL = "https://demo-probe.example.com/";
    const probeState = { secret: "", busy: true };
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input as RequestInfo, init);
      if (!req.url.startsWith(PROBE_URL)) throw new Error(`unexpected fetch to ${req.url}`);
      const reply = await answerDemoProbe({ ...probeState, headers: Object.fromEntries(req.headers), body: await req.text() });
      return new Response(reply.body, { status: reply.status, headers: reply.headers });
    });
    const probe = await setupProbe({ url: ORIGIN, workspace: ws, adminToken: setup.adminToken, probeUrl: PROBE_URL, prefix: "db:", haveSecret: false, fetch: workerFetch });
    expect(probe).toMatchObject({ host: "demo-probe.example.com", rotated: false, secret: expect.stringMatching(/^almprobe_/) });
    probeState.secret = probe.secret!;
    const charlieEnv = { ALM_URL: ORIGIN, ALM_WORKSPACE: ws, ALM_TOKEN: setup.agentTokens["cloud-charlie"] };
    const busy = await alm(["takeover", hungLow.lease.id, "--probe-confirmed-free"], charlieEnv);
    expect(busy.code).toBe(3);
    expect(JSON.parse(busy.stdout)).toMatchObject({ status: "denied", reason: "probe_busy", probe: { source: "server", verdict: "busy" } });
    expect(busy.stderr).toContain("probe says the resource is in use (db:)");
    probeState.busy = false;
    const viaProbe = await alm(["takeover", hungLow.lease.id], charlieEnv);
    expect(viaProbe.code).toBe(0);
    const grantedByProbe = JSON.parse(viaProbe.stdout);
    expect(grantedByProbe).toMatchObject({ status: "granted", previousHolder: id["laptop-bravo"], probe: { source: "server", verdict: "free", checks: [{ host: "demo-probe.example.com" }] } });
    expect(viaProbe.stderr).toContain("the service's probe confirmed the resource free (demo-probe.example.com");
    const v5probe = await verify("5");
    expect(v5probe.summary).toMatch(/The service's probe said db:schema was busy, so .* was refused\. Once it said free, .* took over db:schema with token \d+\.$/);
    expect(v5probe.excerpt.slice(-2).map((e) => [e.event, e.probe?.source])).toEqual([["takeover_denied", "server"], ["takeover", "server"]]);
    await charlie.release(grantedByProbe.lease.id);
    expect(await admin.removeProbe("db:")).toBe(true);
    vi.unstubAllGlobals();

    // Bravo wakes up: charlie took over both its leases, so it holds nothing.
    expect(await bravo.heartbeat()).toEqual([]);
    expect(await bravo.release(hungLow.lease.id)).toBe(false);

    // Beat 6: bravo's lease on the sandbox file blocks a change that alpha's pull request makes,
    // because setup bound alpha to the login that authors it; after the release the change passes.
    const held = await bravo.claim(fileKey, { ttlMs: 600_000, purpose: "demo: rewriting the sandbox notes" });
    if (held.status !== "granted") throw new Error(`beat 6 claim: ${held.status}`);
    const check = (fences?: { key: string; fencingToken: number }[]) =>
      inObject(ws, (instance) =>
        instance.engine.checkChange({ agentId: id["laptop-alpha"], identity: { provider: "github", login: "Demo-Login" }, paths: [SANDBOX_FILE], fences }),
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
    // Alpha leased the file in beat 3, and bravo since: it needs a new token, which passes also after a release (docs/issues/129).
    const old = { key: fileKey, fencingToken: t2.lease.fencingToken };
    expect(await check()).toMatchObject({ ok: false, blocking: [], needsToken: [{ path: SANDBOX_FILE, reason: "missing" }] });
    expect(await check([old])).toMatchObject({ ok: false, fences: [{ problem: "needs_revalidation" }] });
    expect(await verify("6")).toMatchObject({ ok: true, summary: expect.stringMatching(/ended \(release\)/) });
    const again = await alpha.claim(fileKey);
    if (again.status !== "granted") throw new Error(`beat 6 claim: ${again.status}`);
    const line = [{ key: fileKey, fencingToken: again.lease.fencingToken }];
    expect(await check(line)).toMatchObject({ ok: true, blocking: [] });
    await alpha.release(again.lease.id);
    expect(await check(line)).toMatchObject({ ok: true, blocking: [] });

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
