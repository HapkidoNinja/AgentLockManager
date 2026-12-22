import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { doNameFor, tenantOfDoName } from "../../src/core/tenancy";
import "../../src/mcp/server"; // loaded here, not inside the first test that calls /mcp (tests/mcp-preload.test.ts)
import { routeToWorkspace } from "../../src/tenancy/gateway";
import { bearer, hosted, makeWorld, OPERATOR, ORIGIN, send, type Credential, type World } from "./cast";
import { WORKSPACE_ROUTES } from "./surface";

// Workspace names "." and ".." and other ways to write a path (docs/issues/085). A URL parser resolves dot segments,
// so a request can be served as another route than the one it was written as. Whoever sends it, that route's own
// check must apply, and no spelling may lead to a workspace the caller has no credential for.

let w: World;
beforeAll(async () => {
  w = await makeWorld();
}, 30_000);

const DOTS = [".", "..", "%2e", "%2E%2e", ".%2e", "%252e%252e", "..%2fmain", "...", "./main", "../main", "x/../main", "x/%2e%2e/main"];

/** One route of each kind of access, and the deletion of the workspace. That each route checks its caller is workspace-routes.test.ts's. */
const PROBES = ["GET state", "GET tokens", "POST tokens", "POST revoke", "POST claim", "POST release", "DELETE "];

/** Nobody here has any right in the victim tenant's "main" but to be refused. */
const attackers: Credential[] = [
  ["no credential", () => undefined],
  ["a made-up token", () => bearer("alm_made_up")],
  ["another tenant's administrator", (w) => bearer(w.other.cred)],
  ["another tenant's admin", (w) => bearer(w.otherMain.admin)],
  ["another tenant's agent", (w) => bearer(w.otherMain.agent)],
  ["an agent of the tenant's other workspace", (w) => bearer(w.side.agent)],
];

describe("dot segments and odd spellings of a workspace name", () => {
  it.each(attackers)("lead %s nowhere", async (_name, header) => {
    const auth = await header(w);
    const before = await w.main.snapshot();
    const granted: string[] = [];
    for (const dots of DOTS) {
      for (const key of PROBES) {
        const [method, operation] = key.split(" ");
        const path = `/v1/tenants/${w.victim.id}/workspaces/${dots}${operation ? `/${operation}` : ""}`;
        const r = await send(method, path, { auth, body: WORKSPACE_ROUTES[key]?.body?.(w.main.target) });
        if (![401, 403, 404].includes(r.status)) granted.push(`${method} ${path} -> ${r.status}`);
      }
    }
    expect(granted).toEqual([]);
    expect(await w.main.snapshot()).toEqual(before);
  });

  it("do not take a caller from its own tenant or workspace into another", async () => {
    const own = `/v1/tenants/${w.other.id}/workspaces`;
    const before = await w.main.snapshot();
    for (const path of [
      `${own}/../../${w.victim.id}/workspaces/main`,
      `${own}/main/../../../${w.victim.id}/workspaces/main`,
      `${own}/%2e%2e/%2e%2e/${w.victim.id}/workspaces/main`,
      `/v1/workspaces/../tenants/${w.victim.id}/workspaces/main`,
      `/mcp/../v1/tenants/${w.victim.id}/workspaces/main`,
    ]) {
      expect(new URL(ORIGIN + path).pathname, path).toBe(w.main.base); // it is served as the victim's route, and refused as one
      for (const token of [w.other.cred, w.otherMain.admin, w.otherMain.agent, w.legacyMain.admin]) {
        expect((await send("GET", `${path}/state`, { auth: bearer(token) })).status, path).toBe(401);
        expect((await send("DELETE", path, { auth: bearer(token) })).status, path).toBe(401);
      }
      expect((await send("GET", `${path}/state`, { auth: bearer(OPERATOR) })).status, path).toBe(403);
    }
    expect(await w.main.snapshot()).toEqual(before);
  });

  // The victim's own administrator and the operator may delete the tenant, so only the path protects it here.
  it.each<Credential>([
    ["the tenant's administrator", (w) => bearer(w.victim.cred)],
    ["the operator", () => bearer(OPERATOR)],
    ...attackers,
  ])("never turn a workspace's deletion into the tenant's, for %s", async (_name, header) => {
    const auth = await header(w);
    const before = await w.main.snapshot();
    const base = `/v1/tenants/${w.victim.id}/workspaces`;
    const wrong: string[] = [];
    for (const name of [".", "..", "%2e", "%2E%2e", ".%2e", "%2e.", "../", "..?x=1", "..#x", "..\\", "%252e%252e", "..%2f", "...", "no-such/..", "no-such/../..", ""]) {
      for (const env of [undefined, hosted]) {
        const r = await send("DELETE", `${base}/${name}`, { auth, env });
        if (![401, 403, 404].includes(r.status)) wrong.push(`${name} -> ${r.status}`);
      }
    }
    expect(wrong).toEqual([]);
    expect((await send("GET", `/v1/tenants/${w.victim.id}`, { auth: bearer(OPERATOR) })).body).toMatchObject({ status: "active", workspaceCount: 2 });
    expect(await w.main.snapshot()).toEqual(before);
  });

  it("are refused as the name of a new workspace or tenant", async () => {
    for (const name of [".", "..", "%2e", "%2e%2e", "%252e", "../main", "./"]) {
      expect((await send("POST", `/v1/tenants/${w.victim.id}/workspaces`, { auth: bearer(w.victim.cred), body: { name } })).status, name).toBe(400);
      expect((await send("POST", "/v1/tenants", { auth: bearer(OPERATOR), body: { id: name, reason: "red team" } })).status, name).toBe(400);
    }
  });

  it("reach nothing over MCP", async () => {
    const list = { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} };
    for (const token of [w.other.cred, w.otherMain.agent, w.victim.cred, w.main.agent, OPERATOR]) {
      for (const path of [`/mcp/${w.victim.id}/.`, `/mcp/${w.victim.id}/..`, `/mcp/${w.victim.id}/%2e%2e`, `/mcp/${w.victim.id}/%252e`, "/mcp/.", `/mcp//main`]) {
        expect((await send("POST", path, { auth: bearer(token), body: list })).status, path).toBe(404);
      }
      // The parent of /mcp/ is the health check, which says nothing about anyone.
      expect((await send("POST", "/mcp/..", { auth: bearer(token), body: list })).body).toEqual({ service: "agent-lock-manager", version: "0.1.0", secured: true });
    }
  });

  it("stay inside the caller's tenant even as names", async () => {
    for (const name of [".", ".."]) {
      expect(tenantOfDoName(doNameFor(w.victim.id, name))).toBe(w.victim.id);
      expect(tenantOfDoName(doNameFor("default", name))).toBe("default");
      // Past the URL parser, as if a caller had got the raw name through.
      for (const token of [w.other.cred, w.otherMain.admin, "alm_made_up", w.victim.cred, OPERATOR]) {
        for (const tenant of [w.victim.id, "default"]) {
          const r = await routeToWorkspace(env, tenant, name, bearer(token));
          expect(r.ok ? "routed" : r.response.status).toBe(404);
        }
      }
      const hidden = await routeToWorkspace(hosted, "default", name, bearer(OPERATOR));
      expect(hidden.ok ? "routed" : hidden.response.status).toBe(404);
    }
  });
});
