import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Lease } from "../../src/core/types";
import { SqlStore } from "../../src/do/sql-store";
import worker from "../../src/index";
import { FakeProbe } from "../probe-fake";

// Server-side probes with API_TOKEN bound (docs/issues/016): who may configure probes, that the
// secret is shown only to the admin who issued it, and that a revocation landing while a probe is
// being asked still stops the takeover.

const OPERATOR = env.API_TOKEN as string;
const BASE = "https://example.test/v1/workspaces";
const PROBE_URL = "https://probe.example.com/check";
let counter = 0;
let fake: FakeProbe;

beforeEach(() => {
  fake = new FakeProbe("unset");
  vi.stubGlobal("fetch", fake.fetch);
});
afterEach(() => vi.unstubAllGlobals());

async function setup() {
  const ws = `op-probes-${++counter}`;
  async function call(method: string, path: string, token: string | undefined, body?: unknown) {
    const headers: Record<string, string> = {};
    if (token !== undefined) headers.authorization = `Bearer ${token}`;
    if (body !== undefined) headers["content-type"] = "application/json";
    const res = await worker.fetch(new Request(`${BASE}/${ws}/${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }), env);
    return { status: res.status, body: (await res.json()) as any };
  }
  const admin = (await call("POST", "tokens", OPERATOR, { role: "admin" })).body.token as string;
  await call("POST", "resources", admin, { key: "db:schema", rank: 20 });
  const a = (await call("POST", "agents", admin, { name: "a" })).body;
  const b = (await call("POST", "agents", admin, { name: "b" })).body;
  return { ws, call, admin, a, b };
}

describe("probe routes with an operator secret", () => {
  it("are for admins and the operator only", async () => {
    const { call, admin, a } = await setup();
    for (const [method, path, body] of [
      ["GET", "probes", undefined],
      ["POST", "probes", { prefix: "db:", url: PROBE_URL }],
      ["POST", "probes/remove", { prefix: "db:" }],
      ["POST", "probes/secret", {}],
    ] as const) {
      expect((await call(method, path, a.token, body)).status, `${method} ${path} as agent`).toBe(403);
      expect((await call(method, path, undefined, body)).status, `${method} ${path} without a token`).toBe(401);
    }
    const byAdmin = await call("POST", "probes", admin, { prefix: "db:", url: PROBE_URL });
    expect(byAdmin.status).toBe(200);
    expect(byAdmin.body.secret).toMatch(/^almprobe_/);
    const byOperator = await call("POST", "probes", OPERATOR, { prefix: "deploy:", url: PROBE_URL });
    expect(byOperator.status).toBe(200);
    expect(byOperator.body.secret).toBeUndefined(); // one secret per workspace, already issued
    expect((await call("GET", "probes", OPERATOR)).body.map((p: any) => p.prefix)).toEqual(["db:", "deploy:"]);
    // Agents see probe outcomes in takeover results and the ledger, never the secret.
    const ledger = await call("GET", "ledger?since=0", a.token);
    expect(JSON.stringify(ledger.body)).not.toContain(byAdmin.body.secret);
  });

  it("stops a takeover whose token is revoked while the probe is being asked", async () => {
    const { ws, call, admin, a, b } = await setup();
    const lease = (await call("POST", "claim", a.token, { key: "db:schema", nonce: "c1" })).body.lease as Lease;
    fake.secret = (await call("POST", "probes", admin, { prefix: "db:", url: PROBE_URL })).body.secret;
    await runInDurableObject(env.COORDINATOR.get(env.COORDINATOR.idFromName(ws)), (_i, state) => {
      new SqlStore(state.storage).putLease({ ...lease, heartbeatAt: Date.now() - 4 * 60_000 });
    });
    // The probe answers free, but only after b's token has been revoked.
    fake.beforeAnswer = async () => {
      fake.beforeAnswer = undefined;
      expect((await call("POST", "revoke", admin, { tokenId: b.tokenId })).status).toBe(200);
    };
    const r = await call("POST", "takeover", b.token, { leaseId: lease.id, nonce: "t1" });
    expect(fake.seen).toHaveLength(1);
    expect(r.status).toBe(401);
    const state = await call("GET", "state", admin);
    expect(state.body.leases.map((l: Lease) => [l.key, l.agentId, l.fencingToken])).toEqual([["db:schema", a.id, lease.fencingToken]]);
    expect((await call("GET", "ledger?since=0", admin)).body.some((e: any) => e.event === "takeover")).toBe(false);
  });
});
