import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import worker from "../../src/index";

let counter = 0;
const BASE = "https://example.test/v1/workspaces";

/**
 * Each test gets its own workspace, so its own Durable Object. This project runs in open
 * mode (no API_TOKEN binding). Operator-mode routes are in tests/runtime-operator.
 */
function workspace() {
  const ws = `ws-${++counter}`;
  const testEnv = env;
  async function call(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
    const res = await worker.fetch(
      new Request(`${BASE}/${ws}/${path}`, {
        method,
        headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...headers },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
      testEnv,
    );
    return { status: res.status, body: (await res.json()) as any };
  }
  return { call, get: (p: string, h?: Record<string, string>) => call("GET", p, undefined, h), post: (p: string, b: unknown, h?: Record<string, string>) => call("POST", p, b, h) };
}

async function setup(w = workspace()) {
  await w.post("resources", { key: "migrations", rank: 10 });
  await w.post("resources", { key: "db:schema", rank: 20 });
  const a = (await w.post("agents", { name: "a" })).body;
  const b = (await w.post("agents", { name: "b" })).body;
  return { w, a: a.id as string, b: b.id as string };
}

describe("health and routing", () => {
  it("serves health at / and /health", async () => {
    for (const path of ["/", "/health"]) {
      const res = await worker.fetch(new Request(`https://example.test${path}`), env);
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ service: "agent-lock-manager" });
    }
  });

  it("returns 404 for paths outside /v1/workspaces", async () => {
    const res = await worker.fetch(new Request("https://example.test/nope"), env);
    expect(res.status).toBe(404);
  });

  it("returns 404 for unknown operations and non-POST writes", async () => {
    const w = workspace();
    expect((await w.post("bogus", {})).status).toBe(404);
    expect((await w.call("DELETE", "claim")).status).toBe(404);
    expect((await w.get("claim")).status).toBe(404);
  });
});

describe("endpoints", () => {
  it("defines resources and registers agents", async () => {
    const w = workspace();
    const r = await w.post("resources", { key: "migrations", rank: 10 });
    expect(r.status).toBe(200);
    const a = await w.post("agents", { name: "a", meta: { host: "m1" } });
    expect(a.status).toBe(200);
    expect(a.body.id).toBeTruthy();
    const state = (await w.get("state")).body;
    expect(state.resources.map((x: any) => x.key)).toEqual(["migrations"]);
  });

  it("claims, heartbeats and releases", async () => {
    const { w, a } = await setup();
    const claim = await w.post("claim", { agentId: a, key: "migrations", nonce: "n1" });
    expect(claim.status).toBe(200);
    expect(claim.body.status).toBe("granted");
    const leaseId = claim.body.lease.id;

    const hb = await w.post("heartbeat", { agentId: a });
    expect(hb.status).toBe(200);

    const rel = await w.post("release", { agentId: a, leaseId });
    expect(rel.body).toEqual({ released: true });
    expect((await w.get("state")).body.leases).toHaveLength(0);
  });

  it("reports a conflict to a second claimant", async () => {
    const { w, a, b } = await setup();
    await w.post("claim", { agentId: a, key: "migrations", nonce: "n1" });
    const second = await w.post("claim", { agentId: b, key: "migrations", nonce: "n2" });
    expect(second.status).toBe(200);
    expect(second.body.status).toBe("conflict");
  });

  it("is idempotent by nonce", async () => {
    const { w, a } = await setup();
    const one = await w.post("claim", { agentId: a, key: "migrations", nonce: "same" });
    const two = await w.post("claim", { agentId: a, key: "migrations", nonce: "same" });
    expect(two.body.lease.id).toBe(one.body.lease.id);
    expect((await w.get("state")).body.leases).toHaveLength(1);
  });

  it("refuses takeover of a fresh lease", async () => {
    const { w, a, b } = await setup();
    const claim = await w.post("claim", { agentId: a, key: "migrations", nonce: "n1" });
    const res = await w.post("takeover", {
      agentId: b, leaseId: claim.body.lease.id, nonce: "t1", probeConfirmedFree: true,
    });
    expect(res.status).toBe(200);
    expect(res.body.status).not.toBe("granted");
  });

  it("claims path resources without defining them, with prefix overlap", async () => {
    const { w, a, b } = await setup();
    const dir = await w.post("claim", { agentId: a, key: "path:src/api/", nonce: "p1" });
    expect(dir.body.status).toBe("granted");
    const inside = await w.post("claim", { agentId: b, key: "path:src/api/user.ts", nonce: "p2" });
    expect(inside.status).toBe(200);
    expect(inside.body).toMatchObject({ status: "conflict", holders: [{ agentId: a, key: "path:src/api/" }] });
    expect((await w.post("claim", { agentId: b, key: "path:src/**/*.md", nonce: "p3" })).body.status).toBe("conflict");
    expect((await w.post("claim", { agentId: b, key: "path:lib/x.ts", nonce: "p4" })).body.status).toBe("granted");
  });

  it("refuses malformed path keys", async () => {
    const { w, a } = await setup();
    const res = await w.post("claim", { agentId: a, key: "path:../etc", nonce: "p1" });
    expect(res.status).toBe(200);
    expect(res.body.status).toBe("invalid_key");
    const def = await w.post("resources", { key: "path:infra/", rank: 99 });
    expect(def.status).toBe(400);
    expect(def.body.message).toContain("rank");
  });

  it("reads the ledger, honouring since", async () => {
    const { w, a } = await setup();
    await w.post("claim", { agentId: a, key: "migrations", nonce: "n1" });
    const all = (await w.get("ledger")).body as any[];
    expect(all.length).toBeGreaterThan(0);
    const last = all[all.length - 1].seq;
    expect((await w.get(`ledger?since=${last}`)).body).toEqual([]);
    expect((await w.get(`ledger?since=${all[0].seq}`)).body).toHaveLength(all.length - 1);
  });
});

describe("validation", () => {
  it.each([
    ["claim", { key: "migrations", nonce: "n" }, "agentId"],
    ["claim", { agentId: "x", nonce: "n" }, "key"],
    ["claim", { agentId: "x", key: "k" }, "nonce"],
    ["heartbeat", {}, "agentId"],
    ["release", { agentId: "x" }, "leaseId"],
    ["takeover", { agentId: "x", leaseId: "l" }, "nonce"],
  ])("%s with missing fields returns 400 naming %s", async (route, body, field) => {
    const w = workspace();
    const res = await w.post(route, body);
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("bad_request");
    expect(res.body.message).toContain(field);
  });

  it("returns 400 for malformed JSON", async () => {
    const w = workspace();
    const res = await worker.fetch(
      new Request(`${BASE}/ws-bad/claim`, { method: "POST", body: "{not json" }),
      env,
    );
    expect(res.status).toBe(400);
    void w;
  });
});

describe("auth in open mode", () => {
  it("needs no token when API_TOKEN is unset", async () => {
    expect(env.API_TOKEN).toBeUndefined();
    expect((await workspace().get("state")).status).toBe(200);
  });

  it("returns an agent token on registration and lists tokens without hashes", async () => {
    const w = workspace();
    const a = await w.post("agents", { name: "a" });
    expect(a.body.token).toMatch(/^alm_/);
    expect(a.body.tokenId).toBeTruthy();
    const tokens = (await w.get("tokens")).body as any[];
    expect(tokens).toEqual([expect.objectContaining({ id: a.body.tokenId, role: "agent", agentId: a.body.id })]);
    expect(tokens[0]).not.toHaveProperty("hash");
    expect(JSON.stringify((await w.get("ledger")).body)).not.toContain(a.body.token);
  });

  it("still checks a bearer token when one is sent", async () => {
    const { w, b } = await setup();
    expect((await w.get("state", { authorization: "Bearer alm_not-a-real-token" })).status).toBe(401);

    const fresh = (await w.post("agents", { name: "c" })).body;
    const auth = { authorization: `Bearer ${fresh.token}` };
    const claim = await w.post("claim", { key: "migrations", nonce: "n1" }, auth);
    expect(claim.body.status).toBe("granted");
    expect(claim.body.lease.agentId).toBe(fresh.id);
    const mismatch = await w.post("claim", { agentId: b, key: "db:schema", nonce: "n2" }, auth);
    expect(mismatch.status).toBe(403);
    expect(mismatch.body.error).toBe("agent_mismatch");
  });

  it("revoking an agent releases its leases and stops it claiming", async () => {
    const { w, a, b } = await setup();
    await w.post("claim", { agentId: a, key: "migrations", nonce: "n1" });
    const out = await w.post("revoke", { agentId: a });
    expect(out.status).toBe(200);
    expect(out.body.released).toHaveLength(1);
    expect((await w.get("state")).body.leases).toHaveLength(0);
    expect((await w.post("claim", { agentId: a, key: "migrations", nonce: "n2" })).body.status).toBe("unknown_agent");
    expect((await w.post("claim", { agentId: b, key: "migrations", nonce: "n3" })).body.status).toBe("granted");
  });
});
