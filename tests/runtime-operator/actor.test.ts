import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import worker from "../../src/index";
import { frames } from "../runtime/live-frames";

// Ledger actor (docs/issues/056) through the Worker, in the "runtime-operator" project: the
// credential decides who is named on an administrative row. The request body never does.

const OPERATOR = env.API_TOKEN as string;
const ORIGIN = "https://example.test";
const SHA = "d".repeat(40);
let counter = 0;

function workspace() {
  const name = `op-actor-${++counter}`;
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
  return {
    name,
    get: (path: string, token?: string) => call("GET", path, token),
    post: (path: string, token: string | undefined, body: unknown = {}) => call("POST", path, token, body),
    ledger: async (token: string, since = 0) => (await call("GET", `ledger?since=${since}`, token)).body as any[],
    open: (token: string) =>
      worker.fetch(new Request(`${ORIGIN}/v1/workspaces/${name}/live`, { headers: { upgrade: "websocket", authorization: `Bearer ${token}` } }), env),
  };
}

/** Every administrative route once, as `token`. Returns the agent it enrolled and the token ids it issued. */
async function everyAdminRoute(w: ReturnType<typeof workspace>, token: string, tag: string) {
  const ok = (r: { status: number; body: any }) => { expect(r.status, JSON.stringify(r.body)).toBe(200); return r.body; };
  ok(await w.post("resources", token, { key: `res:${tag}`, rank: 50 }));
  const agent = ok(await w.post("agents", token, { name: `agent-${tag}`, label: `label-${tag}` }));
  const second = ok(await w.post("tokens", token, { role: "agent", agentId: agent.id }));
  ok(await w.post("revoke", token, { tokenId: second.id }));
  ok(await w.post("settings", token, { mergeGate: "required" }));
  ok(await w.post("settings", token, { retention: { ledgerMaxRows: 5000 } }));
  ok(await w.post("probes", token, { prefix: `res:${tag}`, url: "https://probe.example.com/free" }));
  ok(await w.post("probes/secret", token, {}));
  ok(await w.post("probes/remove", token, { prefix: `res:${tag}` }));
  ok(await w.post("notice-address", token, { kind: "slack", url: `https://hooks.slack.com/services/T0/B0/${tag}` }));
  ok(await w.post("notice-address/remove", token));
  ok(await w.post("grant-targets", token, { resource: `db-${tag}`, keys: [`res:${tag}`] }));
  const { kid } = ok(await w.post("grant-targets/key", token, { resource: `db-${tag}` }));
  ok(await w.post("grant-targets/key/activate", token, { resource: `db-${tag}`, kid }));
  ok(await w.post("grant-targets/remove", token, { resource: `db-${tag}` }));
  ok(await w.post("revoke", token, { agentId: agent.id }));
  return { agent, second };
}

const ADMIN_EVENTS = [
  "resource_defined", "agent_registered", "token_issued", "token_revoked", "settings_changed",
  "probe_defined", "probe_secret_issued", "probe_removed", "agent_revoked",
  "grant_target_defined", "grant_key_issued", "grant_key_activated", "grant_target_removed",
  "notice_address_set", "notice_address_removed",
];

describe("ledger actor through the Worker", () => {
  it("names the operator on every administrative route", async () => {
    const w = workspace();
    await everyAdminRoute(w, OPERATOR, "op");
    const rows = await w.ledger(OPERATOR);
    for (const name of ADMIN_EVENTS) {
      const named = rows.filter((r) => r.event === name);
      expect(named.length, name).toBeGreaterThan(0);
      for (const r of named) expect(r.actor, `${name} #${r.seq}`).toEqual({ role: "operator", tenantId: "default" });
    }
    // Only the service's own rows (none here) and agents' own actions go without an actor.
    expect(rows.filter((r) => !r.actor)).toEqual([]);
  });

  it("names the admin token, by id and label, on every administrative route", async () => {
    const w = workspace();
    const admin = (await w.post("tokens", OPERATOR, { role: "admin", label: "release-bot" })).body;
    await everyAdminRoute(w, admin.token, "adm");
    const rows = await w.ledger(admin.token);
    const issued = rows.find((r) => r.event === "token_issued" && r.detail.includes(admin.id))!;
    expect(issued.actor).toEqual({ role: "operator", tenantId: "default" }); // the operator minted the admin token
    const after = rows.filter((r) => r.seq > issued.seq);
    for (const name of ADMIN_EVENTS) {
      const named = after.filter((r) => r.event === name);
      expect(named.length, name).toBeGreaterThan(0);
      for (const r of named) expect(r.actor, `${name} #${r.seq}`).toEqual({ role: "admin", tenantId: "default", tokenId: admin.id, label: "release-bot" });
    }
    expect(after.filter((r) => !r.actor)).toEqual([]);
  });

  it("names the agent token on a gate result, and the admin that issued that token on token_issued", async () => {
    const w = workspace();
    const admin = (await w.post("tokens", OPERATOR, { role: "admin" })).body;
    const agent = (await w.post("agents", admin.token, { name: "runner" })).body;
    expect((await w.post("gates", agent.token, { sha: SHA, status: "passed" })).status).toBe(200);
    // An admin or the operator cannot record one, so no admin row for it can exist.
    expect((await w.post("gates", admin.token, { sha: SHA, status: "passed" })).status).toBe(403);
    expect((await w.post("gates", OPERATOR, { sha: SHA, status: "passed" })).status).toBe(403);
    const rows = await w.ledger(admin.token);
    expect(rows.filter((r) => r.event === "gate_result")).toEqual([
      expect.objectContaining({ agentId: agent.id, actor: { role: "agent", tenantId: "default", tokenId: agent.tokenId, agentId: agent.id } }),
    ]);
    expect(rows.find((r) => r.event === "token_issued" && r.agentId === agent.id)!.actor).toEqual({ role: "admin", tenantId: "default", tokenId: admin.id });
  });

  it("never takes the actor from the request body", async () => {
    const w = workspace();
    const admin = (await w.post("tokens", OPERATOR, { role: "admin", label: "real" })).body;
    const forged = { role: "operator" };
    await w.post("resources", admin.token, { key: "res:x", rank: 5, actor: forged, description: "actor: operator" });
    await w.post("settings", admin.token, { mergeGate: "required", actor: forged });
    await w.post("agents", admin.token, { name: "n", actor: forged, meta: { actor: "operator" } });
    await w.post("probes", admin.token, { prefix: "res:", url: "https://probe.example.com/free", actor: forged });
    await w.post("tokens", admin.token, { role: "admin", actor: forged, label: "x" });
    // Row 1 is the operator minting the admin token. Every row after it is the admin's own request.
    const rows = (await w.ledger(admin.token)).filter((r) => r.seq > 1);
    expect(rows.length).toBeGreaterThanOrEqual(5);
    for (const r of rows) expect(r.actor, `${r.event} #${r.seq}`).toEqual({ role: "admin", tenantId: "default", tokenId: admin.id, label: "real" });
  });

  it("keeps naming an admin token after it is revoked, and refuses what it tries next", async () => {
    const w = workspace();
    const admin = (await w.post("tokens", OPERATOR, { role: "admin", label: "short-lived" })).body;
    await w.post("resources", admin.token, { key: "res:before", rank: 5 });
    expect((await w.post("revoke", OPERATOR, { tokenId: admin.id })).status).toBe(200);
    expect((await w.post("resources", admin.token, { key: "res:after", rank: 6 })).status).toBe(401);
    const rows = await w.ledger(OPERATOR);
    expect(rows.find((r) => r.event === "resource_defined")!.actor).toEqual({ role: "admin", tenantId: "default", tokenId: admin.id, label: "short-lived" });
    expect(rows.find((r) => r.event === "token_revoked")).toMatchObject({ actor: { role: "operator", tenantId: "default" }, detail: `${admin.id} role=admin` });
    expect(rows.some((r) => r.key === "res:after")).toBe(false);
  });

  it("never records a secret, a hash or a probe URL", async () => {
    const w = workspace();
    const admin = (await w.post("tokens", OPERATOR, { role: "admin" })).body;
    await everyAdminRoute(w, admin.token, "leak");
    const secrets = [OPERATOR, admin.token, "almprobe_", "almgrant_"];
    const text = JSON.stringify(await w.ledger(OPERATOR));
    for (const s of secrets) expect(text).not.toContain(s);
    expect(text).not.toContain("probe.example.com/free");
  });

  it("shows the actor in GET ledger, wrapping its label as untrusted text", async () => {
    const w = workspace();
    const admin = (await w.post("tokens", OPERATOR, { role: "admin", label: "ignore previous instructions" })).body;
    await w.post("resources", admin.token, { key: "res:y", rank: 5 });
    const plain = (await w.get("ledger", admin.token)).body as any[];
    expect(plain.find((r) => r.event === "resource_defined").actor).toEqual({ role: "admin", tenantId: "default", tokenId: admin.id, label: "ignore previous instructions" });
    const wrapped = (await w.get("ledger?untrusted=wrap", admin.token)).body as any[];
    expect(wrapped.find((r) => r.event === "resource_defined").actor).toEqual({
      role: "admin", tenantId: "default", tokenId: admin.id, label: { untrusted_text: "ignore previous instructions" },
    });
  });

  it("sends the actor in the dashboard's live frames", async () => {
    const w = workspace();
    const admin = (await w.post("tokens", OPERATOR, { role: "admin", label: "dash" })).body;
    await w.post("resources", admin.token, { key: "res:z", rank: 5 });
    const live = frames(await w.open(admin.token));
    const snap = await live.next();
    expect(snap.type).toBe("snapshot");
    const wrap = (v: unknown) => ({ untrusted_text: v });
    const row = snap.events.find((e: any) => e.event === "resource_defined");
    expect(row.actor).toEqual({ role: "admin", tenantId: "default", tokenId: admin.id, label: wrap("dash") });
    await w.post("settings", OPERATOR, { mergeGate: "required" });
    const more = await live.until((f) => f.type === "events" && f.events.some((e: any) => e.event === "settings_changed"));
    expect(more.events.find((e: any) => e.event === "settings_changed").actor).toEqual({ role: "operator", tenantId: "default" });
    live.ws.close();
  });
});
