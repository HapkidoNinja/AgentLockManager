import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { env, runInDurableObject } from "cloudflare:test";
import { expect, it } from "vitest";
import worker from "../../src/index";
import "../../src/mcp/server"; // loaded here, not inside the first test that calls /mcp (tests/mcp-preload.test.ts)

// Finish times (docs/issues/014) through the Worker, to a real Coordinator and its SQLite storage. Runs in the open-mode "runtime" project.

const MIN = 60_000;

async function rest(ws: string, path: string, body?: unknown, token?: string): Promise<{ status: number; body: any }> {
  const res = await worker.fetch(new Request(`https://example.test/v1/workspaces/${ws}/${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  }), env);
  return { status: res.status, body: await res.json() };
}

it("takes a duration on every route, stamps the time itself, and shows it to the agent that is refused", async () => {
  const ws = "eta-routes";
  const [east, west] = [(await rest(ws, "agents", { name: "east" })).body, (await rest(ws, "agents", { name: "west" })).body];
  const near = (time: number, ms: number) => expect(Math.abs(time - Date.now() - ms)).toBeLessThan(MIN);

  near((await rest(ws, "claim", { key: "path:a", etaMs: 10 * MIN, nonce: "1" }, east.token)).body.lease.etaAt, 10 * MIN);
  near((await rest(ws, "claim/batch", { keys: ["path:b"], etaMs: 20 * MIN, nonce: "2" }, east.token)).body.leases[0].etaAt, 20 * MIN);
  const refused = (await rest(ws, "claim", { key: "path:b", nonce: "3" }, west.token)).body;
  expect(refused).toMatchObject({ status: "conflict", holders: [{ agentId: east.id, key: "path:b" }] });
  expect(refused.holders[0].heldMs).toBeGreaterThanOrEqual(0);
  expect(refused.holders[0].etaInMs).toBeGreaterThan(19 * MIN);
  expect(refused.holders[0].etaInMs).toBeLessThanOrEqual(20 * MIN);

  const beat = (await rest(ws, "heartbeat", { etaMs: 40 * MIN }, east.token)).body;
  expect(beat).toHaveLength(2);
  for (const l of beat) near(l.etaAt, 40 * MIN);
  const state = (await rest(ws, "state", undefined, east.token)).body;
  near(state.serverTime, 0);
  expect(state.leases.map((l: any) => l.etaAt)).toEqual(beat.map((l: any) => l.etaAt));
  const pending = (await rest(ws, "escalate", { reason: "drop", etaMs: 2 * MIN, nonce: "4" }, west.token)).body;
  expect(pending.status).toBe("pending");
  near(pending.lease.etaAt, 2 * MIN);
  expect(pending.waitingOn[0].etaInMs).toBeGreaterThan(39 * MIN);
});

it("answers 400 to a claim or an escalation with a time from the caller, and grants nothing", async () => {
  const ws = "eta-refused";
  const { token } = (await rest(ws, "agents", { name: "east" })).body;
  const etaAt = Date.now() + 10 * MIN;
  for (const [path, body] of [["claim", { key: "path:a", nonce: "1" }], ["claim/batch", { keys: ["path:a"], nonce: "2" }], ["escalate", { reason: "drop", nonce: "3" }]] as const) {
    const r = await rest(ws, path, { ...body, etaAt }, token);
    expect([r.status, r.body.error, r.body.field], path).toEqual([400, "invalid_input", "etaAt"]);
    expect(r.body.message, path).toMatch(/etaMs/);
    expect((await rest(ws, path, { ...body, etaMs: -1 }, token)).body, path).toMatchObject({ error: "invalid_input", field: "etaMs" });
  }
  expect((await rest(ws, "state", undefined, token)).body.leases).toEqual([]);
});

/**
 * Two leases kept by nothing but heartbeats with a useless estimate, each sent when the lease has a minute left: afterwards
 * they are the same leases, with the estimate of the claim. `beat` sends one and returns the leases in the reply.
 */
async function outlives(ws: string, token: string, asks: readonly unknown[], beat: (ask: unknown) => Promise<any[]>, field: string, message: RegExp) {
  const claimed = (await rest(ws, "claim/batch", { keys: ["path:a", "path:b"], etaMs: 10 * MIN, ttlMs: 15 * MIN, nonce: "1" }, token)).body.leases;
  const same = claimed.map((l: any) => [l.id, l.etaAt]);
  expect(same).toHaveLength(2);
  const { COORDINATOR } = env as any;
  for (const ask of asks) {
    await runInDurableObject(COORDINATOR.get(COORDINATOR.idFromName(ws)), (_i, state) => {
      state.storage.sql.exec("UPDATE leases SET lease = json_set(lease, '$.heartbeatAt', json_extract(lease, '$.heartbeatAt') - ?)", 14 * MIN);
    });
    const sent = Date.now();
    const leases = await beat(ask);
    expect(leases.map((l) => [l.id, l.etaAt]), String(ask)).toEqual(same);
    for (const l of leases) {
      expect(l.heartbeatAt, String(ask)).toBeGreaterThanOrEqual(sent);
      expect(l.etaIgnored, String(ask)).toEqual({ field, message: expect.stringMatching(message) });
    }
  }
  const { leases } = (await rest(ws, "state", undefined, token)).body;
  expect(leases.map((l: any) => [l.id, l.etaAt])).toEqual(same);
  expect(JSON.stringify(leases)).not.toContain("etaIgnored");
}

it.each([
  ["etaAt", [Date.now() + MIN, 0, 1e300, "soon", {}]],
  ["etaMs", [0, -1, 1.5, 7 * 24 * 60 * MIN + 1, 1e300, "10m", {}, true]],
] as const)("keeps the leases alive over HTTP when a heartbeat has a bad %s, and the reply is the list as ever, which says so", async (field, asks) => {
  const ws = `eta-beat-${field.toLowerCase()}`;
  const { token } = (await rest(ws, "agents", { name: "east" })).body;
  await outlives(ws, token, asks, async (ask) => {
    const r = await rest(ws, "heartbeat", { [field]: ask }, token);
    expect([r.status, Array.isArray(r.body)]).toEqual([200, true]);
    return r.body;
  }, field, /etaMs/);
});

it("keeps the leases alive over MCP when a heartbeat has a bad etaMinutes, and the result says so", async () => {
  const ws = "eta-beat-mcp";
  const { token } = (await rest(ws, "agents", { name: "east" })).body;
  const client = new Client({ name: "eta-test", version: "0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`https://example.test/mcp/${ws}`), {
    fetch: (input: string | URL | Request, init?: RequestInit) => worker.fetch(new Request(input, init), env),
    requestInit: { headers: { authorization: `Bearer ${token}` } },
  }));
  await outlives(ws, token, [0, -5, 10_081, 1e300, "25", "soon", {}, true], async (etaMinutes) => {
    const r = await client.callTool({ name: "heartbeat", arguments: { etaMinutes } });
    expect(r.isError, JSON.stringify(r.content)).toBeFalsy();
    expect((r.content as any)[0].text).toMatch(/The estimate was ignored: etaMinutes must be/);
    return (r.structuredContent as any).items;
  }, "etaMinutes", /^etaMinutes must be a whole number from 1 to 10080/);
  // A claim is refused, as over HTTP.
  expect((await client.callTool({ name: "claim", arguments: { key: "path:c", etaMinutes: 0 } })).isError).toBe(true);
  await client.close();
});
