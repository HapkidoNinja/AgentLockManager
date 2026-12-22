import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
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
