import { env, runInDurableObject } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import "../../src/mcp/server"; // loaded here, not inside the first test that calls /mcp (tests/mcp-preload.test.ts)
import { bearer, leaks, makeDefaultCrew, makeTenant, makeTenantCrew, makeWorld, NOBODY, OPERATOR, OPERATOR_CREDENTIAL, OUTSIDERS, send, SIBLINGS, type Crew, type Reply, type World } from "./cast";

// Reports of refused writes (docs/issues/130): who can send one, who can see which lease is current, and who can claim to
// be trusted. The matrices in workspace-routes.test.ts and mcp.test.ts try every credential on the routes and the tool.

let w: World;
beforeAll(async () => {
  w = await makeWorld();
}, 30_000);

const report = (crew: Crew, more: Record<string, unknown> = {}) => ({ key: crew.target.key, fencingToken: crew.target.fencingToken, reason: "stale_token", nonce: crypto.randomUUID(), ...more });
const post = (crew: Crew, token: string, body: unknown) => send("POST", `${crew.base}/write-refused`, { auth: bearer(token), body });
const list = (crew: Crew, auth: string | undefined) => send("GET", `${crew.base}/write-refused`, { auth });
const reportTool = (crew: Crew, token: string, args: Record<string, unknown>) =>
  send("POST", crew.mcp, {
    auth: bearer(token),
    headers: [["accept", "application/json, text/event-stream"]],
    body: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "report_refused_write", arguments: args } },
  });

describe("the current lease id", () => {
  it("is shown to exactly the credentials that can read the workspace's leases", async () => {
    expect((await post(w.main, w.main.peer, report(w.main))).status).toBe(200);
    const [seen, refused]: [string[], string[]] = [[], []];
    const owners: [string, string][] = [["agent", w.main.agent], ["peer", w.main.peer], ["admin", w.main.admin], ["tenant administrator", w.victim.cred]];
    for (const [name, token] of owners) {
      const leases = await send("GET", `${w.main.base}/state`, { auth: bearer(token) });
      expect(leases.text, name).toContain(w.main.target.leaseId);
      if ((await list(w.main, bearer(token))).body.reports[0].currentLeaseId === w.main.target.leaseId) seen.push(name);
    }
    expect(seen).toEqual(owners.map(([name]) => name));
    for (const [name, header] of [...NOBODY, ...OUTSIDERS, ...SIBLINGS, OPERATOR_CREDENTIAL]) {
      const auth = await header(w);
      const [state, reports] = [await send("GET", `${w.main.base}/state`, { auth }), await list(w.main, auth)];
      if (state.status === 200 || reports.status === 200 || leaks(reports, [w.main.target.leaseId]).length > 0) refused.push(name);
    }
    expect(refused).toEqual([]);
  });

  it("is in no answer to the reporter: not the first, not a retry, not an error, and not over MCP", async () => {
    const { leaseId } = w.main.target;
    const answers: Reply[] = [];
    const body = report(w.main);
    answers.push(await post(w.main, w.main.peer, body), await post(w.main, w.main.peer, body));
    for (const more of [{ currentLeaseId: "?" }, { key: "nowhere" }, { attemptedBy: "nobody" }, { fencingToken: null }, { fencingToken: 999 }, { reason: "other" }]) answers.push(await post(w.main, w.main.peer, report(w.main, more)));
    answers.push(await reportTool(w.main, w.main.peer, report(w.main)), await reportTool(w.main, w.main.peer, report(w.main, { diff: "+ x" })));
    expect(answers.slice(0, 8).map((r) => r.status)).toEqual([200, 200, 400, 400, 400, 400, 200, 200]);
    for (const r of answers) expect(leaks(r, [leaseId, w.main.target.agentId]), r.text).toEqual([]);
    expect(answers[8].text).toContain("unverified");
  });

  it("is not in another workspace, of the same tenant or another, nor in what the operator and the tenant's events show", async () => {
    await post(w.main, w.main.peer, report(w.main));
    const { leaseId } = w.main.target;
    for (const [crew, token] of [[w.side, w.side.admin], [w.otherMain, w.otherMain.admin], [w.legacyMain, OPERATOR]] as const) {
      const r = await list(crew, bearer(token));
      expect(r.status).toBe(200);
      expect(r.text).not.toContain(leaseId);
    }
    for (const [path, token] of [["", OPERATOR], ["/events", OPERATOR], ["/events", w.victim.cred]] as const) {
      const r = await send("GET", `/v1/tenants/${w.victim.id}${path}`, { auth: bearer(token) });
      expect(r.status).toBe(200);
      expect(r.text).not.toContain(leaseId);
    }
  });
});

describe("a report", () => {
  it("cannot be sent as another agent, nor trusted by saying so", async () => {
    const crew = await makeDefaultCrew();
    expect((await post(crew, crew.peer, report(crew, { agentId: crew.target.agentId }))).status).toBe(403);
    for (const more of [{ confidence: "verified" }, { trusted: true }, { meta: { resource: "trusted" } }, { finding: "superseded" }, { reportedAt: 1 }]) {
      expect((await post(crew, crew.peer, report(crew, more))).status, JSON.stringify(more)).toBe(400);
    }
    expect((await list(crew, bearer(crew.admin))).body).toEqual({ reports: [] });
    // Only an admin can register a trusted resource. An agent cannot, for itself or for a new one.
    expect((await send("POST", `${crew.base}/agents`, { auth: bearer(crew.peer), body: { name: "me", meta: { resource: "trusted" } } })).status).toBe(403);
    const db = await send("POST", `${crew.base}/agents`, { auth: bearer(crew.admin), body: { name: "db", meta: { resource: "trusted" } } });
    await send("POST", `${crew.base}/release`, { auth: bearer(crew.agent), body: { leaseId: crew.target.leaseId } });
    expect((await post(crew, db.body.token, report(crew))).body).toMatchObject({ finding: "released", confidence: "verified" });
    expect((await post(crew, crew.peer, report(crew))).body).toMatchObject({ finding: "released", confidence: "unverified" });
  });

  it("over MCP is refused with an unknown field, and is not contact", async () => {
    const crew = await makeDefaultCrew();
    const contacts = async () => ((await crew.snapshot()) as { contacts: unknown }).contacts;
    const before = await contacts();
    expect((await reportTool(crew, crew.peer, report(crew, { diff: "+ x" }))).text).toMatch(/isError":true|"error"/);
    expect((await list(crew, bearer(crew.admin))).body.reports).toEqual([]);
    expect((await reportTool(crew, crew.peer, report(crew))).text).toContain("unverified");
    expect((await list(crew, bearer(crew.admin))).body.reports).toHaveLength(1);
    expect(await contacts()).toEqual(before);
    // A bad token is still refused with HTTP 401, before anything else is said.
    expect((await reportTool(crew, "alm_nonsense", report(crew))).status).toBe(401);
    // Any other tool call by the same agent is contact, so the comparison would show it.
    await send("POST", crew.mcp, {
      auth: bearer(crew.peer),
      headers: [["accept", "application/json, text/event-stream"]],
      body: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "state", arguments: {} } },
    });
    expect(await contacts()).not.toEqual(before);
  });

  it("from an agent recorded as dark writes no agent_back row, over the API or MCP", async () => {
    const crew = await makeDefaultCrew();
    await send("GET", `${crew.base}/state`, { auth: bearer(crew.peer) });
    const name = decodeURIComponent(crew.base.split("/").pop()!);
    const stub = env.COORDINATOR.get(env.COORDINATOR.idFromName(name));
    await runInDurableObject(stub, (_i, state) => void state.storage.sql.exec("UPDATE contacts SET last_at = last_at - 3600000, dark_since = last_at - 3500000"));
    const before = await crew.snapshot();
    expect((await post(crew, crew.peer, report(crew))).status).toBe(200);
    expect((await reportTool(crew, crew.peer, report(crew))).text).toContain("unverified");
    const after = (await crew.snapshot()) as Record<string, unknown>;
    expect(after.contacts).toEqual((before as Record<string, unknown>).contacts);
    expect(after.ledger).toEqual((before as Record<string, unknown>).ledger);
    await send("GET", `${crew.base}/state`, { auth: bearer(crew.peer) });
    expect(JSON.stringify(((await crew.snapshot()) as Record<string, unknown>).ledger)).toContain("agent_back");
  });

  it("is deleted with its workspace", async () => {
    const t = await makeTenant("reports");
    const crew = await makeTenantCrew(t, "main");
    expect((await post(crew, crew.peer, report(crew))).status).toBe(200);
    const rows = () => runInDurableObject(env.COORDINATOR.get(env.COORDINATOR.idFromName(`${t.id}:main`)), (i, state) => ({
      all: (i as unknown as { storedRows(): number }).storedRows(),
      reports: Number(state.storage.sql.exec("SELECT COUNT(*) AS n FROM write_refusals").one().n),
    }));
    expect((await rows()).reports).toBe(1);
    expect((await send("DELETE", `/v1/tenants/${t.id}/workspaces/main`, { auth: bearer(t.cred) })).status).toBeLessThan(300);
    expect(await rows()).toEqual({ all: 0, reports: 0 });
  });
});
