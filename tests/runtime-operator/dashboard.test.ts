import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import worker from "../../src/index";
import { b64url, frames } from "../runtime/live-frames";

// Runs in the "runtime-operator" Vitest project, with API_TOKEN bound as in a deployment.
// The dashboard stream is the "read" operation: any valid token for the workspace (agent,
// admin or operator) may watch; anything else is refused before the socket opens.

const OPERATOR = env.API_TOKEN as string;
const ORIGIN = "https://example.test";
let counter = 0;

function workspace() {
  const name = `op-dash-${++counter}`;
  async function call(method: string, path: string, token?: string, body?: unknown) {
    const headers: Record<string, string> = {};
    if (token !== undefined) headers.authorization = `Bearer ${token}`;
    if (body !== undefined) headers["content-type"] = "application/json";
    const res = await worker.fetch(
      new Request(`${ORIGIN}/v1/workspaces/${name}/${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }),
      env,
    );
    return { status: res.status, body: (await res.json()) as any };
  }
  /** Opens the live socket; extra headers carry the credential. */
  function open(headers: Record<string, string> = {}, ws = name) {
    return worker.fetch(new Request(`${ORIGIN}/v1/workspaces/${ws}/live`, { headers: { upgrade: "websocket", ...headers } }), env);
  }
  return {
    name,
    open,
    get: (path: string, token?: string) => call("GET", path, token),
    post: (path: string, token: string | undefined, body: unknown = {}) => call("POST", path, token, body),
  };
}

/** A workspace with an admin token, a resource and an enrolled agent. */
async function setup() {
  const w = workspace();
  const admin = (await w.post("tokens", OPERATOR, { role: "admin" })).body;
  await w.post("resources", admin.token, { key: "migrations", rank: 10 });
  const agent = (await w.post("agents", admin.token, { name: "builder" })).body;
  return { w, admin, agent };
}

const asHeader = (token: string) => ({ authorization: `Bearer ${token}` });
const asProtocol = (token: string) => ({ "sec-websocket-protocol": `alm.v1, bearer.${b64url(token)}` });

describe("live dashboard auth (operator mode)", () => {
  it("rejects a socket with no credential before waking the Durable Object", async () => {
    const { w } = await setup();
    const res = await w.open();
    expect(res.status).toBe(401);
    expect(res.webSocket).toBeNull();
    expect(((await res.json()) as any).error).toBe("unauthorized");
    // Only the alm.v1 protocol: still no credential.
    expect((await w.open({ "sec-websocket-protocol": "alm.v1" })).status).toBe(401);
  });

  it("rejects unknown, malformed and undecodable tokens with 401", async () => {
    const { w } = await setup();
    expect((await w.open(asHeader("alm_unknown"))).status).toBe(401);
    expect((await w.open(asProtocol("alm_unknown"))).status).toBe(401);
    expect((await w.open({ authorization: `Basic ${OPERATOR}` })).status).toBe(401);
    expect((await w.open({ "sec-websocket-protocol": "alm.v1, bearer.!!not-base64!!" })).status).toBe(401);
  });

  it("rejects a token from another workspace with 401", async () => {
    const { admin, agent } = await setup();
    const other = workspace();
    await other.post("tokens", OPERATOR, { role: "admin" });
    expect((await other.open(asHeader(admin.token))).status).toBe(401);
    expect((await other.open(asProtocol(agent.token))).status).toBe(401);
  });

  it.each([
    ["operator", "header"],
    ["operator", "subprotocol"],
    ["admin", "header"],
    ["admin", "subprotocol"],
    ["agent", "header"],
    ["agent", "subprotocol"],
  ] as const)("lets a %s token watch, sent as a %s", async (who, how) => {
    const { w, admin, agent } = await setup();
    const token = who === "operator" ? OPERATOR : who === "admin" ? admin.token : agent.token;
    const res = await w.open(how === "header" ? asHeader(token) : asProtocol(token));
    expect(res.status).toBe(101);
    if (how === "subprotocol") expect(res.headers.get("sec-websocket-protocol")).toBe("alm.v1");
    const snap = await frames(res).next();
    expect(snap.type).toBe("snapshot");
    expect(snap.resources.map((r: any) => r.key)).toEqual(["migrations"]);
  });

  it("streams the grant to an agent's dashboard", async () => {
    const { w, agent } = await setup();
    const live = frames(await w.open(asProtocol(agent.token)));
    await live.next();
    const claim = await w.post("claim", agent.token, { key: "migrations", nonce: "n1" });
    expect(claim.body.status).toBe("granted");
    const frame = await live.until((f) => f.events.some((e: any) => e.event === "claim_granted"));
    expect(frame.leases).toEqual([expect.objectContaining({ id: claim.body.lease.id, agentId: agent.id })]);
  });

  it("stays read-only for an agent token: client frames never act", async () => {
    const { w, admin, agent } = await setup();
    const live = frames(await w.open(asProtocol(agent.token)));
    await live.next();
    live.ws.send(JSON.stringify({ op: "claim", key: "migrations", nonce: "x" }));
    live.ws.send("resync");
    expect((await live.next()).type).toBe("snapshot");
    expect((await w.get("state", admin.token)).body.leases).toEqual([]);
  });

  it("never echoes the token, in headers or frames", async () => {
    const { w, admin } = await setup();
    const res = await w.open(asProtocol(admin.token));
    expect(res.headers.get("sec-websocket-protocol")).toBe("alm.v1");
    const snap = await frames(res).next();
    expect(JSON.stringify(snap)).not.toContain(admin.token);
  });

  it("closes an open socket with 1008 once its token is revoked, and refuses it afterwards", async () => {
    const { w, admin, agent } = await setup();
    const watcher = (await w.post("agents", admin.token, { name: "watcher" })).body;
    const live = frames(await w.open(asProtocol(watcher.token)));
    await live.next();
    const adminLive = frames(await w.open(asHeader(admin.token)));
    await adminLive.next();

    expect((await w.post("revoke", admin.token, { tokenId: watcher.tokenId })).status).toBe(200);
    expect(await live.closed()).toBe(1008);
    // Other viewers keep streaming, and see the revocation.
    const frame = await adminLive.until((f) => f.events.some((e: any) => e.event === "token_revoked"));
    expect(frame.type).toBe("events");

    expect((await w.open(asProtocol(watcher.token))).status).toBe(401);
    // An unrelated agent's commit does not reopen anything.
    expect((await w.post("claim", agent.token, { key: "migrations", nonce: "n1" })).body.status).toBe("granted");
  });

  it("closes a socket with 1008 once its token expires, and answers 401 everywhere afterwards", async () => {
    const { w, admin } = await setup();
    const short = (await w.post("agents", admin.token, { name: "short", expiresInSeconds: 1 })).body;
    expect(typeof short.expiresAt).toBe("number");
    const live = frames(await w.open(asProtocol(short.token)));
    await live.next();
    expect((await w.get("state", short.token)).status).toBe(200);

    await new Promise((r) => setTimeout(r, 1200));
    live.ws.send("resync"); // the socket re-checks its credential on every message
    expect(await live.closed()).toBe(1008);
    for (const path of ["state", "ledger", "reachability", "settings"]) {
      expect((await w.get(path, short.token)).status).toBe(401);
    }
    expect((await w.post("claim", short.token, { key: "migrations", nonce: "x" })).status).toBe(401);
    expect((await w.open(asProtocol(short.token))).status).toBe(401);
    // A token without an expiry is unaffected.
    expect((await w.get("state", admin.token)).status).toBe(200);
  });

  it("lets an admin token carry an expiry, and refuses a bad one", async () => {
    const { w, admin } = await setup();
    const res = await w.post("tokens", admin.token, { role: "admin", expiresInSeconds: 3600 });
    expect(res.status).toBe(200);
    expect(res.body.expiresAt).toBeGreaterThan(Date.now());
    expect((await w.post("tokens", admin.token, { role: "admin", expiresInSeconds: -1 })).status).toBe(400);
  });

  it("serves the page shell without a token; it carries no workspace data and a strict CSP", async () => {
    const { w } = await setup();
    const res = await worker.fetch(new Request(`${ORIGIN}/dashboard/${w.name}`), env);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    const csp = res.headers.get("content-security-policy") ?? "";
    expect(csp).toContain("default-src 'none'");
    expect(csp).toMatch(/script-src 'nonce-[0-9a-f]{32}'/);
    const html = await res.text();
    expect(html).not.toContain("migrations");
    expect(html).not.toContain("__NONCE__");
  });
});
