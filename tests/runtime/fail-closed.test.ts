import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import worker from "../../src/index";
import "../../src/mcp/server"; // loaded here, not inside the first test that calls /mcp (tests/mcp-preload.test.ts)

// Fail closed (docs/issues/069). This project binds ALLOW_OPEN_MODE=true (vitest.config.ts), so the rest of
// the runtime tests run open. Here the Worker is given an environment with the flag and the secret both
// unset, which is what a deployment that forgot `wrangler secret put API_TOKEN` sees.

const ORIGIN = "https://example.test";
const unconfigured = { ...env, API_TOKEN: undefined, ALLOW_OPEN_MODE: undefined } as typeof env;

const ROUTES: Array<[string, string]> = [
  ["GET", "/v1/workspaces/main/state"],
  ["GET", "/v1/workspaces/main/metrics"],
  ["POST", "/v1/workspaces/main/claim"],
  ["GET", "/v1/workspaces/main/live"],
  ["GET", "/v1/tenants"],
  ["POST", "/v1/tenants"],
  ["GET", "/v1/tenants/acme"],
  ["GET", "/v1/tenants/acme/workspaces"],
  ["GET", "/v1/tenants/acme/workspaces/main/state"],
  ["POST", "/mcp/main"],
  ["POST", "/mcp/acme/main"],
  ["GET", "/dashboard"],
  ["GET", "/dashboard/main"],
  ["GET", "/dashboard/acme/main"],
  ["POST", "/github/webhook"],
  ["GET", "/nothing-here"],
];

describe("fail closed without API_TOKEN", () => {
  it("is open in this project only because ALLOW_OPEN_MODE is bound", () => {
    expect(env.API_TOKEN).toBeUndefined();
    expect(env.ALLOW_OPEN_MODE).toBe("true");
  });

  for (const [method, path] of ROUTES) {
    it(`answers ${method} ${path} with 503 not_configured`, async () => {
      const res = await worker.fetch(new Request(`${ORIGIN}${path}`, { method, headers: { authorization: "Bearer anything" }, body: method === "POST" ? "{}" : undefined }), unconfigured);
      expect(res.status).toBe(503);
      expect(await res.json()).toMatchObject({ error: "not_configured" });
    });
  }

  it("still answers /health, and says it is not secured", async () => {
    const res = await worker.fetch(new Request(`${ORIGIN}/health`), unconfigured);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ service: "agent-lock-manager", secured: false });
  });

  it("serves open mode when ALLOW_OPEN_MODE is true, and /health says secured: false", async () => {
    const res = await worker.fetch(new Request(`${ORIGIN}/v1/workspaces/fc-open/state`), env);
    expect(res.status).toBe(200);
    expect(await (await worker.fetch(new Request(`${ORIGIN}/health`), env)).json()).toMatchObject({ secured: false });
  });

  it("treats ALLOW_OPEN_MODE=false as not configured", async () => {
    const res = await worker.fetch(new Request(`${ORIGIN}/v1/workspaces/main/state`), { ...unconfigured, ALLOW_OPEN_MODE: "false" } as typeof env);
    expect(res.status).toBe(503);
  });
});
