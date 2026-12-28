import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { sendSignOff } from "../../src/client/hook";
import { DEFAULT_REACHABILITY } from "../../src/core/reachability";
import { SqlStore } from "../../src/do/sql-store";
import worker from "../../src/index";
import "../../src/mcp/server"; // loaded here, not inside the first test that calls /mcp (tests/mcp-preload.test.ts)

// Reachability (docs/issues/019) with an operator secret bound, as in a deployment: any request
// an agent token authenticates is contact, reads included; admin and operator requests are not.
// Exposed over REST and MCP; only an admin or the operator may change the thresholds.

const OPERATOR = env.API_TOKEN as string;
const ORIGIN = "https://example.test";
const { darkAfterMs: DARK } = DEFAULT_REACHABILITY;
let counter = 0;

type Res = { status: number; body: any };

function workerFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  return worker.fetch(new Request(input, init), env);
}

async function setup() {
  const ws = `op-reach-${++counter}`;
  const stub = env.COORDINATOR.get(env.COORDINATOR.idFromName(ws));
  async function call(method: string, path: string, token: string | undefined, body?: unknown): Promise<Res> {
    const headers: Record<string, string> = {};
    if (token !== undefined) headers.authorization = `Bearer ${token}`;
    if (body !== undefined) headers["content-type"] = "application/json";
    const res = await workerFetch(`${ORIGIN}/v1/workspaces/${ws}/${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  }
  const get = (path: string, token: string | undefined) => call("GET", path, token);
  const post = (path: string, token: string | undefined, body: unknown = {}) => call("POST", path, token, body);
  const admin = (await post("tokens", OPERATOR, { role: "admin" })).body.token as string;
  await post("resources", admin, { key: "migrations", rank: 10 });
  const a = (await post("agents", admin, { name: "agent-a" })).body;
  const b = (await post("agents", admin, { name: "agent-b" })).body;
  const alarmAt = () => runInDurableObject(stub, (_i, state) => state.storage.getAlarm());
  const contactOf = (id: string) => runInDurableObject(stub, (_i, state) => new SqlStore(state.storage).getContact(id));
  const events = (name: string) =>
    runInDurableObject(stub, (i) => ((i as any).engine.ledger(0, 100_000) as any[]).filter((e) => e.event === name));
  return { ws, stub, get, post, admin, a, b, alarmAt, contactOf, events };
}

describe("reachability with tokens", () => {
  it("counts an agent token's reads as contact, and plans the alarm from the first one", async () => {
    const w = await setup();
    // Admin and operator requests are not agent contact.
    await w.get("state", w.admin);
    await w.get("reachability", OPERATOR);
    expect((await w.get("reachability", w.admin)).body.agents.map((x: any) => x.state)).toEqual(["unseen", "unseen"]);
    const retentionWake = await runInDurableObject(w.stub, (i) => (i as any).engine.nextPruneAt() ?? null); // days away
    expect(await w.alarmAt()).toBe(retentionWake);

    // A plain read by agent a: contact, and the object now wakes when a would go dark.
    const read = await w.get("state", w.a.token);
    expect(read.status).toBe(200);
    const contact = await w.contactOf(w.a.id);
    expect(contact).toMatchObject({ agentId: w.a.id, via: "read" });
    expect(await w.alarmAt()).toBe(contact!.lastContactAt + DARK);
    const view = (await w.get(`reachability?agentId=${w.a.id}`, w.b.token)).body;
    expect(view.agents).toEqual([expect.objectContaining({ agentId: w.a.id, name: "agent-a", state: "active", via: "read" })]);
    expect((await w.get("reachability?untrusted=wrap", w.admin)).body.agents[0].name).toEqual({ untrusted_text: "agent-a" });
  });

  it("records a dark agent coming back on a read, and re-plans the alarm", async () => {
    const w = await setup();
    await w.get("state", w.a.token);
    // a has been silent for four minutes: as if time had passed.
    await runInDurableObject(w.stub, (_i, state) => {
      const store = new SqlStore(state.storage);
      store.putContact({ ...store.getContact(w.a.id)!, lastContactAt: Date.now() - 4 * 60_000 });
    });
    await runDurableObjectAlarm(w.stub);
    expect(await w.events("agent_dark")).toEqual([expect.objectContaining({ agentId: w.a.id })]);
    expect(await w.alarmAt()).not.toBeNull(); // only retention is left, hours away

    const res = await w.get("ledger?since=0", w.a.token); // a read, from the dark agent
    expect(res.status).toBe(200);
    expect(await w.events("agent_back")).toEqual([expect.objectContaining({ agentId: w.a.id, detail: expect.stringMatching(/^contact via read after 24\ds without contact$/) })]);
    const contact = await w.contactOf(w.a.id);
    expect(contact!.darkSince).toBeUndefined();
    expect(await w.alarmAt()).toBe(contact!.lastContactAt + DARK);
  });

  it("a refused request from an agent is still contact", async () => {
    const w = await setup();
    const denied = await w.post("settings", w.a.token, { reachability: { darkAfterMs: 600_000 } });
    expect(denied.status).toBe(403);
    expect(await w.contactOf(w.a.id)).toMatchObject({ via: "configure" });
    expect(await w.alarmAt()).toBe((await w.contactOf(w.a.id))!.lastContactAt + DARK);
  });

  it("lets only an admin or the operator change the thresholds", async () => {
    const w = await setup();
    expect((await w.post("settings", w.a.token, { reachability: { darkAfterMs: 600_000 } })).status).toBe(403);
    expect((await w.post("settings", undefined, { reachability: { darkAfterMs: 600_000 } })).status).toBe(401);
    expect((await w.post("settings", w.admin, { reachability: { darkAfterMs: 600_000 } })).body).toEqual({
      status: "updated", reachability: { ...DEFAULT_REACHABILITY, darkAfterMs: 600_000 },
    });
    expect((await w.post("settings", OPERATOR, { reachability: { quietAfterMs: 120_000 } })).body.reachability).toEqual({ quietAfterMs: 120_000, darkAfterMs: 600_000 });
    expect((await w.get("settings", w.b.token)).body.reachability).toEqual({ quietAfterMs: 120_000, darkAfterMs: 600_000 });
    // Each change names the credential that made it (docs/issues/056).
    expect((await w.events("settings_changed")).map((e) => [e.detail, e.actor?.role])).toEqual([
      ["reachability: darkAfterMs 180000 -> 600000", "admin"],
      ["reachability: quietAfterMs 90000 -> 120000", "operator"],
    ]);
    expect((await w.get("reachability", undefined)).status).toBe(401);
  });

  it("signs off only the agent whose token asks, whatever the body says (docs/issues/148)", async () => {
    const w = await setup();
    const { lease } = (await w.post("claim", w.b.token, { key: "migrations", nonce: "n1" })).body;
    const stateOf = async (id: string) => (await w.get(`reachability?agentId=${id}`, w.admin)).body.agents[0].state;
    for (const token of [w.admin, OPERATOR]) expect((await w.post("sign-off", token, { agentId: w.b.id, releaseLeaseIds: [lease.id] })).status).toBe(403);
    expect((await w.post("sign-off", undefined, { agentId: w.b.id })).status).toBe(401);
    const byOther = await w.post("sign-off", w.a.token, { agentId: w.b.id, releaseLeaseIds: [lease.id] });
    expect(JSON.stringify(byOther.body)).not.toContain(lease.id);
    expect(await stateOf(w.b.id)).toBe("active");
    expect((await w.get("state", w.admin)).body.leases.map((l: any) => l.id)).toEqual([lease.id]);

    expect((await w.post("sign-off", w.a.token)).body).toMatchObject({ status: "signed_off", released: [] });
    expect(await stateOf(w.a.id)).toBe("signed_off"); // an admin's read is not a's contact
    expect((await w.events("agent_signed_off")).map((e) => e.agentId)).toEqual([w.a.id]);
    // A read with the agent's own token is a request too.
    await w.get("state", w.a.token);
    expect(await stateOf(w.a.id)).toBe("active");
    expect((await w.post("sign-off", w.a.token, { releaseLeaseIds: "all" })).status).toBe(400);
  });

  it("signs off over MCP, once and again, with one row each way (docs/issues/148)", async () => {
    const w = await setup();
    const { lease } = (await w.post("claim", w.a.token, { key: "migrations", nonce: "n1" })).body;
    const transport = new StreamableHTTPClientTransport(new URL(`${ORIGIN}/mcp/${w.ws}`), {
      fetch: workerFetch,
      requestInit: { headers: { authorization: `Bearer ${w.a.token}` } },
    });
    const client = new Client({ name: "runtime-test", version: "0" });
    await client.connect(transport);
    const call = async (args: object) => (await client.callTool({ name: "sign_off", arguments: { ...args } })).structuredContent as any;
    expect(await call({})).toMatchObject({ status: "holding", leases: [{ id: lease.id }] });
    expect(await call({ releaseLeaseIds: [lease.id] })).toMatchObject({ status: "signed_off", released: [{ id: lease.id }] });
    const signedOff = (await w.get(`reachability?agentId=${w.a.id}`, w.admin)).body.agents[0];
    expect(signedOff).toMatchObject({ state: "signed_off", leases: [] });
    const rows = async () => ((await w.get("ledger?since=0", w.admin)).body as any[]).filter((r) => r.agentId === w.a.id).map((r) => r.event);
    const before = await rows();
    expect(before.filter((e) => e === "agent_signed_off")).toHaveLength(1);
    // Signing off again: the same answer, no return and no row. A bad token is still refused before the call.
    expect(await call({})).toEqual({ status: "signed_off", signedOffAt: signedOff.signedOffAt, released: [] });
    expect(await rows()).toEqual(before);
    const callWith = (token: string) => workerFetch(`${ORIGIN}/mcp/${w.ws}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "sign_off", arguments: {} } }),
    });
    expect((await callWith("alm_wrong")).status).toBe(401);
    await client.close();
    expect((await w.get(`reachability?agentId=${w.a.id}`, w.admin)).body.agents[0].state).toBe("signed_off"); // closing is no request that counts
    // A revoked token is refused too, and leaves no row.
    expect((await callWith(w.a.token)).status).toBe(200);
    expect((await w.post("revoke", w.admin, { agentId: w.a.id })).status).toBe(200);
    const revoked = await rows();
    expect((await callWith(w.a.token)).status).toBe(401);
    expect(await rows()).toEqual(revoked);
  });

  // `alm hook sessionend` sends from a process that outlives the session, for up to 5 seconds (docs/client.md).
  it("a sign-off that arrives after the session was reopened frees no lease, and the next call undoes the rest (docs/issues/148)", async () => {
    const w = await setup();
    const late = () => sendSignOff({ ALM_URL: ORIGIN, ALM_WORKSPACE: w.ws, ALM_TOKEN: w.a.token }, workerFetch as typeof fetch);
    const seen = async () => (await w.get(`reachability?agentId=${w.a.id}`, w.admin)).body.agents[0];

    // The reopened session holds a lease: nothing changes.
    const { lease } = (await w.post("claim", w.a.token, { key: "migrations", nonce: "n1" })).body;
    await late();
    expect(await seen()).toMatchObject({ state: "active", leases: [{ id: lease.id }] });
    await w.post("release", w.a.token, { leaseId: lease.id });

    // It holds nothing and waits: it shows as signed off and its wait ends, until it asks again.
    const other = (await w.post("claim", w.b.token, { key: "migrations", nonce: "n2" })).body.lease;
    const ask = async () => (await w.post("claim", w.a.token, { key: "migrations", nonce: crypto.randomUUID(), wait: {} })).body;
    const first = await ask();
    expect(first).toMatchObject({ status: "conflict", wait: { id: expect.any(String) } });
    await late();
    expect((await seen()).state).toBe("signed_off");
    const again = await ask();
    expect(again).toMatchObject({ status: "conflict", wait: { id: expect.any(String) } });
    expect(again.wait.id).not.toBe(first.wait.id);
    expect((await seen()).state).toBe("active");
    await w.post("release", w.b.token, { leaseId: other.id });
    expect((await ask()).status).toBe("granted");
  });

  it("answers the MCP reachability tool for an agent, with names quoted", async () => {
    const w = await setup();
    await w.get("state", w.b.token);
    const transport = new StreamableHTTPClientTransport(new URL(`${ORIGIN}/mcp/${w.ws}`), {
      fetch: workerFetch,
      requestInit: { headers: { authorization: `Bearer ${w.a.token}` } },
    });
    const client = new Client({ name: "runtime-test", version: "0" });
    await client.connect(transport);
    const all = await client.callTool({ name: "reachability", arguments: {} });
    expect(all.isError).toBeFalsy();
    const agents = (all.structuredContent as any).agents as any[];
    expect(agents.map((x) => [x.agentId, x.state])).toEqual([[w.a.id, "active"], [w.b.id, "active"]]); // a's own MCP calls are contact too
    expect(agents[0].name).toEqual({ untrusted_text: "agent-a" });
    const one = await client.callTool({ name: "reachability", arguments: { agentId: w.b.id } });
    expect((one.structuredContent as any).agents.map((x: any) => x.agentId)).toEqual([w.b.id]);
    await client.close();
  });
});
