import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import worker from "../../src/index";
import "../../src/mcp/server"; // loaded here, not inside the first test that calls /mcp (tests/mcp-preload.test.ts)

// Runs in the "runtime" project: open mode. Fence validation for writes through the Worker
// (POST fence, MCP validate_fence; docs/issues/036). The rules are tested over both stores in
// tests/fence.suite.ts; this checks the routes reach them.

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
  const ws = `fence-${++counter}`;
  const a = (await call(ws, "POST", "agents", { name: "a" })).body;
  const b = (await call(ws, "POST", "agents", { name: "b" })).body;
  const claimed = (await call(ws, "POST", "claim", { agentId: a.id, key: "path:src/api/", nonce: "1" })).body;
  expect(claimed.status).toBe("granted");
  return { ws, a, b, lease: claimed.lease };
}

describe("POST fence", () => {
  it("accepts the token of a covering path lease and names it", async () => {
    const { ws, a, lease } = await setup();
    const r = await call(ws, "POST", "fence", { key: "path:src/api/user.ts", fencingToken: lease.fencingToken });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({
      key: "path:src/api/user.ts",
      fencingToken: lease.fencingToken,
      valid: true,
      lease: { id: lease.id, key: "path:src/api/", agentId: a.id, mode: "exclusive", fencingToken: lease.fencingToken },
    });
    const wider = await call(ws, "POST", "fence", { key: "path:src/", fencingToken: lease.fencingToken });
    expect(wider.body).toMatchObject({ valid: false, problem: "not_covering" });
  });

  it("refuses a token superseded by a newer overlapping lease", async () => {
    const { ws, a, b, lease } = await setup();
    expect((await call(ws, "POST", "release", { agentId: a.id, leaseId: lease.id })).body).toEqual({ released: true });
    const next = (await call(ws, "POST", "claim", { agentId: b.id, key: "path:src/api/user.ts", nonce: "2" })).body;
    expect(next.status).toBe("granted");
    const r = await call(ws, "POST", "fence", { key: "path:src/api/user.ts", fencingToken: lease.fencingToken });
    expect(r.body).toEqual({
      key: "path:src/api/user.ts",
      fencingToken: lease.fencingToken,
      valid: false,
      problem: "superseded",
      currentToken: next.lease.fencingToken,
    });
  });

  it("is read-only and refuses bad input", async () => {
    const { ws, lease } = await setup();
    const before = (await call(ws, "GET", "ledger")).body.length;
    await call(ws, "POST", "fence", { key: "path:src/api/a.ts", fencingToken: lease.fencingToken });
    expect((await call(ws, "GET", "ledger")).body.length).toBe(before);
    expect((await call(ws, "POST", "fence", { key: "path:a/../b", fencingToken: 1 })).status).toBe(400);
    expect((await call(ws, "POST", "fence", { key: "path:src/a.ts", fencingToken: "1" })).body).toMatchObject({ error: "invalid_input", field: "fencingToken" });
    expect((await call(ws, "POST", "fence", { fencingToken: 1 })).status).toBe(400);
  });
});

describe("MCP validate_fence", () => {
  it("validates a write under a covering lease", async () => {
    const { ws, a, b, lease } = await setup();
    const transport = new StreamableHTTPClientTransport(new URL(`${ORIGIN}/mcp/${ws}`), {
      fetch: workerFetch,
      requestInit: { headers: { authorization: `Bearer ${b.token}` } },
    });
    const client = new Client({ name: "runtime-test", version: "0" });
    await client.connect(transport);
    const ok = await client.callTool({ name: "validate_fence", arguments: { key: "path:src/api/user.ts", fencingToken: lease.fencingToken } });
    expect(ok.isError).toBeFalsy();
    expect(ok.structuredContent).toMatchObject({ valid: true, lease: { key: "path:src/api/", agentId: a.id } });
    const stale = await client.callTool({ name: "validate_fence", arguments: { key: "path:src/api/user.ts", fencingToken: lease.fencingToken + 100 } });
    expect(stale.structuredContent).toMatchObject({ valid: false, problem: "not_held", currentToken: lease.fencingToken });
    await client.close();
  });
});
