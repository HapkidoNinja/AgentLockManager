import { env } from "cloudflare:test";
import { expect, it } from "vitest";
import worker from "../../src/index";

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

it("answers 400 to a time from the caller, on every route, and grants nothing", async () => {
  const ws = "eta-refused";
  const { token } = (await rest(ws, "agents", { name: "east" })).body;
  const etaAt = Date.now() + 10 * MIN;
  for (const [path, body] of [["claim", { key: "path:a", nonce: "1" }], ["claim/batch", { keys: ["path:a"], nonce: "2" }], ["heartbeat", {}], ["escalate", { reason: "drop", nonce: "3" }]] as const) {
    const r = await rest(ws, path, { ...body, etaAt }, token);
    expect([r.status, r.body.error, r.body.field], path).toEqual([400, "invalid_input", "etaAt"]);
    expect(r.body.message, path).toMatch(/etaMs/);
    expect((await rest(ws, path, { ...body, etaMs: -1 }, token)).body, path).toMatchObject({ error: "invalid_input", field: "etaMs" });
  }
  expect((await rest(ws, "state", undefined, token)).body.leases).toEqual([]);
});
