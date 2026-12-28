import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { CoordinationEngine } from "../../src/core/engine";
import worker from "../../src/index";
import "../../src/mcp/server"; // loaded here, not inside the first test that calls /mcp (tests/mcp-preload.test.ts)
import { SqlStore } from "../../src/do/sql-store";
import { ROUTES } from "../../src/do/coordinator";
import { signWebhookBody } from "../../src/github/signature";
import { FakeGitHub } from "../github-fake";
import { eventOf, fixture, REPO } from "../github-fixtures";
import { frames, openWithTicket } from "../runtime/live-frames";

// Tenants (docs/issues/049) through the real Worker, tenant registry, Coordinators and SQLite, with the
// operator secret bound as in a deployment. The heart of this file is the cross-tenant matrix: every
// route, every way into a workspace (REST, MCP, the dashboard WebSocket, the GitHub webhook) and every
// credential another tenant, the operator or nobody could present. All of it must be refused, and the
// victim's ledger must not move.

const OPERATOR = env.API_TOKEN as string;
const ORIGIN = "https://example.test";
let counter = 0;

function workerFetch(input: string, init?: RequestInit, withEnv: typeof env = env): Promise<Response> {
  return worker.fetch(new Request(input, init), withEnv);
}

interface Reply {
  status: number;
  body: any;
  res: Response;
}

async function call(method: string, path: string, opts: { token?: string; body?: unknown; headers?: Record<string, string> } = {}): Promise<Reply> {
  const headers: Record<string, string> = { ...(opts.headers ?? {}) };
  if (opts.token !== undefined) headers.authorization = `Bearer ${opts.token}`;
  if (opts.body !== undefined) headers["content-type"] = "application/json";
  const res = await workerFetch(`${ORIGIN}${path}`, { method, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) });
  let body: any = null;
  try {
    body = await res.clone().json();
  } catch {
    /* not JSON */
  }
  return { status: res.status, body, res };
}
const get = (path: string, token?: string) => call("GET", path, { token });
const post = (path: string, token: string | undefined, body: unknown = {}) => call("POST", path, { token, body });
const refused = (r: Reply) => [401, 403, 404].includes(r.status);

interface Tenant {
  id: string;
  /** The tenant administrator's credential. */
  cred: string;
  /** Path prefix of the tenant's workspace "main". */
  base: string;
  admin: { id: string; token: string };
  agent: { id: string; token: string };
}

/** A tenant with one workspace "main": an admin token, a resource and an enrolled agent. */
async function makeTenant(): Promise<Tenant> {
  const id = `t${++counter}x${Math.random().toString(36).slice(2, 6)}`;
  const created = await post("/v1/tenants", OPERATOR, { id, label: `tenant ${id}`, reason: "test" });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  expect(created.body.credential).toBeUndefined();
  const enrolled = await post(`/v1/tenants/${id}/enroll`, undefined, { code: created.body.enrollment.code });
  expect(enrolled.status, JSON.stringify(enrolled.body)).toBe(200);
  const cred = enrolled.body.credential as string;
  const ws = await post(`/v1/tenants/${id}/workspaces`, cred, { name: "main" });
  expect(ws.status, JSON.stringify(ws.body)).toBe(201);
  const base = `/v1/tenants/${id}/workspaces/main`;
  const admin = (await post(`${base}/tokens`, cred, { role: "admin", label: "first admin" })).body;
  expect(admin.token).toBeTruthy();
  expect((await post(`${base}/resources`, admin.token, { key: "res:a", rank: 10 })).status).toBe(200);
  const agent = (await post(`${base}/agents`, admin.token, { name: "builder" })).body;
  return { id, cred, base, admin: { id: admin.id, token: admin.token }, agent: { id: agent.id, token: agent.token } };
}

/** Every route once, as `token`, against `base`. Bodies are valid in the victim, so only the credential is wrong. */
const OPS: [string, string, unknown?][] = [
  ["GET", "state"],
  ["GET", "ledger?since=0"],
  ["GET", "metrics?days=30"],
  ["GET", "live"],
  ["POST", "live/ticket", {}],
  ["GET", "holders?key=res:a"],
  ["GET", "verify"],
  ["POST", "fence", { key: "res:a", fencingToken: 1 }],
  ["GET", "tokens"],
  ["POST", "tokens", { role: "admin", label: "planted" }],
  ["POST", "revoke", { agentId: "someone" }],
  ["GET", "settings"],
  ["POST", "settings", { mergeGate: "required" }],
  ["POST", "resources", { key: "res:planted", rank: 99 }],
  ["POST", "agents", { name: "planted" }],
  ["POST", "claim", { key: "res:a", nonce: "cross-1" }],
  ["POST", "claim/batch", { keys: ["res:a"], nonce: "cross-4" }],
  ["POST", "sort", { keys: ["res:a"] }],
  ["POST", "heartbeat", {}],
  ["POST", "release", { leaseId: "x" }],
  ["POST", "takeover", { leaseId: "x", nonce: "cross-2" }],
  ["GET", "notice-address"],
  ["POST", "notice-address", { kind: "slack", url: "https://hooks.slack.com/services/T0/B0/planted" }],
  ["POST", "notice-address/remove", {}],
  ["GET", "probes"],
  ["POST", "probes", { prefix: "res:", url: "https://probe.example.com/free" }],
  ["POST", "probes/remove", { prefix: "res:" }],
  ["POST", "probes/secret", {}],
  ["GET", "grant-targets"],
  ["POST", "grant-targets", { resource: "db1", keys: ["res:a"] }],
  ["POST", "grant-targets/remove", { resource: "db1" }],
  ["POST", "grant-targets/key", { resource: "db1" }],
  ["POST", "grant-targets/key/activate", { resource: "db1", kid: "k1" }],
  ["POST", "grant", { leaseId: "x", resource: "db1", epoch: "e1" }],
  ["POST", "gates", { sha: "a".repeat(40), status: "passed" }],
  ["POST", "write-refused", { key: "res:a", fencingToken: 1, reason: "stale_token", nonce: "cross-5" }],
  ["GET", "write-refused"],
  ["POST", "escalate", { reason: "cross-tenant attempt", nonce: "cross-3" }],
  ["POST", "wait/withdraw", { waitId: "x" }],
  ["POST", "sign-off", {}],
  ["GET", "reachability"],
  ["GET", "reachability?agentId=someone"],
];

describe("the cross-tenant matrix covers every Coordinator route", () => {
  it("lists each route the Coordinator serves", () => {
    const served = Object.keys(ROUTES).sort();
    const covered = [...new Set(OPS.map(([m, p]) => `${m} ${p.split("?")[0]}`))].sort();
    expect(covered).toEqual(served);
  });
});

describe("tenant lifecycle", () => {
  it("is the operator's: every other credential, and none, is refused", async () => {
    const t = await makeTenant();
    const attackers: [string, string | undefined][] = [["none", undefined], ["garbage", "alm_garbage"], ["workspace admin", t.admin.token], ["agent", t.agent.token], ["tenant administrator", t.cred]];
    for (const [who, token] of attackers) {
      for (const r of [
        await post("/v1/tenants", token, { id: `evil-${counter}` }),
        await get("/v1/tenants", token),
        await post(`/v1/tenants/${t.id}/suspend`, token),
        await post(`/v1/tenants/${t.id}/resume`, token),
        await post(`/v1/tenants/${t.id}/installations`, token, { installationId: 5 }),
      ]) {
        expect(refused(r), `${who}: ${r.status}`).toBe(true);
      }
    }
    expect((await get(`/v1/tenants/${t.id}`)).status).toBe(401);
    // The tenant is still active and nothing was created.
    const list = (await get("/v1/tenants", OPERATOR)).body as any[];
    expect(list.find((x) => x.id === t.id)).toMatchObject({ status: "active", workspaceCount: 1, installations: [] });
    expect(list.some((x) => String(x.id).startsWith("evil-"))).toBe(false);
  });

  it("gives the operator an enrollment code, never the tenant's credential, and never a hash or a secret in a listing", async () => {
    const t = await makeTenant();
    expect(t.cred).toMatch(/^almt_/);
    const listing = JSON.stringify((await get("/v1/tenants", OPERATOR)).body) + JSON.stringify((await get(`/v1/tenants/${t.id}`, OPERATOR)).body);
    expect(listing).not.toContain(t.cred);
    expect(listing).not.toMatch(/credentialHash|recoveryHash|"hash"|almt_|almenroll_|almrecover_/);
    expect((await post("/v1/tenants", OPERATOR, { id: t.id, reason: "test" })).status).toBe(409);
  });

  it.each(["default", "operator", "Acme", "a:b", "-x", "x".repeat(41), ""])("refuses the tenant id %j", async (id) => {
    const r = await post("/v1/tenants", OPERATOR, { id, reason: "test" });
    expect(r.status).toBe(400);
  });

  it("is refused to the operator secret where it would reach a tenant's workspaces", async () => {
    const t = await makeTenant();
    expect((await post(`/v1/tenants/${t.id}/workspaces`, OPERATOR, { name: "sneaky" })).status).toBe(403);
    expect((await get(`/v1/tenants/${t.id}/workspaces`, OPERATOR)).status).toBe(403);
    // But it may see the tenant's summary and lifecycle events: those are its own audit trail.
    expect((await get(`/v1/tenants/${t.id}`, OPERATOR)).body).toMatchObject({ id: t.id, workspaceCount: 1 });
    expect((await get(`/v1/tenants/${t.id}/events`, OPERATOR)).status).toBe(200);
  });

  it("creates workspaces only explicitly: a name nobody created does not exist, and calling it creates nothing", async () => {
    const t = await makeTenant();
    const ghost = `/v1/tenants/${t.id}/workspaces/ghost`;
    // The tenant's administrator is told it does not exist; anyone else gets what a bad token gets.
    expect((await get(`${ghost}/state`, t.cred)).status).toBe(404);
    for (const token of [t.admin.token, t.agent.token, "alm_garbage"]) expect((await get(`${ghost}/state`, token)).status, token).toBe(401);
    expect(((await get(`/v1/tenants/${t.id}/workspaces`, t.cred)).body as any[]).map((w) => w.name)).toEqual(["main"]);
    expect((await post(`/v1/tenants/${t.id}/workspaces`, t.cred, { name: "ghost" })).body).toMatchObject({ created: true });
    expect((await get(`${ghost}/state`, t.cred)).status).toBe(200);
    expect((await post(`/v1/tenants/${t.id}/workspaces`, t.cred, { name: "ghost" })).body).toMatchObject({ created: false });
    for (const bad of ["", "a b", "a:b", "x".repeat(129)]) expect((await post(`/v1/tenants/${t.id}/workspaces`, t.cred, { name: bad })).status, bad).toBe(400);
  });

  it("answers an unknown tenant, a missing workspace and a wrong token in exactly the same way", async () => {
    const t = await makeTenant();
    const wrongToken = await get(`${t.base}/state`, "alm_garbage");
    const missingWorkspace = await get(`/v1/tenants/${t.id}/workspaces/nope/state`, "alm_garbage");
    const unknownTenant = await get(`/v1/tenants/no-such-tenant/workspaces/main/state`, "alm_garbage");
    expect(wrongToken.status).toBe(401);
    for (const r of [missingWorkspace, unknownTenant]) {
      expect(r.status).toBe(wrongToken.status);
      expect(r.body).toEqual(wrongToken.body);
      expect(r.res.headers.get("www-authenticate")).toBe(wrongToken.res.headers.get("www-authenticate"));
    }
  });

  it("refuses operator rotation (403); the tenant rotates its own credential, and the old one works through its grace period", async () => {
    const t = await makeTenant();
    const byOperator = await post(`/v1/tenants/${t.id}/rotate`, OPERATOR);
    expect(byOperator.status).toBe(403);
    expect(byOperator.body.credential).toBeUndefined();
    expect((await post(`/v1/tenants/${t.id}/rotate`, t.agent.token)).status).toBe(401);
    const rotated = await post(`/v1/tenants/${t.id}/rotate`, t.cred);
    expect(rotated.status).toBe(200);
    const fresh = rotated.body.credential as string;
    expect(fresh).toMatch(/^almt_/);
    expect(fresh).not.toBe(t.cred);
    expect(rotated.body.tenant.previousCredentialExpiresAt).toBeGreaterThan(Date.now() + 23 * 3600_000);
    for (const cred of [t.cred, fresh]) expect((await get(`${t.base}/state`, cred)).status).toBe(200);
    // The replaced credential cannot rotate again; the new one can, which ends the first one's grace.
    expect((await post(`/v1/tenants/${t.id}/rotate`, t.cred)).status).toBe(401);
    const events = (await get(`/v1/tenants/${t.id}/events`, fresh)).body as any[];
    expect(events.map((e) => [e.event, e.actor.role])).toEqual([
      ["tenant_created", "operator"],
      ["tenant_enrolled", "enrollment_code"],
      ["workspace_created", "tenant_admin"],
      ["tenant_credential_rotated", "tenant_admin"],
    ]);
    // Workspace tokens are untouched by a rotation.
    expect((await get(`${t.base}/state`, t.agent.token)).status).toBe(200);
  });
});

describe("a tenant administrator", () => {
  it("mints workspace admin tokens and manages the workspace, and the ledger names the tenant", async () => {
    const t = await makeTenant();
    const minted = await post(`${t.base}/tokens`, t.cred, { role: "admin", label: "from tenant admin" });
    expect(minted.status).toBe(200);
    expect((await post(`${t.base}/resources`, t.cred, { key: "res:b", rank: 20 })).status).toBe(200);
    expect((await post(`${t.base}/settings`, t.cred, { mergeGate: "required" })).status).toBe(200);
    const rows = (await get(`${t.base}/ledger?since=0`, t.admin.token)).body as any[];
    const issued = rows.find((r) => r.event === "token_issued" && r.detail?.includes(minted.body.id));
    expect(issued.actor).toEqual({ role: "tenant_admin", tenantId: t.id });
    const byToken = rows.find((r) => r.event === "resource_defined" && r.key === "res:a");
    expect(byToken.actor).toEqual({ role: "admin", tokenId: t.admin.id, label: "first admin", tenantId: t.id });
    expect(rows.every((r) => r.actor === undefined || r.actor.tenantId === t.id)).toBe(true);
    // The token it minted works in this workspace.
    expect((await get(`${t.base}/state`, minted.body.token)).status).toBe(200);
  });

  it("cannot act as an agent, and cannot open the dashboard socket", async () => {
    const t = await makeTenant();
    expect((await post(`${t.base}/claim`, t.cred, { key: "res:a", nonce: "x" })).status).toBe(403);
    expect((await post(`${t.base}/heartbeat`, t.cred, {})).status).toBe(403);
    const live = await workerFetch(`${ORIGIN}${t.base}/live`, { headers: { upgrade: "websocket", authorization: `Bearer ${t.cred}` } });
    expect(live.status).toBe(403);
    expect(live.webSocket).toBeNull();
  });
});

describe("cross-tenant isolation over REST", () => {
  // Every route, for every attacker, against each of two tenants in turn: over 400 requests, so one test per attacker and victim.
  describe("refuses every route to every credential that is not the victim tenant's own, and the victim's ledger does not move", () => {
    let tenants: [Tenant, Tenant];
    let legacyAdmin: string;
    beforeAll(async () => {
      tenants = [await makeTenant(), await makeTenant()];
      // A default-tenant workspace that also happens to be called "main", with its own admin token.
      legacyAdmin = (await post("/v1/workspaces/main/tokens", OPERATOR, { role: "admin" })).body.token as string;
      expect(legacyAdmin).toBeTruthy();
    });
    const attackers: [string, (other: Tenant) => string | undefined][] = [
      ["no credential", () => undefined],
      ["a made-up token", () => "alm_made_up"],
      ["the other tenant's administrator", (other) => other.cred],
      ["the other tenant's workspace admin", (other) => other.admin.token],
      ["the other tenant's agent", (other) => other.agent.token],
      ["the operator secret", () => OPERATOR],
      ["a default-tenant workspace admin of the same name", () => legacyAdmin],
    ];

    describe.each([["first", 0], ["second", 1]] as const)("the %s tenant", (_name, index) => {
      it.each(attackers)("from %s", async (who, tokenOf) => {
        const victim = tenants[index];
        const token = tokenOf(tenants[1 - index]);
        const before = (await get(`${victim.base}/ledger?since=0`, victim.admin.token)).body as any[];
        const tokensBefore = (await get(`${victim.base}/tokens`, victim.admin.token)).body as any[];
        for (const [method, path, body] of OPS) {
          const r = await call(method, `${victim.base}/${path}`, { token, body, headers: path === "live" ? { upgrade: "websocket" } : {} });
          expect(refused(r), `${who}: ${method} ${path} -> ${r.status} ${JSON.stringify(r.body)}`).toBe(true);
          expect(r.res.webSocket, `${who}: ${path}`).toBeNull();
        }
        // Deletion (docs/issues/071): the workspace, and the tenant itself. The operator may delete a tenant (tenant
        // lifecycle is the operator's), so it is left out of that one; it may never delete a tenant's workspace.
        const deleteWorkspace = await call("DELETE", victim.base, { token });
        expect(refused(deleteWorkspace), `${who}: DELETE workspace -> ${deleteWorkspace.status}`).toBe(true);
        if (token !== OPERATOR) {
          const deleteTenant = await call("DELETE", `/v1/tenants/${victim.id}`, { token });
          expect(refused(deleteTenant), `${who}: DELETE tenant -> ${deleteTenant.status}`).toBe(true);
        }
        const after = (await get(`${victim.base}/ledger?since=0`, victim.admin.token)).body as any[];
        expect(after).toEqual(before);
        // Nothing was marked for deletion, and the tenant's events show no deletion.
        expect((await get(`/v1/tenants/${victim.id}`, OPERATOR)).body.deletingSince).toBeUndefined();
        const events = (await get(`/v1/tenants/${victim.id}/events`, victim.cred)).body as any[];
        expect(events.some((e) => /delet/.test(e.event))).toBe(false);
        expect(((await get(`${victim.base}/tokens`, victim.admin.token)).body as any[]).length).toBe(tokensBefore.length);
        expect((await get(`${victim.base}/state`, victim.agent.token)).status).toBe(200); // the owner is unaffected
      });
    });
  });

  it("keeps same-named workspaces and agents of two tenants fully apart", async () => {
    const a = await makeTenant();
    const b = await makeTenant();
    // Both have a workspace "main", a resource "res:a" and an agent "builder". Both agents take the same lock at once.
    const claimA = await post(`${a.base}/claim`, a.agent.token, { key: "res:a", nonce: "n1" });
    const claimB = await post(`${b.base}/claim`, b.agent.token, { key: "res:a", nonce: "n1" });
    expect(claimA.body.status).toBe("granted");
    expect(claimB.body.status).toBe("granted");
    // A's lease is invisible to B, and B's fence check does not validate A's token.
    expect(((await get(`${b.base}/state`, b.agent.token)).body as any).leases.map((l: any) => l.agentId)).toEqual([b.agent.id]);
    expect(((await get(`${a.base}/holders?key=res:a`, a.agent.token)).body as any[]).map((l) => l.agentId)).toEqual([a.agent.id]);
    // A default-tenant workspace of the same name is a third, separate lock space.
    const legacyAdmin = (await post("/v1/workspaces/main/tokens", OPERATOR, { role: "admin" })).body.token as string;
    await post("/v1/workspaces/main/resources", legacyAdmin, { key: "res:a", rank: 10 });
    const legacyAgent = (await post("/v1/workspaces/main/agents", legacyAdmin, { name: "builder" })).body;
    expect((await post("/v1/workspaces/main/claim", legacyAgent.token, { key: "res:a", nonce: "n1" })).body.status).toBe("granted");
  });

  it("cannot be reached by naming another tenant's Durable Object through the workspace name", async () => {
    const a = await makeTenant();
    // A default-tenant workspace name cannot contain ':', so no route spells a tenant's Durable Object name.
    for (const name of [`${a.id}:main`, `${a.id}%3Amain`, `${a.id}/main`, `..%2F${a.id}`]) {
      for (const token of [OPERATOR, a.admin.token, a.cred]) expect((await get(`/v1/workspaces/${name}/state`, token)).status, name).toBe(404);
    }
    // A default workspace named like the tenant's, or like "<tenant>.main", is a different object.
    await post(`/v1/workspaces/${a.id}/tokens`, OPERATOR, { role: "admin" });
    await post(`/v1/workspaces/${a.id}.main/tokens`, OPERATOR, { role: "admin" });
    expect(((await get(`${a.base}/tokens`, a.admin.token)).body as any[]).length).toBe(2); // its admin token and its agent's, nothing else
    // The registry can still create the tenant's workspace of a name a stray request tried: it was never bound elsewhere.
    expect((await post(`/v1/tenants/${a.id}/workspaces`, a.cred, { name: "never-bound" })).status).toBe(201);
  });

  it("ignores the headers a client sends to name a tenant or an administrator", async () => {
    const a = await makeTenant();
    const b = await makeTenant();
    const forged = { "x-alm-tenant": a.id, "x-alm-tenant-admin": a.id };
    // No credential, or a wrong one, plus the forged headers: still refused, on a tenant's route and on the default tenant's.
    for (const path of [`${a.base}/tokens`, `${b.base}/tokens`, "/v1/workspaces/main/tokens"]) {
      expect(refused(await call("GET", path, { headers: forged })), path).toBe(true);
      expect(refused(await call("GET", path, { token: "alm_made_up", headers: forged })), path).toBe(true);
    }
    // B's admin token with headers naming A: it still only means B's workspace.
    expect(refused(await call("GET", `${a.base}/tokens`, { token: b.admin.token, headers: forged }))).toBe(true);
    expect((await call("GET", `${b.base}/tokens`, { token: b.admin.token, headers: forged })).status).toBe(200);
    // A legitimate default-tenant call is not turned into one for A by the headers.
    const legacyAdmin = (await post("/v1/workspaces/hdr/tokens", OPERATOR, { role: "admin" })).body.token as string;
    const ledger = (await call("GET", "/v1/workspaces/hdr/ledger?since=0", { token: legacyAdmin, headers: forged })).body as any[];
    expect(ledger.every((r) => r.actor?.tenantId === "default")).toBe(true);
  });

  it("keeps the operator secret out of tenants but in the default tenant, where it always worked", async () => {
    const t = await makeTenant();
    for (const [method, path, body] of OPS) {
      expect((await call(method, `${t.base}/${path}`, { token: OPERATOR, body, headers: path === "live" ? { upgrade: "websocket" } : {} })).status, path).toBe(403);
    }
    expect((await post("/v1/workspaces/legacy-op/tokens", OPERATOR, { role: "admin" })).status).toBe(200);
    // The default tenant is also reachable by its own name.
    expect((await get("/v1/tenants/default/workspaces/legacy-op/state", OPERATOR)).status).toBe(200);
    // A tenant administrator's credential is not an administrator of the default tenant.
    expect(refused(await get("/v1/workspaces/legacy-op/state", t.cred))).toBe(true);
    expect(refused(await get("/v1/tenants/default/workspaces/legacy-op/state", t.cred))).toBe(true);
  });

  it("cannot configure a probe, rotate a probe secret or take a lease over across tenants, and a probe in one is invisible in the other", async () => {
    const a = await makeTenant();
    const b = await makeTenant();
    const probe = await post(`${a.base}/probes`, a.admin.token, { prefix: "res:", url: "https://probe.example.com/free" });
    expect(probe.status).toBe(200);
    expect(probe.body.secret).toBeTruthy();
    expect(((await get(`${b.base}/probes`, b.admin.token)).body as any[]).length).toBe(0);
    const lease = (await post(`${a.base}/claim`, a.agent.token, { key: "res:a", nonce: "p1" })).body.lease;
    for (const token of [b.admin.token, b.agent.token, b.cred]) {
      expect(refused(await post(`${a.base}/probes/secret`, token)), "secret").toBe(true);
      expect(refused(await post(`${a.base}/probes/remove`, token, { prefix: "res:" })), "remove").toBe(true);
      expect(refused(await post(`${a.base}/takeover`, token, { leaseId: lease.id, nonce: "t1" })), "takeover").toBe(true);
    }
    expect(((await get(`${a.base}/probes`, a.admin.token)).body as any[]).length).toBe(1);
    expect(((await get(`${a.base}/holders?key=res:a`, a.agent.token)).body as any[]).length).toBe(1);
  });
});

describe("reachability (issue 019) stays inside each tenant's workspace", () => {
  it("keeps contacts and settings per workspace: a foreign agent's calls are no contact here, and a setting in one tenant does not reach another", async () => {
    const a = await makeTenant();
    const b = await makeTenant();
    const agentsOf = async (t: Tenant) => ((await get(`${t.base}/reachability`, t.admin.token)).body as any).agents.map((x: any) => x.agentId);
    expect(await agentsOf(a)).toEqual([a.agent.id]);
    expect(await agentsOf(b)).toEqual([b.agent.id]);
    // The agent's own call is its contact; refused foreign calls (the matrix above, repeated here for reads) leave A's table as it was.
    await get(`${a.base}/state`, a.agent.token);
    const seenBefore = ((await get(`${a.base}/reachability?agentId=${a.agent.id}`, a.admin.token)).body as any).agents[0];
    for (const token of [b.agent.token, b.admin.token, b.cred, OPERATOR]) {
      expect(refused(await get(`${a.base}/reachability`, token))).toBe(true);
      expect(refused(await get(`${a.base}/reachability?agentId=${b.agent.id}`, token))).toBe(true);
      expect(refused(await post(`${a.base}/settings`, token, { reachability: { quietAfterMs: 1000, darkAfterMs: 2000 } }))).toBe(true);
    }
    expect(await agentsOf(a)).toEqual([a.agent.id]);
    expect(((await get(`${a.base}/reachability?agentId=${a.agent.id}`, a.admin.token)).body as any).agents[0].state).toBe(seenBefore.state);
    // B's agent id means nothing in A, and A's setting stays A's.
    expect(((await get(`${a.base}/reachability?agentId=${b.agent.id}`, a.admin.token)).body as any).agents).toEqual([]);
    const before = (await get(`${b.base}/settings`, b.admin.token)).body.reachability;
    expect((await post(`${a.base}/settings`, a.cred, { reachability: { quietAfterMs: 60_000, darkAfterMs: 120_000 } })).status).toBe(200);
    expect((await get(`${a.base}/settings`, a.admin.token)).body.reachability).toEqual({ quietAfterMs: 60_000, darkAfterMs: 120_000 });
    expect((await get(`${b.base}/settings`, b.admin.token)).body.reachability).toEqual(before);
  });

  it("names the tenant on the settings row, and writes agent_dark and agent_back without an actor, as in every tenant", async () => {
    const t = await makeTenant();
    await post(`${t.base}/settings`, t.cred, { reachability: { quietAfterMs: 60_000, darkAfterMs: 120_000 } });
    const settings = ((await get(`${t.base}/ledger?since=0`, t.admin.token)).body as any[]).find((r) => r.event === "settings_changed");
    expect(settings.actor).toEqual({ role: "tenant_admin", tenantId: t.id });
    // agent_dark is written by the alarm and agent_back by the agent's own contact: neither has a credential
    // to name, so neither has an actor, here as in every tenant. Both sit in this tenant's own ledger.
    const stub = env.COORDINATOR.get(env.COORDINATOR.idFromName(`${t.id}:main`));
    const clock = { now: Date.now() };
    await runInDurableObject(stub, (instance, state) => {
      const engine = new CoordinationEngine(new SqlStore(state.storage), () => clock.now);
      engine.bindTenant(t.id);
      (instance as unknown as { engine: CoordinationEngine }).engine = engine;
    });
    expect((await get(`${t.base}/state`, t.agent.token)).status).toBe(200); // contact at clock.now
    await post(`${t.base}/claim`, t.agent.token, { key: "res:a", nonce: "dark-1" });
    clock.now += 130_000;
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect((await get(`${t.base}/state`, t.agent.token)).status).toBe(200); // back
    const rows = (await get(`${t.base}/ledger?since=0`, t.admin.token)).body as any[];
    const dark = rows.filter((x) => x.event === "agent_dark");
    const back = rows.filter((x) => x.event === "agent_back");
    expect(dark).toHaveLength(1);
    expect(back).toHaveLength(1);
    for (const r of [...dark, ...back]) expect(r).toMatchObject({ agentId: t.agent.id });
    for (const r of [...dark, ...back]) expect(r.actor).toBeUndefined();
    // The rows the engine did attribute in this workspace still name the tenant.
    expect(settings.actor.tenantId).toBe(t.id);
  });
});

describe("cross-tenant isolation over MCP", () => {
  function rawPost(path: string, token?: string): Promise<Response> {
    return workerFetch(`${ORIGIN}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
  }

  it("serves a tenant's own agent at /mcp/<tenant>/<workspace> and refuses everyone else", async () => {
    const a = await makeTenant();
    const b = await makeTenant();
    const transport = new StreamableHTTPClientTransport(new URL(`${ORIGIN}/mcp/${a.id}/main`), {
      fetch: (input, init) => workerFetch(String(input instanceof Request ? input.url : input), init instanceof Object ? init : undefined),
      requestInit: { headers: { authorization: `Bearer ${a.agent.token}` } },
    });
    const client = new Client({ name: "tenancy-test", version: "0" });
    await client.connect(transport);
    expect((await client.listTools()).tools.map((t) => t.name)).toContain("claim");
    await client.close();

    expect((await rawPost(`/mcp/${a.id}/main`, a.agent.token)).status).toBe(200);
    for (const [who, path, token] of [
      ["no credential", `/mcp/${a.id}/main`, undefined],
      ["the other tenant's agent", `/mcp/${a.id}/main`, b.agent.token],
      ["the other tenant's workspace admin", `/mcp/${a.id}/main`, b.admin.token],
      ["the other tenant's administrator", `/mcp/${a.id}/main`, b.cred],
      ["the operator secret", `/mcp/${a.id}/main`, OPERATOR],
      ["A's agent on B's endpoint", `/mcp/${b.id}/main`, a.agent.token],
      ["A's agent, no tenant in the path", `/mcp/main`, a.agent.token],
      ["an unknown tenant", `/mcp/no-such-tenant/main`, a.agent.token],
      ["a workspace that does not exist", `/mcp/${a.id}/ghost`, a.agent.token],
    ] as const) {
      const r = await rawPost(path, token);
      expect(refused({ status: r.status } as Reply), `${who}: ${r.status}`).toBe(true);
    }
  });
});

describe("cross-tenant isolation over the dashboard WebSocket", () => {
  it("opens a tenant's own socket with a workspace token, by ticket as the page does", async () => {
    const t = await makeTenant();
    const res = await openWithTicket(workerFetch, `${ORIGIN}${t.base}`, t.agent.token);
    expect(res.status).toBe(101);
    const snap = await frames(res).next();
    expect(snap.type).toBe("snapshot");
    expect(snap.resources.map((r: any) => r.key)).toEqual(["res:a"]);
    expect(snap.events.some((e: any) => e.actor?.tenantId === t.id)).toBe(true);
  });

  it("refuses another tenant's tokens, the operator and a tenant administrator before the socket opens", async () => {
    const a = await makeTenant();
    const b = await makeTenant();
    const open = (path: string, token: string | undefined, how: "header" | "ticket") =>
      how === "ticket" && token !== undefined
        ? openWithTicket(workerFetch, `${ORIGIN}${path}`, token)
        : workerFetch(`${ORIGIN}${path}/live`, { headers: { upgrade: "websocket", ...(token === undefined ? {} : { authorization: `Bearer ${token}` }) } });
    for (const how of ["header", "ticket"] as const) {
      for (const token of [undefined, "alm_made_up", b.agent.token, b.admin.token, b.cred, OPERATOR, a.cred]) {
        const r = await open(a.base, token, how);
        expect(refused({ status: r.status } as Reply), `${how} ${token?.slice(0, 8)}: ${r.status}`).toBe(true);
        expect(r.webSocket).toBeNull();
      }
    }
    // The other tenant's token on this tenant's page path is no better: the page only builds the same URL.
    expect((await open(`/v1/tenants/${a.id}/workspaces/main`, a.agent.token, "ticket")).status).toBe(101);
  });

  it("serves the dashboard page for a tenant's workspace, as a static shell with no data", async () => {
    const t = await makeTenant();
    const page = await workerFetch(`${ORIGIN}/dashboard/${t.id}/main`);
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain("<script");
    expect(html).not.toContain(t.id);
    expect((await workerFetch(`${ORIGIN}/dashboard/main`)).status).toBe(200);
    expect((await workerFetch(`${ORIGIN}/dashboard/${t.id}/main/extra`)).status).toBe(404);
  });
});

describe("suspension", () => {
  it("refuses every way in at once, closes open sockets, leaves other tenants alone, and resumes with the data intact", async () => {
    const a = await makeTenant();
    const b = await makeTenant();
    const socket = frames(await workerFetch(`${ORIGIN}${a.base}/live`, { headers: { upgrade: "websocket", authorization: `Bearer ${a.agent.token}` } }));
    await socket.next();
    const lease = (await post(`${a.base}/claim`, a.agent.token, { key: "res:a", nonce: "s1" })).body.lease;

    const suspended = await post(`/v1/tenants/${a.id}/suspend`, OPERATOR, { reason: "test" });
    expect(suspended.status).toBe(200);
    expect(suspended.body).toMatchObject({ tenant: { status: "suspended" }, notifyFailed: [] });
    expect(await socket.closed()).toBe(1008);

    for (const token of [a.agent.token, a.admin.token, a.cred]) {
      const r = await get(`${a.base}/state`, token);
      expect(r, token.slice(0, 6)).toMatchObject({ status: 403, body: { error: "tenant_suspended" } });
    }
    const mcp = await workerFetch(`${ORIGIN}/mcp/${a.id}/main`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${a.agent.token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    expect(mcp.status).toBe(403);
    expect((await post(`/v1/tenants/${a.id}/workspaces`, a.cred, { name: "more" })).status).toBe(403);
    // The Coordinator refuses on its own, even if the registry were bypassed.
    const direct = env.COORDINATOR.get(env.COORDINATOR.idFromName(`${a.id}:main`));
    expect((await direct.fetch(new Request("https://coordinator/state", { headers: { "x-alm-tenant": a.id, authorization: `Bearer ${a.agent.token}` } }))).status).toBe(403);

    // Another tenant is untouched.
    expect((await get(`${b.base}/state`, b.agent.token)).status).toBe(200);

    expect((await post(`/v1/tenants/${a.id}/resume`, OPERATOR, { reason: "test" })).body).toMatchObject({ tenant: { status: "active" } });
    const state = (await get(`${a.base}/state`, a.agent.token)).body as any;
    expect(state.leases.map((l: any) => l.id)).toEqual([lease.id]);
    const events = (await get(`/v1/tenants/${a.id}/events`, OPERATOR)).body as any[];
    expect(events.map((e) => e.event).filter((e) => e.startsWith("tenant_s") || e.startsWith("tenant_r"))).toEqual(["tenant_suspended", "tenant_resumed"]);
  });

  it("cleans a label and reasons that were stored before issue 156", async () => {
    const t = await makeTenant();
    await post(`/v1/tenants/${t.id}/suspend`, OPERATOR, { reason: "test" });
    await runInDurableObject(env.TENANTS.get(env.TENANTS.idFromName("registry")), (_, ctx) => {
      ctx.storage.sql.exec("UPDATE tenants SET record = json_set(record, '$.label', ?) WHERE id = ?", "la\u00ADbel", t.id);
      ctx.storage.sql.exec("UPDATE events SET body = json_set(body, '$.reason', ?, '$.detail', ?) WHERE tenant_id = ?", "ok\u{E0061}\u{E0062}", "x\u3164y", t.id);
    });
    expect((await get(`/v1/tenants/${t.id}`, OPERATOR)).body.label).toBe("la bel");
    expect((await get("/v1/tenants", OPERATOR)).body.find((x: any) => x.id === t.id).label).toBe("la bel");
    for (const token of [OPERATOR, t.cred]) {
      const events = (await get(`/v1/tenants/${t.id}/events`, token)).body as any[];
      expect(events.length).toBeGreaterThan(1);
      for (const e of events) expect(e).toMatchObject({ reason: "ok  ", detail: "x<hidden>y" });
    }
    expect((await post(`/v1/tenants/${t.id}/resume`, OPERATOR, { reason: "test" })).body.tenant.label).toBe("la bel");
  });

  it("refuses a tenant that does not exist", async () => {
    expect((await post("/v1/tenants/never-created/suspend", OPERATOR, { reason: "test" })).status).toBe(404);
    expect((await post("/v1/tenants/never-created/rotate", OPERATOR)).status).toBe(403); // the operator may never rotate
    expect((await post("/v1/tenants/never-created/enrollment", OPERATOR, { reason: "test" })).status).toBe(404);
  });
});

describe("the Coordinator refuses on its own, whatever the Worker sent", () => {
  it("checks the tenant stamp, the operator secret and the administrator's tenant itself", async () => {
    const a = await makeTenant();
    const b = await makeTenant();
    const stubA = env.COORDINATOR.get(env.COORDINATOR.idFromName(`${a.id}:main`));
    const send = (headers: Record<string, string>) => stubA.fetch(new Request("https://coordinator/state", { headers }));

    // Right stamp: served.
    expect((await send({ "x-alm-tenant": a.id, authorization: `Bearer ${a.agent.token}` })).status).toBe(200);
    // Another tenant's stamp, the default tenant's (no stamp), or a stamp of a tenant that does not exist: not found.
    expect((await send({ "x-alm-tenant": b.id, authorization: `Bearer ${a.agent.token}` })).status).toBe(404);
    expect((await send({ authorization: `Bearer ${a.agent.token}` })).status).toBe(404);
    expect((await send({ "x-alm-tenant": "default", authorization: `Bearer ${a.agent.token}` })).status).toBe(404);
    expect((await send({ "x-alm-tenant": "no-such", authorization: `Bearer ${a.agent.token}` })).status).toBe(404);
    // The operator secret never opens a tenant's workspace, even with the right stamp.
    expect((await send({ "x-alm-tenant": a.id, authorization: `Bearer ${OPERATOR}` })).status).toBe(403);
    // An administrator header for a different tenant than the workspace's is not an administrator here, whatever the stamp.
    expect((await send({ "x-alm-tenant": a.id, "x-alm-tenant-admin": b.id })).status).toBe(401);
    expect((await send({ "x-alm-tenant": b.id, "x-alm-tenant-admin": b.id })).status).toBe(404);
    expect((await send({ "x-alm-tenant": a.id, "x-alm-tenant-admin": a.id })).status).toBe(200);
    // Another tenant's token is not in this workspace's token table.
    expect((await send({ "x-alm-tenant": a.id, authorization: `Bearer ${b.agent.token}` })).status).toBe(401);
  });

  it("will not serve a tenant-named workspace the registry never created", async () => {
    const a = await makeTenant();
    const ghost = env.COORDINATOR.get(env.COORDINATOR.idFromName(`${a.id}:never-created`));
    // Not stamped for the tenant, or stamped for it but never bound by the registry: refused either way, and it stays unbound.
    for (const headers of [{ "x-alm-tenant": a.id }, { "x-alm-tenant": a.id, "x-alm-tenant-admin": a.id }, {}] as Record<string, string>[]) {
      expect((await ghost.fetch(new Request("https://coordinator/state", { headers }))).status).toBe(404);
    }
  });

  it("refuses RPC calls and rebinding for another tenant", async () => {
    const a = await makeTenant();
    const stubA = env.COORDINATOR.get(env.COORDINATOR.idFromName(`${a.id}:main`));
    expect(await stubA.bindTenant("someone-else")).toBe(false);
    expect(await stubA.bindTenant("default")).toBe(false);
    expect(await stubA.githubForget(1, 1, "someone-else")).toBe(false);
    expect(await stubA.githubForget(1, 1)).toBe(false); // no tenant given means the default tenant, which this is not
    expect(await stubA.bindTenant(a.id)).toBe(true); // the same tenant again is fine
    expect(await stubA.githubForget(1, 1, a.id)).toBe(true);
  });
});

describe("upgrading a deployment that has no tenants", () => {
  it("keeps a pre-tenant workspace working: same name, same data, the operator still its administrator", async () => {
    const ws = `pre-tenant-${++counter}`;
    const admin = (await post(`/v1/workspaces/${ws}/tokens`, OPERATOR, { role: "admin" })).body;
    await post(`/v1/workspaces/${ws}/resources`, admin.token, { key: "res:old", rank: 5 });
    const agent = (await post(`/v1/workspaces/${ws}/agents`, admin.token, { name: "veteran" })).body;
    await post(`/v1/workspaces/${ws}/claim`, agent.token, { key: "res:old", nonce: "u1" });

    // A pre-tenant Coordinator has data but no tenant binding. Take its binding away to look exactly like one.
    const stub = env.COORDINATOR.get(env.COORDINATOR.idFromName(ws));
    await runInDurableObject(stub, (instance, state) => {
      state.storage.kv.delete("alm:tenant");
      (instance as unknown as { tenant?: unknown }).tenant = undefined;
    });

    // Rows written before tenants have no tenantId in their actor. Rewrite the stored rows to look like that.
    await runInDurableObject(stub, (_i, state) => {
      state.storage.sql.exec("UPDATE ledger SET body = json_remove(body, '$.actor.tenantId')");
    });
    const old = (await get(`/v1/workspaces/${ws}/ledger?since=0`, OPERATOR)).body as any[];
    expect(old.filter((r) => r.actor).every((r) => !("tenantId" in r.actor))).toBe(true);

    // Its first request after the upgrade binds it to the default tenant. Nothing else changes.
    expect((await get(`/v1/workspaces/${ws}/state`, agent.token)).body.leases).toHaveLength(1);
    expect(await runInDurableObject(stub, (_i, state) => state.storage.kv.get("alm:tenant"))).toEqual({ tenantId: "default", suspended: false });
    expect((await post(`/v1/workspaces/${ws}/resources`, OPERATOR, { key: "res:new", rank: 6 })).status).toBe(200);
    const rows = (await get(`/v1/workspaces/${ws}/ledger?since=0`, OPERATOR)).body as any[];
    expect(rows.at(-1).actor).toEqual({ role: "operator", tenantId: "default" });
    expect(rows.slice(0, old.length)).toEqual(old); // the older rows read back exactly as they were
    // An unbound workspace is never bound to a named tenant by a request.
    const fresh = env.COORDINATOR.get(env.COORDINATOR.idFromName(`pre-tenant-fresh-${counter}`));
    expect((await fresh.fetch(new Request("https://coordinator/state", { headers: { "x-alm-tenant": "acme" } }))).status).toBe(404);
  });

  it("works with the operator secret alone: no tenant is ever needed to create a workspace or mint its admin", async () => {
    expect((await get("/v1/tenants", OPERATOR)).status).toBe(200); // the registry is created on first use
    const ws = `no-tenants-${++counter}`;
    const admin = await post(`/v1/workspaces/${ws}/tokens`, OPERATOR, { role: "admin" });
    expect(admin.status).toBe(200);
    expect((await post(`/v1/workspaces/${ws}/agents`, admin.body.token, { name: "x" })).status).toBe(200);
  });
});

describe("GitHub installations and tenants", () => {
  let fake: FakeGitHub;
  beforeEach(() => {
    fake = new FakeGitHub({ appId: env.GITHUB_APP_ID!, publicKeyPem: env.TEST_GITHUB_APP_PUBLIC_KEY!, apiUrl: env.GITHUB_API_URL });
    vi.stubGlobal("fetch", fake.fetch);
  });
  afterEach(() => vi.unstubAllGlobals());

  async function deliver(payload: unknown, withEnv: typeof env = env): Promise<Reply> {
    const body = JSON.stringify(payload);
    const res = await workerFetch(
      `${ORIGIN}/github/webhook`,
      {
        method: "POST",
        headers: { "content-type": "application/json", "x-github-event": "pull_request", "x-github-delivery": crypto.randomUUID(), "x-hub-signature-256": await signWebhookBody(env.GITHUB_WEBHOOK_SECRET!, body) },
        body,
      },
      withEnv,
    );
    return { status: res.status, body: await res.json(), res };
  }
  /** A pull_request.opened delivery for `owner/repo` from `installation`. */
  function opened(installation: number, repo = "example-org/example-repo") {
    const payload = fixture("pull_request.opened");
    payload.installation.id = installation;
    payload.repository.full_name = repo;
    return payload;
  }
  const pulls = (name: string) =>
    runInDurableObject(env.COORDINATOR.get(env.COORDINATOR.idFromName(name)), (_i, state) => Number(state.storage.sql.exec("SELECT COUNT(*) AS n FROM github_pulls").one().n));

  it("lets the operator, and only the operator, bind an installation, to one tenant", async () => {
    const a = await makeTenant();
    const b = await makeTenant();
    const installation = 800000 + counter;
    expect(refused(await post(`/v1/tenants/${a.id}/installations`, a.cred, { installationId: installation }))).toBe(true);
    expect(refused(await post(`/v1/tenants/${a.id}/installations`, a.admin.token, { installationId: installation }))).toBe(true);
    expect((await post(`/v1/tenants/${a.id}/installations`, OPERATOR, { installationId: installation, reason: "test" })).body.installations).toContain(installation);
    // Another tenant cannot take it, whoever asks.
    expect((await post(`/v1/tenants/${b.id}/installations`, OPERATOR, { installationId: installation, reason: "test" })).status).toBe(409);
    expect(refused(await post(`/v1/tenants/${b.id}/installations`, b.cred, { installationId: installation }))).toBe(true);
    expect((await post(`/v1/tenants/${a.id}/installations`, OPERATOR, { installationId: "not-a-number", reason: "test" })).status).toBe(400);
  });

  it("tracks a tenant installation's pull request in that tenant's workspace of the derived name, and in no other", async () => {
    const a = await makeTenant();
    const b = await makeTenant();
    const installation = 810000 + counter;
    // Both tenants and the default tenant own a workspace called "example-org.example-repo".
    for (const t of [a, b]) await post(`/v1/tenants/${t.id}/workspaces`, t.cred, { name: "example-org.example-repo" });
    await post("/v1/workspaces/example-org.example-repo/tokens", OPERATOR, { role: "admin" });
    await post(`/v1/tenants/${a.id}/installations`, OPERATOR, { installationId: installation, reason: "test" });

    const res = await deliver(opened(installation));
    expect(res).toMatchObject({ status: 202, body: { tasks: 1 } });
    expect(await pulls(`${a.id}:example-org.example-repo`)).toBe(1);
    expect(await pulls(`${b.id}:example-org.example-repo`)).toBe(0);
    expect(await pulls("example-org.example-repo")).toBe(0);
  });

  it("does not follow a repository into a workspace the installation's tenant does not own", async () => {
    const a = await makeTenant();
    const b = await makeTenant();
    const installation = 820000 + counter;
    await post(`/v1/tenants/${b.id}/workspaces`, b.cred, { name: "example-org.repo-b" }); // only B has it
    await post("/v1/workspaces/example-org.repo-b/tokens", OPERATOR, { role: "admin" }); // and so does the default tenant
    await post(`/v1/tenants/${a.id}/installations`, OPERATOR, { installationId: installation, reason: "test" });
    expect(await deliver(opened(installation, "example-org/repo-b"))).toMatchObject({ status: 202, body: { tasks: 0, note: "repository not mapped to a workspace of the tenant" } });
    expect(await pulls(`${b.id}:example-org.repo-b`)).toBe(0);
    expect(await pulls("example-org.repo-b")).toBe(0);
    expect(await pulls(`${a.id}:example-org.repo-b`)).toBe(0); // and it was not created for A either
  });

  it("is not redirected into a tenant's or the default tenant's workspace by GITHUB_WORKSPACES", async () => {
    const a = await makeTenant();
    const b = await makeTenant();
    const installation = 830000 + counter;
    await post(`/v1/tenants/${a.id}/workspaces`, a.cred, { name: "example-org.example-repo" });
    await post(`/v1/tenants/${a.id}/installations`, OPERATOR, { installationId: installation, reason: "test" });
    // The operator's mapping names a workspace; a tenant's installation does not use it, and the mapping cannot name a tenant's workspace anyway.
    const mapped = { ...env, GITHUB_WORKSPACES: JSON.stringify({ "example-org/example-repo": `${b.id}:main` }) } as typeof env;
    expect(await deliver(opened(installation), mapped)).toMatchObject({ status: 202, body: { tasks: 1 } });
    expect(await pulls(`${a.id}:example-org.example-repo`)).toBe(1);
    expect(await pulls(`${b.id}:main`)).toBe(0);
    // For an installation nobody owns, a mapping to a name that is not a valid workspace name is an error, not a route into a tenant.
    expect((await deliver(opened(1), mapped)).status).toBe(500);
  });

  it("rejects an installation nobody owns when the deployment requires an owner, and does nothing for a suspended tenant", async () => {
    const a = await makeTenant();
    const installation = 840000 + counter;
    await post(`/v1/tenants/${a.id}/workspaces`, a.cred, { name: "example-org.suspended-repo" });
    await post(`/v1/tenants/${a.id}/installations`, OPERATOR, { installationId: installation, reason: "test" });
    const strict = { ...env, GITHUB_REQUIRE_TENANT: "true" } as typeof env;
    expect(await deliver(opened(1), strict)).toMatchObject({ status: 403, body: { error: "unknown_installation" } });
    expect((await deliver(opened(installation, "example-org/suspended-repo"), strict)).status).toBe(202);
    expect(await pulls(`${a.id}:example-org.suspended-repo`)).toBe(1);

    await post(`/v1/tenants/${a.id}/suspend`, OPERATOR, { reason: "test" });
    const pr = opened(installation, "example-org/suspended-repo");
    pr.pull_request.number = 99;
    expect(await deliver(pr, strict)).toMatchObject({ status: 202, body: { tasks: 0, note: "tenant suspended" } });
    expect(await pulls(`${a.id}:example-org.suspended-repo`)).toBe(1);
  });
});
