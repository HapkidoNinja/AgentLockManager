import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { env } from "cloudflare:test";
import { expect, it } from "vitest";
import worker from "../../src/index";
import "../../src/mcp/server"; // loaded here, not inside the first test that calls /mcp (tests/mcp-preload.test.ts)

// Runs in the "runtime" Vitest project: open local-development mode, no API_TOKEN.
// Even here the MCP tools take no agent id, so acting as an agent needs an agent token.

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

it("serves MCP in open mode: setup without a token, claims with an agent token", async () => {
  const anonymous = await connect("mcp-open");
  await anonymous.callTool({ name: "define_resource", arguments: { key: "repo", rank: 1 } });
  const agent = (await anonymous.callTool({ name: "register", arguments: { name: "dev" } })).structuredContent as any;

  // No token, no agent: the claim is refused rather than made as nobody.
  const refused = await anonymous.callTool({ name: "claim", arguments: { key: "repo" } });
  expect(refused.isError).toBe(true);
  await anonymous.close();

  const client = await connect("mcp-open", agent.token);
  const granted = (await client.callTool({ name: "claim", arguments: { key: "repo" } })).structuredContent as any;
  expect(granted).toMatchObject({ status: "granted", lease: { agentId: agent.id, key: "repo" } });
  await client.close();
});

it("does not route other paths under /mcp", async () => {
  expect((await workerFetch(`${ORIGIN}/mcp`)).status).toBe(404);
  expect((await workerFetch(`${ORIGIN}/mcp/a/b/c`)).status).toBe(404);
});
