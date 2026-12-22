import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import worker from "../../src/index";
import { captured, invocationLog, knownSecrets, leakIn } from "../log-guard";

// The log guard itself (tests/log-guard.ts, docs/issues/079): that it is on, that it would catch each kind of leak,
// and what the service logs when things go wrong around real credentials and names.

const OPERATOR = env.API_TOKEN as string;
const ORIGIN = "https://example.test";
let counter = 0;
afterEach(() => vi.restoreAllMocks());

const b64url = (s: string) => btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
async function call(method: string, path: string, token: string, body?: unknown) {
  const res = await worker.fetch(new Request(`${ORIGIN}${path}`, { method, headers: { authorization: `Bearer ${token}` }, body: body === undefined ? undefined : JSON.stringify(body) }), env);
  return { status: res.status, body: (await res.json()) as any };
}

describe("the log guard", () => {
  it("knows every secret sent or issued, and sees console lines and requests, spied on or not", async () => {
    const ws = `/v1/workspaces/logs-${++counter}`;
    const admin = (await call("POST", `${ws}/tokens`, OPERATOR, { role: "admin" })).body.token as string;
    const probe = (await call("POST", `${ws}/probes`, admin, { prefix: "db:", url: "https://probe.example.com/x" })).body;
    expect([...knownSecrets()]).toEqual(expect.arrayContaining([OPERATOR, admin]));
    expect([...knownSecrets()].some((s) => JSON.stringify(probe).includes(s))).toBe(true);
    expect(captured().some((l) => l.includes(`${ws}/tokens`))).toBe(true);

    console.log("guard-plain");
    vi.spyOn(console, "log").mockImplementation(() => {});
    console.log("guard-silenced");
    expect(captured()).toEqual(expect.arrayContaining(["guard-plain", "guard-silenced"]));
  });

  it("would fail on a token, a prefix, an encoded token, or a token in an unmasked header or URL", () => {
    const secret = "operator-secret-0123456789";
    expect(leakIn("holder alm_x")).toBeDefined();
    expect(leakIn("tenant almt_x")).toBeDefined();
    expect(leakIn(`x ${secret}`, [secret])).toBeDefined();
    expect(leakIn("nothing here", [secret])).toBeUndefined();

    const log = (path: string, headers: Record<string, string> = {}) => leakIn(invocationLog(new Request(`${ORIGIN}${path}`, { headers })), [secret]);
    // How the dashboard sent its token before issue 079.
    expect(log("/live", { "sec-websocket-protocol": `alm.v1, bearer.${b64url(secret)}` })).toBeDefined();
    expect(log(`/live?t=${secret}`)).toBeDefined();
    expect(log(`/${secret}`)).toBeDefined();
    // Masked by name.
    expect(log("/live", { authorization: `Bearer ${secret}` })).toBeUndefined();
    expect(log(`/live?ticket_token=${secret}`)).toBeUndefined();
  });
});

describe("what a failure logs", () => {
  it("an unexpected fault in a workspace: the error's class and place, not its message or the workspace", async () => {
    const name = `acme.secret-project-${++counter}`;
    const ws = `/v1/workspaces/${name}`;
    const admin = (await call("POST", `${ws}/tokens`, OPERATOR, { role: "admin" })).body.token as string;
    vi.spyOn(console, "error").mockImplementation(() => {});
    const from = captured().length;
    await runInDurableObject(env.COORDINATOR.get(env.COORDINATOR.idFromName(name)), (instance) => {
      (instance as any).engine.expireStale = () => {
        delete (instance as any).engine.expireStale;
        throw new SyntaxError(`Unexpected token in "purpose of ${admin}"`);
      };
    });
    expect((await call("POST", `${ws}/resources`, admin, { key: "k", rank: 1 })).status).toBe(200);
    const lines = captured().slice(from).filter((l) => l.startsWith("expiry after request failed"));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('"error":"SyntaxError"');
    expect(lines[0]).not.toMatch(/purpose|acme/);
  });

  it("a refused tenant: the workspace's object id, not its name", async () => {
    const name = `acme.secret-project-${++counter}`;
    vi.spyOn(console, "log").mockImplementation(() => {});
    const from = captured().length;
    const id = env.COORDINATOR.idFromName(name);
    expect((await env.COORDINATOR.get(id).fetch(new Request("https://coordinator/state", { headers: { "x-alm-tenant": "intruder" } }))).status).toBe(404);
    const [event] = captured().slice(from).filter((l) => l.includes("tenant_refused")).map((l) => JSON.parse(l));
    expect(event).toMatchObject({ stamped: "intruder", object: id.toString() });
    expect(JSON.stringify(event)).not.toContain("acme");
  });
});
