import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { DEFAULT_REACHABILITY } from "../../src/core/reachability";
import { DEFAULT_RETENTION } from "../../src/core/retention";
import { DEFAULT_WAIT_QUEUE, DEFAULT_WAITING } from "../../src/core/waiting";
import worker from "../../src/index";

// Runs in the "runtime-operator" Vitest project: API_TOKEN is bound for both the Worker and
// the Durable Object, as in a deployment. These tests drive every auth path over HTTP.

const OPERATOR = env.API_TOKEN as string;
const BASE = "https://example.test/v1/workspaces";
let counter = 0;

type Res = { status: number; body: any };

function workspace() {
  const ws = `op-ws-${++counter}`;
  async function call(method: string, path: string, token?: string, body?: unknown, ws_ = ws): Promise<Res> {
    const headers: Record<string, string> = {};
    if (token !== undefined) headers.authorization = `Bearer ${token}`;
    if (body !== undefined) headers["content-type"] = "application/json";
    const res = await worker.fetch(
      new Request(`${BASE}/${ws_}/${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }),
      env,
    );
    return { status: res.status, body: await res.json() };
  }
  return {
    name: ws,
    get: (path: string, token?: string) => call("GET", path, token),
    post: (path: string, token: string | undefined, body: unknown = {}) => call("POST", path, token, body),
    getIn: (other: string, path: string, token?: string) => call("GET", path, token, undefined, other),
  };
}

/** A workspace with an admin token, two resources and two enrolled agents. */
async function setup() {
  const w = workspace();
  const admin = await w.post("tokens", OPERATOR, { role: "admin", label: "ci" });
  expect(admin.status).toBe(200);
  const adminToken = admin.body.token as string;
  await w.post("resources", adminToken, { key: "migrations", rank: 10 });
  await w.post("resources", adminToken, { key: "db:schema", rank: 20 });
  const a = (await w.post("agents", adminToken, { name: "a" })).body;
  const b = (await w.post("agents", adminToken, { name: "b" })).body;
  return { w, adminToken, adminTokenId: admin.body.id as string, a, b };
}

describe("operator mode", () => {
  beforeAll(() => {
    expect(OPERATOR).toBeTruthy();
  });

  it("keeps health open", async () => {
    for (const path of ["/", "/health"]) {
      const res = await worker.fetch(new Request(`https://example.test${path}`), env);
      expect(res.status).toBe(200);
    }
  });

  it("rejects missing, malformed and unknown tokens with 401", async () => {
    const w = workspace();
    for (const [path, method] of [["state", "GET"], ["agents", "POST"], ["claim", "POST"]] as const) {
      const none = method === "GET" ? await w.get(path) : await w.post(path, undefined, { name: "x" });
      expect(none.status).toBe(401);
      expect(none.body.error).toBe("unauthorized");
    }
    expect((await w.get("state", "wrong")).status).toBe(401);
    const malformed = await worker.fetch(
      new Request(`${BASE}/${w.name}/state`, { headers: { authorization: `Basic ${OPERATOR}` } }),
      env,
    );
    expect(malformed.status).toBe(401);
  });

  it("lets the operator read and administer any workspace", async () => {
    const w = workspace();
    expect((await w.get("state", OPERATOR)).status).toBe(200);
    expect((await w.post("resources", OPERATOR, { key: "r", rank: 1 })).status).toBe(200);
    expect((await w.get("tokens", OPERATOR)).status).toBe(200);
  });

  it("never lets the operator act as an agent", async () => {
    const { w, a } = await setup();
    const res = await w.post("claim", OPERATOR, { agentId: a.id, key: "migrations", nonce: "n1" });
    expect(res.status).toBe(403);
    expect(res.body.error).toBe("forbidden");
  });
});

describe("admin tokens", () => {
  it("are minted by the operator, shown once and stored only as a hash", async () => {
    const { w, adminToken, adminTokenId } = await setup();
    expect(adminToken).toMatch(/^alm_/);
    const tokens = (await w.get("tokens", adminToken)).body as any[];
    expect(tokens.find((t) => t.id === adminTokenId)).toMatchObject({ role: "admin", label: "ci" });
    const listing = JSON.stringify(tokens) + JSON.stringify((await w.get("ledger", adminToken)).body);
    expect(listing).not.toContain(adminToken);
    expect(listing).not.toContain('"hash"');
  });

  it("administer the workspace but cannot act as an agent", async () => {
    const { w, adminToken, a } = await setup();
    expect((await w.get("state", adminToken)).status).toBe(200);
    expect((await w.post("tokens", adminToken, { role: "admin" })).status).toBe(200);
    for (const route of ["claim", "heartbeat", "release", "takeover", "escalate"]) {
      const res = await w.post(route, adminToken, { agentId: a.id, key: "migrations", leaseId: "l", nonce: "n", reason: "r" });
      expect(res.status).toBe(403);
    }
  });

  it("are scoped to their own workspace", async () => {
    const { w, adminToken } = await setup();
    const other = workspace();
    await other.post("tokens", OPERATOR, { role: "admin" });
    expect((await w.getIn(other.name, "state", adminToken)).status).toBe(401);
  });

  it("reject bad token requests with 400", async () => {
    const { w, adminToken } = await setup();
    expect((await w.post("tokens", adminToken, { role: "root" })).status).toBe(400);
    expect((await w.post("tokens", adminToken, { role: "agent", agentId: "nobody" })).status).toBe(400);
    expect((await w.post("revoke", adminToken, {})).status).toBe(400);
    expect((await w.post("revoke", adminToken, { tokenId: "nope" })).status).toBe(404);
  });
});

describe("agent tokens", () => {
  it("act as their own agent, taking the agentId from the token", async () => {
    const { w, a } = await setup();
    const claim = await w.post("claim", a.token, { key: "migrations", nonce: "n1" });
    expect(claim.status).toBe(200);
    expect(claim.body.status).toBe("granted");
    expect(claim.body.lease.agentId).toBe(a.id);

    expect((await w.post("claim", a.token, { agentId: a.id, key: "db:schema", nonce: "n2" })).body.status).toBe("granted");
    const hb = await w.post("heartbeat", a.token, {});
    expect(hb.status).toBe(200);
    expect(hb.body).toHaveLength(2);
    const rel = await w.post("release", a.token, { leaseId: claim.body.lease.id });
    expect(rel.body).toEqual({ released: true });
  });

  it("refuse a body agentId naming another agent", async () => {
    const { w, a, b } = await setup();
    for (const route of ["claim", "heartbeat", "release", "takeover", "escalate"]) {
      const res = await w.post(route, a.token, { agentId: b.id, key: "migrations", leaseId: "l", nonce: "n", reason: "r" });
      expect(res.status).toBe(403);
      expect(res.body.error).toBe("agent_mismatch");
    }
  });

  it("claim path resources as their own agent, with overlap across agents", async () => {
    const { w, adminToken, a, b } = await setup();
    const dir = await w.post("claim", a.token, { key: "path:src/", nonce: "p1" });
    expect(dir.body).toMatchObject({ status: "granted", lease: { agentId: a.id, key: "path:src/" } });
    const inside = await w.post("claim", b.token, { key: "path:src/a.ts", nonce: "p2" });
    expect(inside.body).toMatchObject({ status: "conflict", holders: [{ agentId: a.id, key: "path:src/" }] });
    const mismatch = await w.post("claim", b.token, { agentId: a.id, key: "path:lib/x.ts", nonce: "p3" });
    expect(mismatch.status).toBe(403);
    expect(mismatch.body.error).toBe("agent_mismatch");
    expect((await w.post("claim", adminToken, { key: "path:lib/x.ts", nonce: "p4" })).status).toBe(403);
    expect((await w.post("claim", b.token, { key: "path:../x", nonce: "p5" })).body.status).toBe("invalid_key");
  });

  it("cannot release another agent's lease", async () => {
    const { w, a, b } = await setup();
    const claim = await w.post("claim", a.token, { key: "migrations", nonce: "n1" });
    expect((await w.post("release", b.token, { leaseId: claim.body.lease.id })).body).toEqual({ released: false });
  });

  it("can read state and ledger but not administer", async () => {
    const { w, a } = await setup();
    expect((await w.get("state", a.token)).status).toBe(200);
    expect((await w.get("ledger", a.token)).status).toBe(200);
    expect((await w.get("tokens", a.token)).status).toBe(403);
    expect((await w.post("resources", a.token, { key: "x", rank: 1 })).status).toBe(403);
    expect((await w.post("agents", a.token, { name: "sneaky" })).status).toBe(403);
    expect((await w.post("tokens", a.token, { role: "admin" })).status).toBe(403);
    expect((await w.post("revoke", a.token, { agentId: a.id })).status).toBe(403);
  });

});

describe("revocation", () => {
  it("revoking an agent's last token releases its leases and locks the token out", async () => {
    const { w, adminToken, a, b } = await setup();
    await w.post("claim", a.token, { key: "migrations", nonce: "n1" });
    const out = await w.post("revoke", adminToken, { tokenId: a.tokenId });
    expect(out.status).toBe(200);
    expect(out.body.released.map((l: any) => l.key)).toEqual(["migrations"]);

    expect((await w.post("heartbeat", a.token, {})).status).toBe(401);
    expect((await w.get("state", adminToken)).body.leases).toHaveLength(0);
    expect((await w.post("claim", b.token, { key: "migrations", nonce: "n2" })).body.status).toBe("granted");

    const events = ((await w.get("ledger", adminToken)).body as any[]).map((e) => e.event);
    expect(events).toEqual(expect.arrayContaining(["token_issued", "token_revoked", "release"]));
  });

  it("rotating a token keeps the agent's leases", async () => {
    const { w, adminToken, a } = await setup();
    await w.post("claim", a.token, { key: "migrations", nonce: "n1" });
    const next = await w.post("tokens", adminToken, { role: "agent", agentId: a.id, label: "rotated" });
    expect(next.status).toBe(200);
    expect((await w.post("revoke", adminToken, { tokenId: a.tokenId })).body.released).toEqual([]);
    const hb = await w.post("heartbeat", next.body.token, {});
    expect(hb.status).toBe(200);
    expect(hb.body).toHaveLength(1);
  });

  it("revoking an agent locks out every token it has", async () => {
    const { w, adminToken, a } = await setup();
    const second = (await w.post("tokens", adminToken, { role: "agent", agentId: a.id })).body.token;
    const out = await w.post("revoke", adminToken, { agentId: a.id });
    expect(out.body.tokens).toHaveLength(2);
    expect((await w.get("state", a.token)).status).toBe(401);
    expect((await w.get("state", second)).status).toBe(401);
    expect((await w.post("tokens", adminToken, { role: "agent", agentId: a.id })).status).toBe(400);
  });

  it("revoking an admin token locks it out", async () => {
    const { w, adminToken, adminTokenId } = await setup();
    expect((await w.post("revoke", OPERATOR, { tokenId: adminTokenId })).status).toBe(200);
    expect((await w.get("state", adminToken)).status).toBe(401);
  });
});

describe("workspace settings (docs/issues/037)", () => {
  it("any credential may read them; only an admin or the operator may change them", async () => {
    const { w, adminToken, a } = await setup();
    expect((await w.get("settings", a.token)).body).toEqual({ pathCase: "sensitive", mergeGate: "off", retention: DEFAULT_RETENTION, reachability: DEFAULT_REACHABILITY, requireGithubBinding: false, waiting: DEFAULT_WAITING, waitQueue: DEFAULT_WAIT_QUEUE });
    const denied = await w.post("settings", a.token, { pathCase: "insensitive" });
    expect(denied.status).toBe(403);
    expect(denied.body.error).toBe("forbidden");
    expect((await w.post("settings", undefined, { pathCase: "insensitive" })).status).toBe(401);
    expect((await w.post("settings", adminToken, { pathCase: "insensitive" })).body).toEqual({ status: "updated", pathCase: "insensitive" });
    expect((await w.post("settings", OPERATOR, { pathCase: "sensitive" })).body).toEqual({ status: "updated", pathCase: "sensitive" });
    expect((await w.get("settings", adminToken)).body).toEqual({ pathCase: "sensitive", mergeGate: "off", retention: DEFAULT_RETENTION, reachability: DEFAULT_REACHABILITY, requireGithubBinding: false, waiting: DEFAULT_WAITING, waitQueue: DEFAULT_WAIT_QUEUE });
  });

  it("keep the retention policy (docs/issues/020) under the same rule", async () => {
    const { w, adminToken, a } = await setup();
    expect((await w.post("settings", a.token, { retention: { ledgerMaxRows: 5000 } })).status).toBe(403);
    expect((await w.post("settings", undefined, { retention: { ledgerMaxRows: 5000 } })).status).toBe(401);
    expect((await w.get("settings", adminToken)).body.retention.ledgerMaxRows).toBe(DEFAULT_RETENTION.ledgerMaxRows); // unchanged
    expect((await w.post("settings", adminToken, { retention: { ledgerMaxRows: 5000 } })).body).toMatchObject({ status: "updated", retention: { ledgerMaxRows: 5000 } });
    expect((await w.post("settings", OPERATOR, { retention: { ledgerMaxRows: 6000 } })).body.retention.ledgerMaxRows).toBe(6000);
    expect((await w.post("settings", adminToken, { retention: { ledgerMaxRows: 10 } })).status).toBe(400);
  });

  it("keep the wait queue (docs/issues/013) under the same rule", async () => {
    const { w, adminToken, a } = await setup();
    expect((await w.post("settings", a.token, { waitQueue: "off" })).status).toBe(403);
    expect((await w.post("settings", undefined, { waitQueue: "off" })).status).toBe(401);
    expect((await w.get("settings", a.token)).body.waitQueue).toBe("on"); // unchanged, and any credential may read it
    expect((await w.post("settings", adminToken, { waitQueue: "off" })).body).toEqual({ status: "updated", waitQueue: "off" });
    expect((await w.post("settings", OPERATOR, { waitQueue: "on" })).body).toEqual({ status: "updated", waitQueue: "on" });
    expect(await w.post("settings", adminToken, { waitQueue: false })).toMatchObject({ status: 400, body: { field: "waitQueue" } });
  });

  it("take every setting in one request, or none (docs/issues/018, 020, 037)", async () => {
    const { w, adminToken } = await setup();
    const all = await w.post("settings", adminToken, { pathCase: "insensitive", mergeGate: "required", retention: { nonceWindowMs: 60_000 } });
    expect(all.body).toEqual({ status: "updated", pathCase: "insensitive", mergeGate: "required", retention: { ...DEFAULT_RETENTION, nonceWindowMs: 60_000 } });
    expect((await w.get("settings", adminToken)).body).toEqual({ pathCase: "insensitive", mergeGate: "required", retention: all.body.retention, reachability: DEFAULT_REACHABILITY, requireGithubBinding: false, waiting: DEFAULT_WAITING, waitQueue: DEFAULT_WAIT_QUEUE });
    const bad = await w.post("settings", adminToken, { pathCase: "sensitive", mergeGate: "off", retention: { nonceWindowMs: 1 } });
    expect(bad.status).toBe(400);
    expect((await w.get("settings", adminToken)).body).toMatchObject({ pathCase: "insensitive", mergeGate: "required" }); // nothing applied
  });
});
