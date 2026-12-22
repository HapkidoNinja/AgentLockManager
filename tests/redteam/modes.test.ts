import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import "../../src/mcp/server"; // loaded here, not inside the first test that calls /mcp (tests/mcp-preload.test.ts)
import { routeToWorkspace } from "../../src/tenancy/gateway";
import { bearer, hosted, makeWorld, NOBODY, OPERATOR, send, workspaceCall, type Credential, type Options, type TestEnv, type World } from "./cast";
import { TENANT_ROUTES, WORKSPACE_ROUTES } from "./surface";

// Every route under the two settings that close a deployment (docs/issues/069, docs/issues/085): hosted mode, which has
// no default tenant, and no operator secret with open mode off, which serves nothing but the health check.

let w: World;
beforeAll(async () => {
  w = await makeWorld();
}, 30_000);

const everyone: Credential[] = [
  ["no credential", () => undefined],
  ["the operator", () => bearer(OPERATOR)],
  ["the workspace's own admin", (w) => bearer(w.legacy.admin)],
  ["the workspace's own agent", (w) => bearer(w.legacy.agent)],
  ["a tenant's administrator", (w) => bearer(w.victim.cred)],
  ["an expired admin token", (w) => bearer(w.legacy.dead["an expired admin token"])],
];

describe("a hosted deployment has no default tenant", () => {
  it.each(everyone)("for %s: every route is a 404, however the tenant is spelled", async (_name, header) => {
    const auth = await header(w);
    const before = await w.legacy.snapshot();
    const name = w.legacy.base.split("/").pop()!;
    const served: string[] = [];
    for (const key of Object.keys(WORKSPACE_ROUTES)) {
      const r = await workspaceCall(w.legacy.base, key, w.legacy.target, { auth, env: hosted });
      if (r.status !== 404) served.push(`${key} -> ${r.status}`);
      // Through the tenant route, a caller with no credential is refused for that first.
      const alias = await workspaceCall(`/v1/tenants/default/workspaces/${name}`, key, w.legacy.target, { auth, env: hosted });
      if (alias.status !== (auth === undefined ? 401 : 404)) served.push(`default alias: ${key} -> ${alias.status}`);
    }
    const others: [string, string][] = [
      ["POST", `/mcp/${name}`],
      ["POST", `/mcp/default/${name}`],
      ["GET", `/mcp/${name}`],
      ["GET", `/dashboard/${name}`],
      ["GET", `/dashboard/${name}/`],
      ["GET", `/dashboard/default/${name}`],
      ["GET", `/dashboard/default/${name}/`],
      ["GET", "/v1/workspaces"],
      ["GET", "/v1/workspaces/"],
      ["GET", `/v1/workspaces/${name}`],
      ["DELETE", `/v1/workspaces/${name}`],
      ["GET", `/v1/./workspaces/${name}/state`],
      ["GET", `/v1/tenants/../workspaces/${name}/state`],
      ["GET", `//v1/workspaces/${name}/state`],
      ["GET", `/v1//workspaces/${name}/state`],
      ["GET", `/V1/workspaces/${name}/state`],
      ["GET", `/v1/Workspaces/${name}/state`],
      ["GET", `/v1/%77orkspaces/${name}/state`],
      ["GET", `/v1/tenants/Default/workspaces/${name}/state`],
      ["GET", `/v1/tenants/defaul%74/workspaces/${name}/state`],
      ["GET", `/v1/tenants//workspaces/${name}/state`],
    ];
    for (const [method, path] of others) {
      const r = await send(method, path, { auth, env: hosted, body: {} });
      if (r.status !== 404) served.push(`${method} ${path} -> ${r.status}`);
    }
    expect(served).toEqual([]);
    expect(await w.legacy.snapshot()).toEqual(before);
  });

  it("nor past the path check: the router refuses the default tenant itself", async () => {
    for (const auth of [null, bearer(OPERATOR), bearer(w.legacy.admin)]) {
      const r = await routeToWorkspace(hosted, "default", w.legacy.base.split("/").pop()!, auth);
      expect(r.ok ? "routed" : r.response.status).toBe(404);
    }
  });
});

/** Every route of every table, as one request each. */
function everyRoute(world: World): [string, (o: Options) => ReturnType<typeof send>][] {
  const at = (path: string) => path.replace(":tenant", world.victim.id).replace(":workspace", "main");
  return [
    ...[world.legacy, world.main].flatMap((crew) => Object.keys(WORKSPACE_ROUTES).map((key): [string, (o: Options) => ReturnType<typeof send>] => [`${crew.base} ${key}`, (o) => workspaceCall(crew.base, key, crew.target, o)])),
    ...Object.entries(TENANT_ROUTES).map(([key, route]): [string, (o: Options) => ReturnType<typeof send>] => [key, (o) => send(key.split(" ")[0], at(route.path), { ...o, body: route.body })]),
    ...[world.legacy.mcp, world.main.mcp, "/github/webhook"].map((path): [string, (o: Options) => ReturnType<typeof send>] => [path, (o) => send("POST", path, { ...o, body: {} })]),
  ];
}

describe("a deployment with no operator secret and open mode off", () => {
  const closed = (over: Record<string, string | undefined>) => ({ ...env, API_TOKEN: undefined, ALLOW_OPEN_MODE: undefined, ...over }) as TestEnv;

  it.each([...everyone, ...NOBODY])("answers %s with 503 on every route", async (_name, header) => {
    const auth = await header(w);
    const served: string[] = [];
    for (const [name, call] of [...everyRoute(w), ["/dashboard", (o: Options) => send("GET", "/dashboard", o)] as const]) {
      const r = await call({ auth, env: closed({}) });
      if (r.status !== 503 || r.body?.error !== "not_configured") served.push(`${name} -> ${r.status}`);
    }
    expect(served).toEqual([]);
  });

  it.each([
    [{ ALLOW_OPEN_MODE: "" }],
    [{ ALLOW_OPEN_MODE: "false" }],
    [{ ALLOW_OPEN_MODE: "0" }],
    [{ ALLOW_OPEN_MODE: "TRUE" }],
    [{ ALLOW_OPEN_MODE: "yes" }],
    [{ ALLOW_OPEN_MODE: " true" }],
    [{ API_TOKEN: "" }],
    [{ HOSTED_MODE: "true" }],
  ])("stays closed with %j", async (over) => {
    for (const [name, call] of everyRoute(w)) expect((await call({ env: closed(over) })).status, name).toBe(503);
    expect((await send("GET", "/health", { env: closed(over) })).body).toMatchObject({ secured: false });
  });
});

describe("open mode asked for on a deployment that has a secret", () => {
  it("is ignored: no route is open", async () => {
    const both = { ...env, ALLOW_OPEN_MODE: "true" } as TestEnv;
    for (const [name, call] of everyRoute(w)) expect((await call({ env: both })).status, name).toBe(401);
    for (const path of ["/", "/health"]) expect((await send("GET", path, { env: both })).body).toEqual({ service: "agent-lock-manager", version: "0.1.0", secured: true });
  });
});
