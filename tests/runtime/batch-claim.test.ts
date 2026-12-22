import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { env } from "cloudflare:test";
import { expect, it } from "vitest";
import worker from "../../src/index";
import "../../src/mcp/server"; // loaded here, not inside the first test that calls /mcp (tests/mcp-preload.test.ts)

// Batch claims and the key order (docs/issues/096), end to end: MCP and REST through the Worker
// to a real Coordinator and its SQLite storage. Runs in the open-mode "runtime" project.

const ORIGIN = "https://example.test";

function workerFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  return worker.fetch(new Request(input, init), env);
}

async function connect(ws: string, token?: string): Promise<Client> {
  const transport = new StreamableHTTPClientTransport(new URL(`${ORIGIN}/mcp/${ws}`), {
    fetch: workerFetch,
    requestInit: token === undefined ? undefined : { headers: { authorization: `Bearer ${token}` } },
  });
  const client = new Client({ name: "runtime-test", version: "0" });
  await client.connect(transport);
  return client;
}

async function rest(ws: string, path: string, body?: unknown, token?: string): Promise<{ status: number; body: any }> {
  const res = await workerFetch(`${ORIGIN}/v1/workspaces/${ws}/${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

const call = async (client: Client, name: string, args: Record<string, unknown>) => (await client.callTool({ name, arguments: args })).structuredContent as any;

const DOGFOOD = ["path:README.md", "path:docs/design.md", "path:tests/runtime/x", "path:tests/runtime-operator/y", "path:src/index.ts"];
const ORDER = ["path:docs/design.md", "path:README.md", "path:src/index.ts", "path:tests/runtime/x", "path:tests/runtime-operator/y"];

async function setup(ws: string) {
  // A case-insensitive workspace, like the one the issue was found in.
  expect((await rest(ws, "settings", { pathCase: "insensitive" })).body).toMatchObject({ status: "updated" });
  const admin = await connect(ws);
  const east = await call(admin, "register", { name: "east" });
  const west = await call(admin, "register", { name: "west" });
  await admin.close();
  return { east, west };
}

it("MCP claim_batch grants the dogfood set, given in any order, without rank_violation", async () => {
  const ws = "batch-mcp-grant";
  const { east } = await setup(ws);
  const client = await connect(ws, east.token);
  for (const keys of [DOGFOOD, [...DOGFOOD].reverse(), [...DOGFOOD].sort()]) {
    const r = await call(client, "claim_batch", { keys, ttlSeconds: 7200, purpose: "east #96 batch claim" });
    expect(r.status).toBe("granted");
    expect(r.leases.map((l: any) => l.key)).toEqual(ORDER);
    const tokens = r.leases.map((l: any) => l.fencingToken);
    expect(tokens).toEqual([...tokens].sort((a: number, b: number) => a - b));
    expect(new Set(tokens).size).toBe(5);
    expect(r.leases[0].purpose).toEqual({ untrusted_text: "east #96 batch claim" }); // agent text stays quoted
    for (const l of r.leases) await call(client, "release", { leaseId: l.id });
  }
  const ledger = await call(client, "ledger", {});
  expect(ledger.items.filter((e: any) => e.event === "claim_denied")).toEqual([]);
  expect(ledger.items.filter((e: any) => e.event === "claim_granted")).toHaveLength(15);
  await client.close();
});

it("MCP claim_batch: one conflicting key means nothing is held, and the reply names the holder", async () => {
  const ws = "batch-mcp-conflict";
  const { east, west } = await setup(ws);
  const westClient = await connect(ws, west.token);
  expect((await call(westClient, "claim", { key: "path:tests/runtime-operator/y" })).status).toBe("granted");

  const client = await connect(ws, east.token);
  const r = await call(client, "claim_batch", { keys: DOGFOOD });
  expect(r).toMatchObject({ status: "conflict", failedKey: "path:tests/runtime-operator/y", order: ORDER, holders: [{ agentId: west.id, key: "path:tests/runtime-operator/y" }] });
  const state = await call(client, "state", {});
  expect(state.leases.filter((l: any) => l.agentId === east.id)).toEqual([]);
  const ledger = await call(client, "ledger", {});
  const mine = ledger.items.filter((e: any) => e.agentId === east.id && e.event.startsWith("claim"));
  expect(mine.map((e: any) => [e.event, e.key])).toEqual([["claim_denied", "path:tests/runtime-operator/y"]]);
  expect(mine[0].detail).toEqual({ untrusted_text: "conflict; batch of 5: nothing granted" });
  await client.close();
  await westClient.close();
});

it("MCP sort_keys and a single claim's rank_violation message show ALM's order", async () => {
  const ws = "batch-mcp-sort";
  const { east } = await setup(ws);
  const client = await connect(ws, east.token);
  const sorted = await call(client, "sort_keys", { keys: [...DOGFOOD, "nope"] });
  expect(sorted.order.map((o: any) => o.key)).toEqual(ORDER);
  expect(sorted.invalid).toEqual([{ key: "nope", status: "unknown_resource" }]);

  expect((await call(client, "claim", { key: "path:README.md" })).status).toBe("granted");
  const refused = await call(client, "claim", { key: "path:docs/design.md" });
  expect(refused).toMatchObject({ status: "rank_violation", requested: { key: "path:docs/design.md" }, highestHeld: { key: "path:README.md" } });
  expect(refused.message).toMatch(/^path:docs\/design\.md should have come first: it sorts before path:README\.md, which you hold\./);
  await client.close();
});

it("REST: POST claim/batch and POST sort, with the agent taken from the token", async () => {
  const ws = "batch-rest";
  const { east, west } = await setup(ws);
  const granted = await rest(ws, "claim/batch", { keys: [...DOGFOOD].reverse(), nonce: "b1" }, east.token);
  expect(granted.status).toBe(200);
  expect(granted.body.leases.map((l: any) => [l.key, l.agentId])).toEqual(ORDER.map((k) => [k, east.id]));
  // A retry with the same nonce returns the same reply.
  expect((await rest(ws, "claim/batch", { keys: [...DOGFOOD].reverse(), nonce: "b1" }, east.token)).body).toEqual(granted.body);

  const conflict = await rest(ws, "claim/batch", { keys: ["path:README.md"], nonce: "b2" }, west.token);
  expect(conflict.body).toMatchObject({ status: "conflict", failedKey: "path:README.md", holders: [{ agentId: east.id }] });

  expect((await rest(ws, "sort", { keys: DOGFOOD })).body.order.map((o: any) => o.key)).toEqual(ORDER);
  expect((await rest(ws, "claim/batch", { nonce: "b3" }, east.token)).status).toBe(400);
  expect(await rest(ws, "claim/batch", { keys: [], nonce: "b4" }, east.token)).toMatchObject({ status: 400, body: { error: "invalid_input", field: "keys" } });
});
