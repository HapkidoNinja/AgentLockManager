import { beforeAll, describe, expect, it } from "vitest";
import { bearer, makeDefaultCrew, makeTenant, makeTenantCrew, makeWorld, NOBODY, OPERATOR, OPERATOR_CREDENTIAL, OUTSIDERS, refusedOnEveryRoute, send, SIBLINGS, ticketOf, workspaceCall, type Credential, type Crew, type World } from "./cast";
import { WORKSPACE_ROUTES, type WorkspaceAccess } from "./surface";

// Every workspace route, with every credential (docs/issues/085). Strangers are refused with the exact status, the
// refusal says nothing about the workspace, and the workspace is the same afterwards. Its own credentials may do what
// their role allows and no more, which also proves that the attacks are requests that would work with the right one.
// The default tenant's workspaces are in workspace-routes-default.test.ts, hosted mode in workspace-routes-hosted.test.ts.

type Role = "agent" | "admin" | "tenant administrator" | "operator";
const MAY: Record<WorkspaceAccess, Role[]> = {
  any: ["agent", "admin", "tenant administrator", "operator"],
  watch: ["agent", "admin", "operator"],
  admin: ["admin", "tenant administrator", "operator"],
  agent: ["agent"],
};
const KEYS = Object.keys(WORKSPACE_ROUTES);

let w: World;
beforeAll(async () => {
  w = await makeWorld();
}, 30_000);

describe("a tenant's workspace refuses", () => {
  it.each([...NOBODY, ...OUTSIDERS, ...SIBLINGS])("%s", (name, header) => refusedOnEveryRoute(w, w.main, w.main.base, [name, header], 401));
  it("the operator", () => refusedOnEveryRoute(w, w.main, w.main.base, OPERATOR_CREDENTIAL, 403));
});

describe("a workspace's own credentials do what their role allows and no more", () => {
  // A workspace of its own for each, since the allowed calls change it.
  async function own(role: Role | "tenant administrator, replaced credential", where: "tenant" | "default"): Promise<{ crew: Crew; token: string; as: Role }> {
    if (where === "default") {
      const crew = await makeDefaultCrew();
      return { crew, token: role === "operator" ? OPERATOR : role === "agent" ? crew.agent : crew.admin, as: role as Role };
    }
    const t = await makeTenant("own");
    const crew = await makeTenantCrew(t, "main");
    if (role === "agent") return { crew, token: crew.agent, as: role };
    if (role === "admin") return { crew, token: crew.admin, as: role };
    const rotated = await send("POST", `/v1/tenants/${t.id}/rotate`, { auth: bearer(t.cred), body: {} });
    return { crew, token: role === "tenant administrator" ? rotated.body.credential : t.cred, as: "tenant administrator" };
  }

  it.each([
    ["agent", "tenant"],
    ["admin", "tenant"],
    ["tenant administrator", "tenant"],
    ["tenant administrator, replaced credential", "tenant"],
    ["agent", "default"],
    ["admin", "default"],
    ["operator", "default"],
  ] as const)("%s (%s)", async (role, where) => {
    const { crew, token, as } = await own(role, where);
    const wrong: string[] = [];
    for (const key of KEYS) {
      const r = await workspaceCall(crew.base, key, crew.target, { auth: bearer(token) });
      const expected = !MAY[WORKSPACE_ROUTES[key].who].includes(as) ? 403 : key === "GET live" ? 101 : 200;
      if (r.status !== expected) wrong.push(`${key} -> ${r.status}, expected ${expected} ${r.text}`);
      if (r.res.webSocket) {
        r.res.webSocket.accept();
        r.res.webSocket.close();
      }
    }
    expect(wrong).toEqual([]);
  });

  it("a dashboard ticket opens no route but the socket", async () => {
    const before = await w.main.snapshot(false); // asking for a ticket is contact
    for (const key of KEYS.filter((k) => k !== "GET live")) {
      expect((await workspaceCall(w.main.base, key, w.main.target, { auth: bearer(await ticketOf(w.main)) })).status, key).toBe(401);
    }
    expect(await w.main.snapshot(false)).toEqual(before);
  });

  it("nobody acts as another agent by naming it in the body, on any agent route", async () => {
    const before = await w.main.snapshot(false); // the peer's own calls are its contact
    for (const key of KEYS.filter((k) => WORKSPACE_ROUTES[k].who === "agent")) {
      const [method, path] = key.split(" ");
      const body = { ...WORKSPACE_ROUTES[key].body?.(w.main.target), agentId: w.main.target.agentId };
      for (const token of [w.main.peer, w.main.admin, w.victim.cred]) {
        expect((await send(method, `${w.main.base}/${path}`, { auth: bearer(token), body })).status, key).toBe(403);
      }
    }
    expect(await w.main.snapshot(false)).toEqual(before);
  });
});

describe("a method a route does not serve", () => {
  const METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"];
  const paths = [...new Set(KEYS.map((k) => k.split(" ")[1]))];
  describe.each(METHODS)("%s", (method) => it.each<Credential>([
    ["no credential", () => undefined],
    ["another tenant's admin", (w) => bearer(w.otherMain.admin)],
    ["the operator", () => bearer(OPERATOR)],
    ["the workspace's agent", (w) => bearer(w.main.agent)],
    ["the workspace's admin", (w) => bearer(w.main.admin)],
    ["the tenant's administrator", (w) => bearer(w.victim.cred)],
  ])("does nothing for %s", async (_name, header) => {
    const auth = await header(w);
    const before = await w.main.snapshot();
    const granted: string[] = [];
    for (const path of paths) {
      if (`${method} ${path}` in WORKSPACE_ROUTES) continue;
      const r = await send(method, `${w.main.base}/${path}`, { auth, body: {} });
      if (![401, 403, 404].includes(r.status)) granted.push(`${path} -> ${r.status}`);
    }
    expect(granted).toEqual([]);
    expect(await w.main.snapshot()).toEqual(before);
  }));
});
