import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { env } from "cloudflare:test";
import { expect, it } from "vitest";
import pkg from "../../package.json";
import worker from "../../src/index";
import "../../src/mcp/server"; // loaded here, not inside the first test that calls /mcp (tests/mcp-preload.test.ts)

// The Worker states its version in two places, src/index.ts and src/mcp/server.ts. Both must be changed with
// package.json for a release (docs/client.md, "Publish a release"): these tests fail until they are.

const ORIGIN = "https://example.test";

it.each(["/", "/health"])("GET %s states the version in package.json", async (path) => {
  const reply = await worker.fetch(new Request(`${ORIGIN}${path}`), env);
  expect(await reply.json()).toMatchObject({ version: pkg.version });
});

it("the MCP server states the version in package.json", async () => {
  const client = new Client({ name: "runtime-test", version: "0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${ORIGIN}/mcp/version`), { fetch: (input, init) => worker.fetch(new Request(input, init), env) }));
  expect(client.getServerVersion()).toMatchObject({ name: "agent-lock-manager", version: pkg.version });
  await client.close();
});
