import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import worker from "../../src/index";
import { frames, openWithTicket } from "../runtime/live-frames";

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
const send = (url: string, init?: RequestInit) => worker.fetch(new Request(url, init), env);
/** As the page does it: the token buys a ticket, and the ticket opens the socket (docs/issues/079). */
const byTicket = (w: { name: string }, token: string) => openWithTicket(send, `${ORIGIN}/v1/workspaces/${w.name}`, token);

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

  it("rejects unknown, malformed and misplaced tokens with 401", async () => {
    const { w } = await setup();
    expect((await w.open(asHeader("alm_unknown"))).status).toBe(401);
    expect((await byTicket(w, "alm_unknown")).status).toBe(401);
    expect((await w.open({ authorization: `Basic ${OPERATOR}` })).status).toBe(401);
    // The subprotocol no longer carries a token, not even a good one: logs would record it (issue 079).
    expect((await w.open({ "sec-websocket-protocol": "alm.v1, bearer.YWJj" })).status).toBe(401);
  });

  it("rejects a token from another workspace with 401", async () => {
    const { admin, agent } = await setup();
    const other = workspace();
    await other.post("tokens", OPERATOR, { role: "admin" });
    expect((await other.open(asHeader(admin.token))).status).toBe(401);
    expect((await byTicket(other, agent.token)).status).toBe(401);
  });

  it.each([
    ["operator", "header"],
    ["operator", "ticket"],
    ["admin", "header"],
    ["admin", "ticket"],
    ["agent", "header"],
    ["agent", "ticket"],
  ] as const)("lets a %s token watch, sent as a %s", async (who, how) => {
    const { w, admin, agent } = await setup();
    const token = who === "operator" ? OPERATOR : who === "admin" ? admin.token : agent.token;
    const res = await (how === "header" ? w.open(asHeader(token)) : byTicket(w, token));
    expect(res.status).toBe(101);
    if (how === "ticket") expect(res.headers.get("sec-websocket-protocol")).toBe("alm.v1");
    const snap = await frames(res).next();
    expect(snap.type).toBe("snapshot");
    expect(snap.resources.map((r: any) => r.key)).toEqual(["migrations"]);
  });

  it("takes a ticket once, for the socket only, in its own workspace only, while its token is valid", async () => {
    const { w, admin } = await setup();
    const other = await setup();
    const base = `${ORIGIN}/v1/workspaces/${w.name}`;
    const watcher = (await w.post("agents", admin.token, { name: "watcher" })).body;
    const ticket = async () => (await w.post("live/ticket", watcher.token)).body as { ticket: string; expiresAt: number };
    const open = (t: string, at = base) => send(`${at}/live?ticket_token=${t}`, { headers: { upgrade: "websocket" } });

    const first = await ticket();
    expect(first.ticket).toMatch(/^almlive_/);
    expect(first.expiresAt).toBeGreaterThan(Date.now());
    expect(first.expiresAt).toBeLessThanOrEqual(Date.now() + 30_000);
    // Not a credential for anything else, and trying does not spend it.
    expect((await w.get("state", first.ticket)).status).toBe(401);
    expect((await w.post("live/ticket", first.ticket)).status).toBe(401);
    expect((await open(first.ticket, `${ORIGIN}/v1/workspaces/${other.w.name}`)).status).toBe(401);
    expect((await open(first.ticket)).status).toBe(101);
    expect((await open(first.ticket)).status).toBe(401);
    expect((await open("almlive_made_up")).status).toBe(401);
    // A token is not accepted in the URL.
    expect((await send(`${base}/live?ticket_token=${watcher.token}`, { headers: { upgrade: "websocket" } })).status).toBe(401);

    // Revoking the token kills a ticket already issued.
    const late = await ticket();
    await w.post("revoke", admin.token, { tokenId: watcher.tokenId });
    expect((await open(late.ticket)).status).toBe(401);
    expect((await w.post("live/ticket", watcher.token)).status).toBe(401);
    expect((await w.post("live/ticket", undefined)).status).toBe(401);
  });

  it("streams the grant to an agent's dashboard", async () => {
    const { w, agent } = await setup();
    const live = frames(await byTicket(w, agent.token));
    await live.next();
    const claim = await w.post("claim", agent.token, { key: "migrations", nonce: "n1" });
    expect(claim.body.status).toBe("granted");
    const frame = await live.until((f) => f.events.some((e: any) => e.event === "claim_granted"));
    expect(frame.leases).toEqual([expect.objectContaining({ id: claim.body.lease.id, agentId: agent.id })]);
  });

  it("stays read-only for an agent token: client frames never act", async () => {
    const { w, admin, agent } = await setup();
    const live = frames(await byTicket(w, agent.token));
    await live.next();
    live.ws.send(JSON.stringify({ op: "claim", key: "migrations", nonce: "x" }));
    live.ws.send("resync");
    expect((await live.next()).type).toBe("snapshot");
    expect((await w.get("state", admin.token)).body.leases).toEqual([]);
  });

  it("tells the page who may revoke, and refuses an agent whatever the page shows (issue 149)", async () => {
    const { w, admin, agent } = await setup();
    const other = (await w.post("agents", admin.token, { name: "other" })).body;
    const told = async (token: string) => (await frames(await byTicket(w, token)).next()).mayRevoke;
    expect([await told(OPERATOR), await told(admin.token), await told(agent.token)]).toEqual([true, true, false]);

    const byHand = await w.post("revoke", agent.token, { agentId: other.id });
    expect([byHand.status, byHand.body.error]).toEqual([403, "forbidden"]);
    // A ticket opens the socket and nothing else, even an administrator's.
    const { ticket } = (await w.post("live/ticket", admin.token)).body;
    expect((await w.post("revoke", ticket, { agentId: other.id })).status).toBe(401);
    // The socket itself revokes nothing.
    const live = frames(await byTicket(w, admin.token));
    await live.next();
    live.ws.send(JSON.stringify({ op: "revoke", agentId: other.id }));
    live.ws.send("resync");
    expect((await live.next()).reachability.agents.map((a: any) => a.agentId)).toContain(other.id);

    expect((await w.post("revoke", admin.token, { agentId: other.id })).status).toBe(200);
    const frame = await live.until((f) => f.events.some((e: any) => e.event === "agent_revoked"));
    expect(frame.reachability.agents.map((a: any) => a.agentId)).not.toContain(other.id);
    expect(frame.events.find((e: any) => e.event === "agent_revoked")).toMatchObject({ agentId: other.id, actor: { role: "admin", tokenId: admin.id } });
  });

  it("never echoes the token, in headers or frames", async () => {
    const { w, admin } = await setup();
    const res = await byTicket(w, admin.token);
    expect(res.headers.get("sec-websocket-protocol")).toBe("alm.v1");
    const snap = await frames(res).next();
    expect(JSON.stringify(snap)).not.toContain(admin.token);
  });

  it("closes an open socket with 1008 once its token is revoked, and refuses it afterwards", async () => {
    const { w, admin, agent } = await setup();
    const watcher = (await w.post("agents", admin.token, { name: "watcher" })).body;
    const live = frames(await byTicket(w, watcher.token));
    await live.next();
    const adminLive = frames(await w.open(asHeader(admin.token)));
    await adminLive.next();

    expect((await w.post("revoke", admin.token, { tokenId: watcher.tokenId })).status).toBe(200);
    expect(await live.closed()).toBe(1008);
    // Other viewers keep streaming, and see the revocation.
    const frame = await adminLive.until((f) => f.events.some((e: any) => e.event === "token_revoked"));
    expect(frame.type).toBe("events");

    expect((await byTicket(w, watcher.token)).status).toBe(401);
    // An unrelated agent's commit does not reopen anything.
    expect((await w.post("claim", agent.token, { key: "migrations", nonce: "n1" })).body.status).toBe("granted");
  });

  it("closes a socket with 1008 once its token expires, and answers 401 everywhere afterwards", async () => {
    const { w, admin } = await setup();
    const short = (await w.post("agents", admin.token, { name: "short", expiresInSeconds: 1 })).body;
    expect(typeof short.expiresAt).toBe("number");
    const live = frames(await byTicket(w, short.token));
    await live.next();
    expect((await w.get("state", short.token)).status).toBe(200);

    await new Promise((r) => setTimeout(r, 1200));
    live.ws.send("resync"); // the socket re-checks its credential on every message
    expect(await live.closed()).toBe(1008);
    for (const path of ["state", "ledger", "reachability", "settings"]) {
      expect((await w.get(path, short.token)).status).toBe(401);
    }
    expect((await w.post("claim", short.token, { key: "migrations", nonce: "x" })).status).toBe(401);
    expect((await byTicket(w, short.token)).status).toBe(401);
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
