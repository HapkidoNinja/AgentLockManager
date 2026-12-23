import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { AlmClient } from "../../src/client/client";
import type { LedgerEvent } from "../../src/core/types";
import { SqlStore } from "../../src/do/sql-store";
import worker from "../../src/index";
import "../../src/mcp/server"; // loaded here, not inside the first test that calls /mcp (tests/mcp-preload.test.ts)

// The lease mode and a takeover's previous lease (docs/issues/128) through the real Worker and
// SQLite, in open mode. What each row records is tested over both stores in tests/ledger-mode.suite.ts.

const BASE = "https://example.test";
const MIN = 60_000;
const workerFetch = (input: string | URL | Request, init?: RequestInit) => worker.fetch(new Request(input, init), env);

async function setup(name: string) {
  const make = (token?: string) => new AlmClient({ baseUrl: BASE, workspace: name, token, fetch: workerFetch });
  const admin = make();
  await admin.defineResource({ key: "migrations", rank: 10 });
  const stub = env.COORDINATOR.get(env.COORDINATOR.idFromName(name));
  const enrol = async (agent: string) => {
    const a = await admin.registerAgent({ name: agent });
    return { ...a, client: make(a.token) };
  };
  const get = async (path: string) => (await (await workerFetch(`${BASE}/v1/workspaces/${name}/${path}`)).json()) as any;
  return { admin, stub, enrol, get };
}

describe("lease mode in the ledger through the Worker (issue 128)", () => {
  it("returns mode and previous over HTTP, the client and MCP", async () => {
    const w = await setup("ledger-mode-read");
    const a = await w.enrol("a");
    const b = await w.enrol("b");
    const held = await a.client.claim("migrations", { mode: "shared" });
    if (held.status !== "granted") throw new Error(`expected a grant, got ${held.status}`);
    // The holder went quiet: its stored heartbeat is moved back, as time passing would.
    await runInDurableObject(w.stub, (_i, state) => {
      new SqlStore(state.storage).putLease({ ...held.lease, heartbeatAt: Date.now() - 4 * MIN });
    });
    expect((await b.client.takeover({ leaseId: held.lease.id, probeConfirmedFree: true })).status).toBe("granted");

    const expected = { event: "takeover", mode: "shared", previous: { leaseId: held.lease.id, fencingToken: held.lease.fencingToken } };
    const takeover = (rows: LedgerEvent[]) => rows.find((e) => e.event === "takeover");

    expect(takeover(await w.get("ledger"))).toMatchObject(expected);
    expect(takeover(await b.client.ledger())).toMatchObject(expected);

    const mcp = new Client({ name: "runtime-test", version: "0" });
    await mcp.connect(
      new StreamableHTTPClientTransport(new URL(`${BASE}/mcp/ledger-mode-read`), {
        fetch: workerFetch,
        requestInit: { headers: { authorization: `Bearer ${b.token}` } },
      }),
    );
    const result = (await mcp.callTool({ name: "ledger", arguments: {} })).structuredContent as { items: LedgerEvent[] };
    expect(takeover(result.items)).toMatchObject(expected);
    await mcp.close();
  });

  it("reads a row stored without the fields, needing no migration: unknown mode, counted and verified", async () => {
    const w = await setup("ledger-mode-old");
    const a = await w.enrol("a");
    // The body exactly as it was stored before the fields existed, written straight into the table.
    await runInDurableObject(w.stub, (_i, state) => {
      const body = JSON.stringify({ agentId: "old-agent", key: "migrations", leaseId: "old-lease", fencingToken: new SqlStore(state.storage).nextFencingToken() });
      state.storage.sql.exec("INSERT INTO ledger (ts, event, body) VALUES (?, ?, ?)", Date.now(), "claim_granted", body);
    });
    expect((await a.client.claim("migrations", { mode: "shared" })).status).toBe("granted");

    const rows: LedgerEvent[] = await w.get("ledger");
    const grants = rows.filter((e) => e.event === "claim_granted");
    expect(grants.map((e) => [e.agentId, e.mode])).toEqual([["old-agent", undefined], [a.id, "shared"]]);
    expect(grants[0]).not.toHaveProperty("mode");
    expect((await w.get("metrics")).totals.claimsGranted).toBe(2);
    expect(await w.get("verify")).toMatchObject({ ok: true });
  });
});
