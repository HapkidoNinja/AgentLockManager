import { beforeAll, describe, expect, it } from "vitest";
import "../../src/mcp/server"; // loaded here, not inside the first test that calls /mcp (tests/mcp-preload.test.ts)
import { bearer, hosted, leaks, makeWorld, NOBODY, OPERATOR, OPERATOR_CREDENTIAL, OUTSIDERS, secretsOf, send, SIBLINGS, type Credential, type Crew, type Reply, type TestEnv, type World } from "./cast";
import { MCP_TOOLS, type WorkspaceAccess } from "./surface";

// Every MCP tool, with every credential (docs/issues/085). A credential that is not the workspace's is refused over
// HTTP, before the MCP exchange. The workspace's own are refused by the tool, under the rule of the route it calls.

let w: World;
beforeAll(async () => {
  w = await makeWorld();
}, 30_000);

function tool(crew: Crew, name: string, auth: string | undefined, env?: TestEnv): Promise<Reply> {
  return send("POST", crew.mcp, {
    auth,
    env,
    headers: [["accept", "application/json, text/event-stream"]],
    body: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: MCP_TOOLS[name].args(crew.target) } },
  });
}

/** The tool's result, whether the reply is JSON or an event stream. */
function resultOf(r: Reply): { isError?: boolean; content?: unknown } {
  const message = r.body ?? JSON.parse(r.text.split("\n").find((l) => l.startsWith("data:"))!.slice(5));
  expect(message.result, r.text).toBeDefined();
  return message.result;
}

async function refusedEverywhere(crew: Crew, [name, header]: Credential, status: number, env?: TestEnv) {
  const auth = await header(w);
  const before = await crew.snapshot();
  const granted: string[] = [];
  const check = (what: string, r: Reply) => {
    if (r.status !== status) granted.push(`${name}: ${what} -> ${r.status}, expected ${status}`);
    for (const secret of leaks(r, secretsOf(w, crew))) granted.push(`${name}: ${what} leaks ${secret}`);
  };
  for (const t of Object.keys(MCP_TOOLS)) check(t, await tool(crew, t, auth, env));
  for (const method of ["GET", "HEAD", "PUT", "PATCH", "DELETE"]) check(method, await send(method, crew.mcp, { auth, env, headers: [["accept", "text/event-stream"]] }));
  expect(granted).toEqual([]);
  expect(await crew.snapshot()).toEqual(before);
}

describe("/mcp/<tenant>/<workspace> refuses every tool to", () => {
  it.each([...NOBODY, ...OUTSIDERS, ...SIBLINGS])("%s", (name, header) => refusedEverywhere(w.main, [name, header], 401));
  it("the operator", () => refusedEverywhere(w.main, OPERATOR_CREDENTIAL, 403));
  it("another tenant's administrator and the operator, in a hosted deployment", async () => {
    await refusedEverywhere(w.main, OUTSIDERS[0], 401, hosted);
    await refusedEverywhere(w.main, OPERATOR_CREDENTIAL, 403, hosted);
  });
});

describe("/mcp/<workspace> of the default tenant refuses every tool to", () => {
  it.each<Credential>([
    ["no credential", () => undefined],
    ["a tenant's administrator", (w) => bearer(w.victim.cred)],
    ["a tenant's admin", (w) => bearer(w.main.admin)],
    ["a tenant's agent", (w) => bearer(w.main.agent)],
    ["another default workspace's admin", (w) => bearer(w.legacyMain.admin)],
    ["its own expired agent token", (w) => bearer(w.legacy.dead["an expired agent token"])],
    ["its own revoked admin token", (w) => bearer(w.legacy.dead["a revoked admin token"])],
  ])("%s", (name, header) => refusedEverywhere(w.legacy, [name, header], 401));
});

describe("the workspace's own credentials get the tools of their role and no more", () => {
  const MAY: Record<WorkspaceAccess, string[]> = { any: ["agent", "admin"], watch: ["agent", "admin"], admin: ["admin"], agent: ["agent"] };
  it.each<[string, "agent" | "admin", (w: World) => [Crew, string]]>([
    ["a tenant workspace's agent", "agent", (w) => [w.side, w.side.agent]],
    ["a tenant workspace's admin", "admin", (w) => [w.side, w.side.admin]],
    ["the tenant's administrator", "admin", (w) => [w.side, w.victim.cred]],
    ["a default workspace's agent", "agent", (w) => [w.legacyMain, w.legacyMain.agent]],
    ["the operator, in the default tenant", "admin", (w) => [w.legacyMain, OPERATOR]],
  ])("%s", async (_name, role, of) => {
    const [crew, token] = of(w);
    const wrong: string[] = [];
    for (const [name, { who }] of Object.entries(MCP_TOOLS)) {
      const r = await tool(crew, name, bearer(token));
      expect(r.status, name).toBe(200);
      const text = JSON.stringify(resultOf(r));
      const forbidden = resultOf(r).isError === true && text.includes("forbidden");
      if (forbidden === MAY[who].includes(role)) wrong.push(`${name}: ${text.slice(0, 200)}`);
    }
    expect(wrong).toEqual([]);
  });
});
