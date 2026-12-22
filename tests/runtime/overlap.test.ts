import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import worker from "../../src/index";
import "../../src/mcp/server"; // loaded here, not inside the first test that calls /mcp (tests/mcp-preload.test.ts)
import { signWebhookBody } from "../../src/github/signature";

// Runs in the "runtime" project: open mode, and no GitHub App secrets bound.
// Overlap-aware holders (GET holders, MCP who_holds) and the absent webhook (docs/issues/007).

const ORIGIN = "https://example.test";
let counter = 0;

function workerFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  return worker.fetch(new Request(input, init), env);
}

async function call(ws: string, method: string, path: string, body?: unknown) {
  const res = await workerFetch(`${ORIGIN}/v1/workspaces/${ws}/${path}`, {
    method,
    headers: body === undefined ? {} : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as any };
}

async function setup() {
  const ws = `overlap-${++counter}`;
  const a = (await call(ws, "POST", "agents", { name: "a" })).body;
  const b = (await call(ws, "POST", "agents", { name: "b" })).body;
  expect((await call(ws, "POST", "claim", { agentId: a.id, key: "path:src/api/", purpose: "api work", nonce: "1" })).body.status).toBe("granted");
  expect((await call(ws, "POST", "claim", { agentId: b.id, key: "path:docs/readme.md", nonce: "2" })).body.status).toBe("granted");
  return { ws, a, b };
}

describe("GET holders", () => {
  it("lists live leases on overlapping path keys", async () => {
    const { ws, a, b } = await setup();
    const q = async (key: string) => (await call(ws, "GET", `holders?key=${encodeURIComponent(key)}`)).body.map((l: any) => [l.key, l.agentId]);
    expect(await q("path:src/api/user.ts")).toEqual([["path:src/api/", a.id]]);
    expect(await q("path:src/")).toEqual([["path:src/api/", a.id]]);
    // A directory lease covers every file under it, so a glob over all .md files overlaps it too.
    expect(await q("path:**/*.md")).toEqual([["path:docs/readme.md", b.id], ["path:src/api/", a.id]]);
    expect(await q("path:docs/*.txt")).toEqual([]);
    expect(await q("path:lib/")).toEqual([]);
  });

  it("refuses a missing or invalid key", async () => {
    const { ws } = await setup();
    expect((await call(ws, "GET", "holders")).status).toBe(400);
    expect((await call(ws, "GET", `holders?key=${encodeURIComponent("path:a/../b")}`)).status).toBe(400);
  });
});

describe("MCP who_holds", () => {
  it("finds the holder of a directory from a file inside it", async () => {
    const { ws, a, b } = await setup();
    const transport = new StreamableHTTPClientTransport(new URL(`${ORIGIN}/mcp/${ws}`), {
      fetch: workerFetch,
      requestInit: { headers: { authorization: `Bearer ${b.token}` } },
    });
    const client = new Client({ name: "runtime-test", version: "0" });
    await client.connect(transport);
    const who = (await client.callTool({ name: "who_holds", arguments: { key: "path:src/api/user.ts" } })).structuredContent as any;
    expect(who.key).toBe("path:src/api/user.ts");
    expect(who.leases).toHaveLength(1);
    expect(who.leases[0]).toMatchObject({ key: "path:src/api/", agentId: a.id, purpose: { untrusted_text: "api work" } });
    await client.close();
  });
});

describe("GitHub webhook without the App configured", () => {
  it("does not exist", async () => {
    const body = JSON.stringify({ zen: "hello" });
    const res = await workerFetch(`${ORIGIN}/github/webhook`, {
      method: "POST",
      headers: { "x-github-event": "ping", "x-hub-signature-256": await signWebhookBody("anything", body) },
      body,
    });
    expect(res.status).toBe(404);
  });
});
