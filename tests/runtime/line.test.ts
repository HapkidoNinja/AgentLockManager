import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { runCli, type CliIo } from "../../src/client/cli";
import { SqlStore } from "../../src/do/sql-store";
import worker from "../../src/index";
import "../../src/mcp/server"; // loaded here, not inside the first test that calls /mcp (tests/mcp-preload.test.ts)
import { lineSuite } from "../line.suite";
import { frames } from "./live-frames";

// The line as people and agents see it (docs/issues/014) on real SQLite, and through the Worker: HTTP, MCP, alm and the
// dashboard's live updates. Open mode.

const ORIGIN = "https://example.test";
const MIN = 60_000;
let counter = 0;

describe("the line, as shown, over SqlStore", () =>
  lineSuite((fn) => {
    const stub = env.COORDINATOR.get(env.COORDINATOR.idFromName(`line-${++counter}`));
    return runInDurableObject(stub, (_i, state) => fn(new SqlStore(state.storage)));
  }, 2));

const workerFetch = (input: string, init?: RequestInit) => worker.fetch(new Request(input, init), env);

async function workspace() {
  const name = `line-${++counter}`;
  const base = `${ORIGIN}/v1/workspaces/${name}`;
  const call = async (method: string, path: string, body?: unknown) =>
    (await (await workerFetch(`${base}/${path}`, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) })).json()) as any;
  await call("POST", "resources", { key: "db", rank: 10 });
  const agent = async (agentName: string) => (await call("POST", "agents", { name: agentName })) as { id: string; token: string };
  const [a, b, c] = [await agent("a"), await agent("b"), await agent("c")];
  const claim = (who: { id: string }, key: string, more: object = { wait: {} }) => call("POST", "claim", { agentId: who.id, key, nonce: crypto.randomUUID(), ...more });
  const live = async () => frames(await workerFetch(`${base}/live`, { headers: { upgrade: "websocket" } }));
  const alm = async (who: { token: string }, ...args: string[]) => {
    const out: string[] = [];
    const io: CliIo = { env: { ALM_URL: ORIGIN, ALM_WORKSPACE: name, ALM_TOKEN: who.token }, stdout: (t) => void out.push(t), stderr: (t) => void out.push(t), fetch: workerFetch, runCommand: async () => 0 };
    expect(await runCli(args, io)).toBe(0);
    return out.join("");
  };
  const mcp = async (who: { token: string }) => {
    const client = new Client({ name: "test", version: "1" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${ORIGIN}/mcp/${name}`), { fetch: ((url: string | URL, init?: RequestInit) => workerFetch(String(url), init)) as typeof fetch, requestInit: { headers: { authorization: `Bearer ${who.token}` } } }));
    return async (tool: string, args: object) => (await client.callTool({ name: tool, arguments: args as Record<string, unknown> })).structuredContent as any;
  };
  return { call, a, b, c, claim, live, alm, mcp };
}

describe("the line through the Worker", () => {
  it("is the same in a reply, in the state, over MCP, in alm and on the dashboard", async () => {
    const w = await workspace();
    const { lease } = await w.claim(w.a, "db", { etaMs: 12 * MIN });
    const first = await w.claim(w.b, "db");
    expect(first.wait).toMatchObject({ place: 1, estimate: { inMs: expect.any(Number) } });
    expect(first.wait.estimate).not.toHaveProperty("notBefore");
    const mcp = await w.mcp(w.c);
    const second = await mcp("claim", { key: "db", wait: {} });
    expect(second.wait).toMatchObject({ place: 2, estimate: { inMs: expect.any(Number), notBefore: true } });
    const line = [{ agentId: w.b.id, place: 1, estimate: { at: lease.etaAt } }, { agentId: w.c.id, place: 2, behind: first.wait.id, estimate: { at: lease.etaAt, notBefore: true } }];
    expect((await w.call("GET", "state")).waits).toMatchObject(line);
    expect((await mcp("state", {})).waits).toMatchObject(line);
    const shown = (await w.alm(w.a, "line")).split("\n");
    expect(shown[0]).toMatch(new RegExp(`^place 1: ${w.b.id} for db \\(exclusive\\), has waited \\ds; in its way: ${w.a.id} on db \\(expects to be done in 1[12]m\\); expected in about 1[12]m$`));
    expect(shown[1]).toMatch(new RegExp(`^place 2: ${w.c.id} for db .*; behind ${w.b.id}; not before about 1[12]m from now$`));

    const ws = await w.live();
    expect(await ws.next()).toMatchObject({ type: "snapshot", waits: line });
    // Who is refused, and a release, make a frame: with the new line, and for whom the resource is kept.
    await w.claim(w.c, "db");
    expect(await ws.until((f) => f.type === "events")).toMatchObject({ waits: line });
    await w.call("POST", "release", { agentId: w.a.id, leaseId: lease.id });
    const freed = await ws.until((f) => f.type === "events" && f.leases.length === 0);
    const until = expect.any(Number);
    expect(freed).toMatchObject({ waits: [{ agentId: w.b.id, next: true, place: 1 }, { agentId: w.c.id, place: 2, estimate: { unknown: "others_first" } }], kept: [{ key: "db", agentId: w.b.id, waitId: first.wait.id, until }] });
    expect(freed.kept[0].until - freed.serverTime).toBeGreaterThan(MIN);
    expect(freed.waits[0]).not.toHaveProperty("estimate");
    expect(await w.alm(w.a, "line")).toMatch(new RegExp(`^next: ${w.b.id} .*\\nplace 2: ${w.c.id} .*\\ndb is free, but kept for ${w.b.id} for [12]m more`));
    ws.ws.close();
  });

  it("has a row on the dashboard for a file that nobody defined, when it is kept or only others are in the way", async () => {
    const w = await workspace();
    const { lease } = await w.claim(w.a, "path:src/", {});
    await w.claim(w.b, "path:src/");
    await w.claim(w.c, "path:src/x.ts");
    const ws = await w.live();
    const rows = (f: any) => f.resources.map((r: any) => [r.key, r.rank, r.waited]);
    // While the directory is held, both are shown there.
    expect(rows(await ws.next())).toEqual([["path:src/", 0, undefined], ["db", 10, undefined]]);
    await w.call("POST", "release", { agentId: w.a.id, leaseId: lease.id });
    const freed = await ws.until((f) => f.leases?.length === 0);
    expect(rows(freed)).toEqual([["path:src/", 0, true], ["path:src/x.ts", 0, true], ["db", 10, undefined]]);
    expect(freed.kept.map((k: any) => [k.key, k.agentId])).toEqual([["path:src/", w.b.id], ["path:src/x.ts", w.b.id]]);
    await w.call("POST", "settings", { waitQueue: "off" });
    const off = await ws.until((f) => f.events?.some((e: any) => e.event === "settings_changed"));
    expect(off).not.toHaveProperty("kept");
    expect(rows(off)).toHaveLength(3); // they still wait
    for (const x of off.waits) for (const none of ["place", "noPlace", "next", "behind"]) expect(x).not.toHaveProperty(none);
    ws.ws.close();
  });
});
