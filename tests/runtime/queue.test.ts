import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { env, evictDurableObject, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { AlmClient } from "../../src/client/client";
import { SqlStore } from "../../src/do/sql-store";
import worker from "../../src/index";
import "../../src/mcp/server"; // loaded here, not inside the first test that calls /mcp (tests/mcp-preload.test.ts)
import { queueSuite } from "../queue.suite";

// The wait queue (docs/issues/013) on real SQLite, and through the Worker: HTTP, a restart, the setting, the client and MCP.
// Open mode. Who may change the setting is in tests/runtime-operator/auth.test.ts.

const ORIGIN = "https://example.test";
let counter = 0;

describe("the wait queue over SqlStore", () =>
  queueSuite((fn) => {
    const stub = env.COORDINATOR.get(env.COORDINATOR.idFromName(`queue-${++counter}`));
    return runInDurableObject(stub, (_i, state) => fn(new SqlStore(state.storage)));
  }, { walks: 4, scripts: 3, states: 120 }));

const workerFetch = (input: string, init?: RequestInit) => worker.fetch(new Request(input, init), env);

async function workspace() {
  const name = `queue-${++counter}`;
  const stub = env.COORDINATOR.get(env.COORDINATOR.idFromName(name));
  async function call(method: string, path: string, body?: unknown) {
    const res = await workerFetch(`${ORIGIN}/v1/workspaces/${name}/${path}`, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, body: (await res.json()) as any };
  }
  const post = async (path: string, body: unknown) => (await call("POST", path, body)).body;
  const get = async (path: string) => (await call("GET", path)).body;
  for (const [key, rank] of [["db", 10], ["docs", 20]] as const) await post("resources", { key, rank });
  const agent = async (agentName: string) => {
    const { id, token } = await post("agents", { name: agentName });
    return { id: id as string, token: token as string, client: new AlmClient({ baseUrl: ORIGIN, workspace: name, token, fetch: workerFetch }) };
  };
  const [a, b, c] = [await agent("a"), await agent("b"), await agent("c")];
  const claim = (who: { id: string }, key: string, more: object = { wait: {} }) => post("claim", { agentId: who.id, key, nonce: crypto.randomUUID(), ...more });
  const mcp = async (who: { token: string }) => {
    const client = new Client({ name: "test", version: "1" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${ORIGIN}/mcp/${name}`), { fetch: ((url: string | URL, init?: RequestInit) => workerFetch(String(url), init)) as typeof fetch, requestInit: { headers: { authorization: `Bearer ${who.token}` } } }));
    return async (tool: string, args: object) => (await client.callTool({ name: tool, arguments: args as Record<string, unknown> })).structuredContent as any;
  };
  return { stub, call, post, get, a, b, c, claim, mcp };
}

describe("the wait queue through the Worker", () => {
  it("keeps a freed key for the first to wait, also after a restart, and counts the refusal as a conflict", async () => {
    const w = await workspace();
    const { lease } = await w.claim(w.a, "db", {});
    const first = await w.claim(w.b, "db");
    expect(first).toMatchObject({ status: "conflict", holders: [{ agentId: w.a.id }], wait: { place: 1 } });
    expect(await w.claim(w.c, "db")).toMatchObject({ holders: [{ agentId: w.a.id }], ahead: [{ agentId: w.b.id, key: "db", mode: "exclusive", next: false }], wait: { place: 2 } });
    await w.post("release", { agentId: w.a.id, leaseId: lease.id });
    await evictDurableObject(w.stub);
    const kept = await w.call("POST", "claim", { agentId: w.c.id, key: "db", nonce: "n1", wait: {} });
    expect(kept).toEqual({
      status: 200,
      body: { status: "conflict", holders: [], ahead: [{ agentId: w.b.id, key: "db", mode: "exclusive", waitedMs: expect.any(Number), next: true, expiresInMs: expect.any(Number) }], wait: expect.objectContaining({ place: 2 }) },
    });
    expect((await w.get("state")).leases).toEqual([]);
    expect(await w.claim(w.b, "db")).toMatchObject({ status: "granted" });
    expect((await w.get("metrics?days=7")).totals).toMatchObject({ conflictsRefused: 3 });
    expect(await w.get("verify")).toMatchObject({ ok: true });
  });

  it("is turned off and on with one setting, which takes effect at once", async () => {
    const w = await workspace();
    expect((await w.get("settings")).waitQueue).toBe("on");
    const { lease } = await w.claim(w.a, "db", {});
    await w.claim(w.b, "db");
    await w.post("release", { agentId: w.a.id, leaseId: lease.id });
    expect(await w.claim(w.c, "db", {})).toMatchObject({ status: "conflict", holders: [] });
    expect(await w.call("POST", "settings", { waitQueue: "maybe" })).toMatchObject({ status: 400, body: { error: "invalid_input", field: "waitQueue" } });
    expect(await w.post("settings", { waitQueue: "off" })).toEqual({ status: "updated", waitQueue: "off" });
    const taken = await w.claim(w.c, "db", {});
    expect(taken).toMatchObject({ status: "granted" });
    expect((await w.get("state")).waits).toMatchObject([{ agentId: w.b.id, blockedBy: [{ leaseId: taken.lease.id }] }]); // it still waits
    expect(await w.post("settings", { waitQueue: "on" })).toEqual({ status: "updated", waitQueue: "on" });
    await w.post("release", { agentId: w.c.id, leaseId: taken.lease.id });
    expect(await w.claim(w.a, "db", {})).toMatchObject({ status: "conflict", ahead: [{ agentId: w.b.id }] });
  });

  it("serves clients that wait in the order in which they began", async () => {
    const w = await workspace();
    const held = await w.a.client.claim("db");
    if (held.status !== "granted") throw new Error(held.status);
    const order: string[] = [];
    const wait = async (name: "b" | "c") => {
      const r = await w[name].client.claimAndWait("db", { waitMs: 20_000, pollMs: name === "b" ? 60 : 5 }); // c asks far more often
      if (r.status !== "granted") throw new Error(r.status);
      order.push(name);
      await w[name].client.release(r.lease.id);
    };
    const listed = async (n: number) => { while ((await w.get("state")).waits.length < n) await new Promise((r) => setTimeout(r, 5)); };
    const b = wait("b");
    await listed(1);
    const c = wait("c");
    await listed(2);
    await w.a.client.release(held.lease.id);
    await Promise.all([b, c]);
    expect(order).toEqual(["b", "c"]);
  });

  it("tells an agent over MCP who goes first, and refuses a batch that can never be granted", async () => {
    const w = await workspace();
    const [b, c] = [await w.mcp(w.b), await w.mcp(w.c)];
    const { lease } = await w.claim(w.a, "db", {});
    expect(await b("claim", { key: "db", wait: {} })).toMatchObject({ status: "conflict", wait: { place: 1 } });
    await w.post("release", { agentId: w.a.id, leaseId: lease.id });
    expect(await c("claim_batch", { keys: ["docs", "db"], wait: {} })).toMatchObject({ status: "conflict", failedKey: "db", holders: [], ahead: [{ agentId: w.b.id, next: true }], wait: { place: 2 } });
    const impossible = await c("claim_batch", { keys: ["db", "path:src/", "path:src/a.ts"], wait: {} });
    expect(impossible).toMatchObject({ status: "rank_violation", failedKey: "path:src/a.ts", message: expect.stringContaining("same batch") });
    expect(impossible).not.toHaveProperty("wait");
    expect((await b("state", {})).waits).toHaveLength(2); // b's, and that of c's first batch
    expect(await b("claim", { key: "db", wait: {} })).toMatchObject({ status: "granted" });
  });
});
