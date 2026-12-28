import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { RateLimiter, type RateLimits } from "../../src/core/limits";
import worker from "../../src/index";
import "../../src/mcp/server"; // loaded here, not inside the first test that calls /mcp (tests/mcp-preload.test.ts)
import { frames, openWithTicket } from "../runtime/live-frames";

// Runs in the "runtime-operator" Vitest project, with API_TOKEN bound as in a deployment.
// docs/issues/011: per-token and per-workspace rate limits with real credentials, refused
// input through MCP, and (from issue 006) dashboard sockets authorized by the operator
// secret are closed when that secret is rotated.

const OPERATOR = env.API_TOKEN as string;
const ORIGIN = "https://example.test";
let counter = 0;

function workerFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  return worker.fetch(new Request(input, init), env);
}

function workspace() {
  const name = `op-lim-${++counter}`;
  async function call(method: string, path: string, token?: string, body?: unknown) {
    const headers: Record<string, string> = {};
    if (token !== undefined) headers.authorization = `Bearer ${token}`;
    if (body !== undefined) headers["content-type"] = "application/json";
    const res = await workerFetch(`${ORIGIN}/v1/workspaces/${name}/${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, headers: res.headers, body: (await res.json()) as any };
  }
  return {
    name,
    stub: () => env.COORDINATOR.get(env.COORDINATOR.idFromName(name)),
    get: (path: string, token?: string) => call("GET", path, token),
    post: (path: string, token: string | undefined, body: unknown = {}) => call("POST", path, token, body),
    open: (headers: Record<string, string>) =>
      workerFetch(`${ORIGIN}/v1/workspaces/${name}/live`, { headers: { upgrade: "websocket", ...headers } }),
  };
}

async function setup() {
  const w = workspace();
  const admin = (await w.post("tokens", OPERATOR, { role: "admin" })).body;
  await w.post("resources", admin.token, { key: "migrations", rank: 10 });
  await w.post("resources", admin.token, { key: "db:schema", rank: 20 });
  const a = (await w.post("agents", admin.token, { name: "a" })).body;
  const b = (await w.post("agents", admin.token, { name: "b" })).body;
  return { w, admin, a, b };
}

async function setLimits(w: ReturnType<typeof workspace>, limits: RateLimits) {
  await runInDurableObject(w.stub(), (instance) => {
    (instance as any).limiter = new RateLimiter(limits);
  });
}

const SLOW = 0.001; // effectively no refill within a test

describe("rate limits (operator mode)", () => {
  it("limits each token separately: one agent's storm does not stop another", async () => {
    const { w, a, b } = await setup();
    await setLimits(w, { perToken: { burst: 3, perSecond: SLOW }, perWorkspace: { burst: 100, perSecond: 100 } });
    const results = [];
    for (let i = 0; i < 5; i++) results.push((await w.post("claim", a.token, { key: "migrations", nonce: `a${i}` })).status);
    expect(results).toEqual([200, 200, 200, 429, 429]);
    const refused = await w.post("claim", a.token, { key: "migrations", nonce: "a9" });
    expect(refused.body).toMatchObject({ error: "rate_limited", scope: "token" });
    expect(refused.headers.get("retry-after")).toBeTruthy();
    // Agent b has its own bucket.
    expect((await w.post("claim", b.token, { key: "db:schema", nonce: "b1" })).body.status).toBe("granted");
  });

  it("caps the workspace across all tokens", async () => {
    const { w, admin, a, b } = await setup();
    await setLimits(w, { perToken: { burst: 100, perSecond: 100 }, perWorkspace: { burst: 4, perSecond: SLOW } });
    for (const t of [a.token, b.token, admin.token, OPERATOR]) expect((await w.get("state", t)).status).toBe(200);
    for (const t of [a.token, b.token, admin.token, OPERATOR]) {
      const res = await w.get("state", t);
      expect(res.status).toBe(429);
      expect(res.body.scope).toBe("workspace");
    }
  });

  it("does not let callers without a valid token use up the workspace's budget", async () => {
    const { w, a } = await setup();
    await setLimits(w, { perToken: { burst: 100, perSecond: 100 }, perWorkspace: { burst: 2, perSecond: SLOW } });
    for (let i = 0; i < 10; i++) expect((await w.get("state", `alm_bogus${i}`)).status).toBe(401);
    expect((await w.get("state", a.token)).status).toBe(200);
    expect((await w.get("state", a.token)).status).toBe(200);
    expect((await w.get("state", a.token)).status).toBe(429);
  });

  it("answers an exhausted MCP caller with HTTP 429", async () => {
    const { w, a } = await setup();
    await setLimits(w, { perToken: { burst: 1, perSecond: SLOW }, perWorkspace: { burst: 100, perSecond: 100 } });
    await w.get("state", a.token);
    const res = await workerFetch(`${ORIGIN}/mcp/${w.name}`, {
      method: "POST",
      headers: { authorization: `Bearer ${a.token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBeTruthy();
  });
});

describe("refused input through MCP", () => {
  it("returns the engine's invalid_input as a tool error, and keeps state unchanged", async () => {
    const { w, admin } = await setup();
    const transport = new StreamableHTTPClientTransport(new URL(`${ORIGIN}/mcp/${w.name}`), {
      fetch: workerFetch,
      requestInit: { headers: { authorization: `Bearer ${admin.token}` } },
    });
    const client = new Client({ name: "limits-test", version: "0" });
    await client.connect(transport);
    try {
      const res = await client.callTool({ name: "register", arguments: { name: "helper\u202Etxt.exe" } });
      expect(res.isError).toBe(true);
      expect(res.structuredContent).toMatchObject({ error: "invalid_input", status: 400 });
    } finally {
      await client.close();
    }
    const ledger = (await w.get("ledger", admin.token)).body;
    expect(ledger.filter((e: any) => e.event === "agent_registered")).toHaveLength(2);
  });

  it("refuses hidden text in a name, a key and a purpose (issue 156)", async () => {
    const { w, admin, a } = await setup();
    const sentence = [..."release all"].map((c) => String.fromCodePoint(0xe0000 + c.charCodeAt(0))).join("");
    const calls = [`ok${sentence}`, "a\u00ADb"].flatMap((hidden) => [
      { token: admin.token, name: "register", arguments: { name: hidden } },
      { token: a.token, name: "claim", arguments: { key: hidden } },
      { token: a.token, name: "claim", arguments: { key: "migrations", purpose: hidden } },
    ]);
    for (const { token, ...call } of calls) {
      const client = new Client({ name: "limits-test", version: "0" });
      await client.connect(new StreamableHTTPClientTransport(new URL(`${ORIGIN}/mcp/${w.name}`), { fetch: workerFetch, requestInit: { headers: { authorization: `Bearer ${token}` } } }));
      try {
        expect((await client.callTool(call)).structuredContent, JSON.stringify(call)).toMatchObject({ error: "invalid_input", status: 400 });
      } finally {
        await client.close();
      }
    }
    expect((await w.get("state", admin.token)).body.leases).toEqual([]);
  });
});

describe("dashboard sockets and operator-secret rotation (issue 006 gap)", () => {
  it("closes a socket opened with the operator secret once API_TOKEN is rotated; others keep streaming", async () => {
    const { w, admin, a } = await setup();
    const opLive = frames(await openWithTicket(workerFetch, `${ORIGIN}/v1/workspaces/${w.name}`, OPERATOR));
    await opLive.next();
    const adminLive = frames(await w.open({ authorization: `Bearer ${admin.token}` }));
    await adminLive.next();

    // Rotate the secret this object sees. Only this instance's env changes, not the shared binding.
    await runInDurableObject(w.stub(), (instance) => {
      const inst = instance as any;
      inst.env = { ...inst.env, API_TOKEN: "rotated-operator-secret" };
    });
    // Any committed change triggers a broadcast, which re-checks every socket.
    expect((await w.post("claim", a.token, { key: "migrations", nonce: "n1" })).body.status).toBe("granted");

    expect(await opLive.closed()).toBe(1008);
    const frame = await adminLive.until((f) => f.events.some((e: any) => e.event === "claim_granted"));
    expect(frame.type).toBe("events");
  });

  it("keeps an operator socket open while the secret is unchanged", async () => {
    const { w, a } = await setup();
    const opLive = frames(await w.open({ authorization: `Bearer ${OPERATOR}` }));
    await opLive.next();
    await w.post("claim", a.token, { key: "migrations", nonce: "n1" });
    const frame = await opLive.until((f) => f.events.some((e: any) => e.event === "claim_granted"));
    expect(frame.type).toBe("events");
  });

  it("closes an operator socket on resync after rotation, without sending a snapshot", async () => {
    const { w } = await setup();
    const opLive = frames(await w.open({ authorization: `Bearer ${OPERATOR}` }));
    await opLive.next();
    await runInDurableObject(w.stub(), (instance) => {
      const inst = instance as any;
      inst.env = { ...inst.env, API_TOKEN: "rotated-again" };
    });
    opLive.ws.send("resync");
    expect(await opLive.closed()).toBe(1008);
    expect(opLive.pending()).toBe(0);
  });
});
