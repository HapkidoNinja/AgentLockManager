import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import worker from "../../src/index";
import "../../src/mcp/server"; // loaded here, not inside the first test that calls /mcp (tests/mcp-preload.test.ts)
import { signWebhookBody } from "../../src/github/signature";
import { fixture } from "../github-fixtures";

// Hosted mode and the secured default (docs/issues/069), with the operator secret bound as in a deployment.
// HOSTED_MODE is a Worker setting, so the hosted cases hand the Worker an environment that sets it.

const OPERATOR = env.API_TOKEN as string;
const ORIGIN = "https://example.test";
const hosted = { ...env, HOSTED_MODE: "true" } as typeof env;

function call(method: string, path: string, opts: { token?: string; body?: unknown; env?: typeof env } = {}): Promise<Response> {
  const headers: Record<string, string> = {};
  if (opts.token) headers.authorization = `Bearer ${opts.token}`;
  if (opts.body !== undefined) headers["content-type"] = "application/json";
  return worker.fetch(new Request(`${ORIGIN}${path}`, { method, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) }), opts.env ?? env);
}

describe("a secured deployment with HOSTED_MODE unset", () => {
  it("reports secured: true on /health and serves the default tenant as before", async () => {
    expect(await (await call("GET", "/health")).json()).toMatchObject({ secured: true });
    expect((await call("POST", "/v1/workspaces/hm-default/tokens", { token: OPERATOR, body: { role: "admin" } })).status).toBe(200);
    expect((await call("GET", "/v1/workspaces/hm-default/state")).status).toBe(401);
  });
});

describe("hosted mode", () => {
  it("answers 404 on the default tenant's REST, MCP and dashboard routes, even for the operator", async () => {
    for (const [method, path] of [
      ["POST", "/v1/workspaces/hm-default/tokens"],
      ["GET", "/v1/workspaces/hm-default/state"],
      ["GET", "/v1/workspaces/hm-default/live"],
      ["POST", "/mcp/hm-default"],
      ["GET", "/dashboard/hm-default"],
      ["GET", "/v1/tenants/default/workspaces/hm-default/state"], // the tenant-prefixed alias of the default tenant
      ["POST", "/mcp/default/hm-default"],
      ["GET", "/dashboard/default/hm-default"],
    ]) {
      const res = await call(method, path, { token: OPERATOR, body: method === "POST" ? { role: "admin" } : undefined, env: hosted });
      expect(res.status, `${method} ${path}`).toBe(404);
    }
  });

  it("still serves /health, the tenant lifecycle and a tenant's own routes", async () => {
    expect(await (await call("GET", "/health", { env: hosted })).json()).toMatchObject({ secured: true });
    const id = `hosted${Math.random().toString(36).slice(2, 8)}`;
    const created = await call("POST", "/v1/tenants", { token: OPERATOR, body: { id, reason: "test" }, env: hosted });
    expect(created.status).toBe(201);
    const code = ((await created.json()) as any).enrollment.code as string;
    const enrolled = await call("POST", `/v1/tenants/${id}/enroll`, { body: { code }, env: hosted });
    expect(enrolled.status).toBe(200);
    const cred = ((await enrolled.json()) as any).credential as string;
    expect((await call("POST", `/v1/tenants/${id}/workspaces`, { token: cred, body: { name: "main" }, env: hosted })).status).toBe(201);
    const admin = await call("POST", `/v1/tenants/${id}/workspaces/main/tokens`, { token: cred, body: { role: "admin" }, env: hosted });
    expect(admin.status).toBe(200);
    expect((await call("GET", `/v1/tenants/${id}/workspaces/main/state`, { token: ((await admin.json()) as any).token, env: hosted })).status).toBe(200);
    expect((await call("GET", `/dashboard/${id}/main`, { env: hosted })).status).toBe(200);
  });

  it("rejects a delivery from an installation no tenant owns with 403 unknown_installation", async () => {
    const payload = fixture("pull_request.opened");
    payload.installation.id = 990001;
    const body = JSON.stringify(payload);
    const send = async (withEnv: typeof env) =>
      worker.fetch(
        new Request(`${ORIGIN}/github/webhook`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-github-event": "pull_request", "x-github-delivery": crypto.randomUUID(), "x-hub-signature-256": await signWebhookBody(env.GITHUB_WEBHOOK_SECRET!, body) },
          body,
        }),
        withEnv,
      );
    const res = await send(hosted);
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ error: "unknown_installation" });
    expect((await send({ ...hosted, GITHUB_REQUIRE_TENANT: "false" } as typeof env)).status).toBe(403); // hosted forces it
  });
});
