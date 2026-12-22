import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { runDoctor } from "../../src/client/doctor";
import { runPreToolUseHook } from "../../src/client/hook";
import worker from "../../src/index";
import "../../src/mcp/server"; // loaded here, not inside the first test that calls /mcp (tests/mcp-preload.test.ts)

// docs/issues/082 against the real Worker, Coordinator Durable Object and SQLite store, with the
// operator secret and the GitHub App's secrets bound ("runtime-operator" project). `alm doctor`
// names seeded misconfigurations; the PreToolUse hook lets an edit through only under a held lease.

const OPERATOR = env.API_TOKEN as string;
const ORIGIN = "https://example.test";
let counter = 0;

const workerFetch = (input: string, init?: RequestInit) => worker.fetch(new Request(input, init), env);

async function rest(ws: string, path: string, token: string, body?: unknown): Promise<any> {
  const res = await workerFetch(`${ORIGIN}/v1/workspaces/${ws}/${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  expect(res.status).toBe(200);
  return res.json();
}

async function setup() {
  const ws = `doctor-ws-${++counter}`;
  const admin = (await rest(ws, "tokens", OPERATOR, { role: "admin" })).token as string;
  const agent = await rest(ws, "agents", admin, { name: "doctor-agent" });
  return { ws, admin, agent };
}

// The doctor's own 5 s per-request timeout is for real networks. In a loaded test run the first MCP
// request (which loads the MCP server) can take longer, so the tests allow 20 s per request.
const doctor = (ws: string, token: string, baseUrl = ORIGIN) => runDoctor({ baseUrl, workspace: ws, token }, { fetch: workerFetch, timeoutMs: 20_000 });
const failed = (checks: { name: string; status: string }[]) => checks.filter((c) => c.status === "fail").map((c) => c.name);

// Each test makes a dozen round trips through the Worker; the first also starts the Durable Object and the MCP
// server. Under a loaded machine that can pass the 5 s default, so these get more room.
describe("alm doctor against the real service", { timeout: 60_000 }, () => {
  it("passes for an agent token, and the canary is claimed, released and logged", async () => {
    const { ws, admin, agent } = await setup();
    const checks = await doctor(ws, agent.token);
    expect(checks.map((c) => [c.name, c.status]), JSON.stringify(checks)).toEqual([
      ["url", "ok"],
      ["tls", "ok"],
      ["workspace", "ok"],
      ["token", "ok"],
      ["mcp", "ok"],
      ["github", "ok"],
      ["canary", "ok"],
    ]);
    const ledger: any[] = await rest(ws, "ledger?since=0", admin);
    const canary = ledger.filter((e) => typeof e.key === "string" && e.key.startsWith("path:~alm-doctor/"));
    expect(canary.map((e) => e.event)).toEqual(["claim_granted", "release"]);
    expect(canary[0].agentId).toBe(agent.id);
    expect((await rest(ws, "state", admin)).leases).toEqual([]);
  });

  it("reads requireGithubBinding from the workspace and warns that the binding cannot be checked by the agent", async () => {
    const { ws, admin, agent } = await setup();
    await rest(ws, "settings", admin, { requireGithubBinding: true });
    const checks = await doctor(ws, agent.token);
    expect(failed(checks)).toEqual([]);
    expect(checks.find((c) => c.name === "github")).toMatchObject({ status: "warn" });
    expect(checks.find((c) => c.name === "github")!.detail).toContain("requireGithubBinding");
  });

  it("seeded: an admin token in place of an agent token", async () => {
    const { ws, admin } = await setup();
    const checks = await doctor(ws, admin);
    expect(failed(checks)).toEqual(["token"]);
    expect(checks.find((c) => c.name === "token")!.detail).toContain("admin token, not an agent token");
  });

  it("seeded: another workspace's token, and a revoked token", async () => {
    const { ws } = await setup();
    const other = await setup();
    const foreign = await doctor(ws, other.agent.token);
    expect(failed(foreign)).toEqual(["token"]);
    expect(foreign.find((c) => c.name === "token")!.detail).toContain(`refused ALM_TOKEN for workspace ${ws}`);

    await rest(other.ws, "revoke", other.admin, { tokenId: other.agent.tokenId });
    expect(failed(await doctor(other.ws, other.agent.token))).toEqual(["token"]);
  });

  it("seeded: the operator secret in place of an agent token", async () => {
    const { ws } = await setup();
    const checks = await doctor(ws, OPERATOR);
    expect(failed(checks)).toEqual(["token"]);
  });

  it("seeded: ALM_URL pointing at an endpoint instead of the origin", async () => {
    const { ws, agent } = await setup();
    const checks = await doctor(ws, agent.token, `${ORIGIN}/mcp/${ws}`);
    expect(failed(checks)).toEqual(["url"]);
  });

  it("warns, and skips the canary, while the agent holds a key that sorts after it", async () => {
    const { ws, admin, agent } = await setup();
    await rest(ws, "resources", admin, { key: "zz-last", rank: 100 });
    expect((await rest(ws, "claim", agent.token, { key: "zz-last", nonce: "n1" })).status).toBe("granted");
    const checks = await doctor(ws, agent.token);
    expect(failed(checks)).toEqual([]);
    expect(checks.find((c) => c.name === "canary")).toMatchObject({ status: "warn" });
  });
});

describe("PreToolUse hook against the real service", { timeout: 30_000 }, () => {
  async function hook(ws: string, token: string, file: string, fetch: typeof workerFetch = workerFetch) {
    const err: string[] = [];
    const code = await runPreToolUseHook({
      env: { ALM_URL: ORIGIN, ALM_WORKSPACE: ws, ALM_TOKEN: token, CLAUDE_PROJECT_DIR: "/repo" },
      stdin: async () => JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Edit", tool_input: { file_path: `/repo/${file}` }, cwd: "/repo" }),
      stderr: (t) => void err.push(t),
      fetch,
    });
    return { code, stderr: err.join("") };
  }

  it("blocks an edit outside a lease and lets one through under a held lease", async () => {
    const { ws, agent } = await setup();
    expect((await hook(ws, agent.token, "src/api/user.ts")).code).toBe(2);

    const granted = await rest(ws, "claim", agent.token, { key: "path:src/api/", nonce: "n1", ttlMs: 60_000 });
    expect(granted.status).toBe("granted");
    expect((await hook(ws, agent.token, "src/api/user.ts")).code).toBe(0);
    const outside = await hook(ws, agent.token, "src/web/page.ts");
    expect(outside.code).toBe(2);
    expect(outside.stderr).toContain('no live lease covering "path:src/web/page.ts"');

    // Released: blocked again.
    await rest(ws, "release", agent.token, { leaseId: granted.lease.id });
    expect((await hook(ws, agent.token, "src/api/user.ts")).code).toBe(2);
  });

  it("does not count another agent's lease", async () => {
    const { ws, admin, agent } = await setup();
    const other = await rest(ws, "agents", admin, { name: "other" });
    expect((await rest(ws, "claim", other.token, { key: "path:src/", nonce: "n1" })).status).toBe("granted");
    expect((await hook(ws, agent.token, "src/a.ts")).code).toBe(2);
  });

  it("blocks edits when the service is unreachable or the token is revoked", async () => {
    const { ws, admin, agent } = await setup();
    await rest(ws, "claim", agent.token, { key: "path:src/", nonce: "n1" });
    const down = await hook(ws, agent.token, "src/a.ts", async () => {
      throw new TypeError("fetch failed", { cause: Object.assign(new Error("refused"), { code: "ECONNREFUSED" }) });
    });
    expect(down.code).toBe(2);
    expect(down.stderr).toContain("did not answer");

    await rest(ws, "revoke", admin, { tokenId: agent.tokenId });
    const revoked = await hook(ws, agent.token, "src/a.ts");
    expect(revoked.code).toBe(2);
    expect(revoked.stderr).toContain("refused ALM_TOKEN");
  });
});
