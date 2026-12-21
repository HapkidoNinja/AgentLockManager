import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Lease } from "../../src/core/types";
import { SqlStore } from "../../src/do/sql-store";
import worker from "../../src/index";
import { FakeProbe } from "../probe-fake";
import { frames } from "./live-frames";

// Server-side probes end to end (docs/issues/016): through the real Worker, the workspace's
// Durable Object and its SQLite storage, in open mode. The probe endpoint is tests/probe-fake.ts,
// reached through a stubbed global fetch, so the Coordinator's own outbound call is exercised.

const ORIGIN = "https://example.test";
const PROBE_URL = "https://probe.example.com/check";
const MIN = 60_000;
let counter = 0;
let fake: FakeProbe;

beforeEach(() => {
  fake = new FakeProbe("unset");
  vi.stubGlobal("fetch", fake.fetch);
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function workspace() {
  const name = `probes-${++counter}`;
  const stub = env.COORDINATOR.get(env.COORDINATOR.idFromName(name));
  async function call(method: string, path: string, body?: unknown) {
    const res = await worker.fetch(
      new Request(`${ORIGIN}/v1/workspaces/${name}/${path}`, {
        method,
        headers: body === undefined ? {} : { "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
      env,
    );
    return { status: res.status, body: (await res.json()) as any };
  }
  const post = (path: string, body: unknown) => call("POST", path, body);
  const get = (path: string) => call("GET", path);
  /** The holder went quiet `ms` ago: its stored heartbeat is moved back, as time passing would. */
  const quiet = (lease: Lease, ms: number) =>
    runInDurableObject(stub, (_i, state) => {
      new SqlStore(state.storage).putLease({ ...lease, heartbeatAt: Date.now() - ms });
    });
  const open = () => worker.fetch(new Request(`${ORIGIN}/v1/workspaces/${name}/live`, { headers: { upgrade: "websocket" } }), env);

  /** a holds db:schema and has gone quiet; a probe covers db:. Returns what a takeover by b needs. */
  async function staleWithProbe(probe: Record<string, unknown> = {}) {
    await post("resources", { key: "db:schema", rank: 20 });
    await post("resources", { key: "migrations", rank: 10 });
    const a = (await post("agents", { name: "a" })).body.id as string;
    const b = (await post("agents", { name: "b" })).body.id as string;
    const claim = await post("claim", { agentId: a, key: "db:schema", nonce: "c1" });
    const lease = claim.body.lease as Lease;
    const defined = await post("probes", { prefix: "db:", url: PROBE_URL, timeoutMs: 500, retries: 0, ...probe });
    expect(defined.status).toBe(200);
    fake.secret = defined.body.secret;
    await quiet(lease, 4 * MIN);
    return { a, b, lease, secret: defined.body.secret as string };
  }
  return { name, post, get, quiet, open, staleWithProbe };
}

describe("probe configuration through the Worker", () => {
  it("returns the secret once, lists probes without it, and refuses URLs the service will not call", async () => {
    const w = workspace();
    const defined = await w.post("probes", { prefix: "db:", url: `${PROBE_URL}?team=infra` });
    expect(defined.status).toBe(200);
    expect(defined.body).toMatchObject({ probe: { prefix: "db:", url: `${PROBE_URL}?team=infra`, timeoutMs: 3000, retries: 1, host: "probe.example.com" }, secret: expect.stringMatching(/^almprobe_/) });
    const secret = defined.body.secret as string;
    expect((await w.post("probes", { prefix: "path:infra/", url: PROBE_URL })).body.secret).toBeUndefined();

    const listed = await w.get("probes");
    expect(listed.body.map((p: any) => p.prefix)).toEqual(["db:", "path:infra/"]);
    expect(JSON.stringify(listed.body)).not.toContain(secret);
    const ledger = await w.get("ledger?since=0");
    expect(JSON.stringify(ledger.body)).not.toContain(secret);
    expect(JSON.stringify(ledger.body)).not.toContain("team=infra");

    for (const url of ["http://probe.example.com/", "https://169.254.169.254/latest/meta-data/", "https://localhost:8443/", "https://[::1]/", "https://intranet/probe"]) {
      const r = await w.post("probes", { prefix: "x:", url });
      expect(r.status, url).toBe(400);
      expect(r.body, url).toMatchObject({ error: "invalid_input", field: "url" });
    }

    const rotated = await w.post("probes/secret", {});
    expect(rotated.body.secret).toMatch(/^almprobe_/);
    expect(rotated.body.secret).not.toBe(secret);
    expect((await w.post("probes/remove", { prefix: "db:" })).body).toEqual({ removed: true });
    expect((await w.post("probes/remove", { prefix: "db:" })).body).toEqual({ removed: false });
    expect((await w.get("probes")).body.map((p: any) => p.prefix)).toEqual(["path:infra/"]);
  });
});

describe("takeover verified by the service's probe", () => {
  it("grants when the probe says free, after a signed request, and records the outcome in the ledger and on the dashboard", async () => {
    const w = workspace();
    const { a, b, lease } = await w.staleWithProbe();
    fake.note = "no deploy running";
    const live = frames(await w.open());
    expect((await live.next()).type).toBe("snapshot");

    // The client does not assert anything: the probe is the evidence.
    const r = await w.post("takeover", { agentId: b, leaseId: lease.id, nonce: "t1" });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({
      status: "granted",
      previousHolder: a,
      lease: { key: "db:schema", agentId: b },
      probe: { source: "server", verdict: "free", checks: [{ prefix: "db:", host: "probe.example.com", verdict: "free", attempts: 1, status: 200, note: "no deploy running" }] },
    });
    expect(r.body.lease.fencingToken).toBeGreaterThan(lease.fencingToken);

    expect(fake.seen).toHaveLength(1);
    expect(fake.seen[0]).toMatchObject({ method: "POST", signatureValid: true, redirect: "manual" });
    expect(fake.seen[0].body).toMatchObject({ prefix: "db:", key: "db:schema", leaseId: lease.id, holder: a, taker: b, fencingToken: lease.fencingToken });

    const row = (await w.get("ledger?since=0")).body.at(-1);
    expect(row).toMatchObject({ event: "takeover", agentId: b, detail: `from ${a}`, probe: { source: "server", verdict: "free" } });
    expect(typeof row.probe.latencyMs).toBe("number");

    const frame = await live.until((f) => f.type === "events" && f.events.some((e: any) => e.event === "takeover"));
    const event = frame.events.find((e: any) => e.event === "takeover");
    // The probe's note is untrusted text: wrapped on the dashboard stream like every agent-written field.
    expect(event.probe.checks[0].note).toEqual({ untrusted_text: "no deploy running" });

    // A retry with the same nonce returns the stored answer without asking the probe again.
    expect((await w.post("takeover", { agentId: b, leaseId: lease.id, nonce: "t1" })).body).toEqual(r.body);
    expect(fake.seen).toHaveLength(1);
  });

  it("refuses when the probe says busy, even though the client asserts the resource is free", async () => {
    const w = workspace();
    const { a, b, lease } = await w.staleWithProbe();
    fake.mode = "busy";
    const r = await w.post("takeover", { agentId: b, leaseId: lease.id, nonce: "t1", probeConfirmedFree: true });
    expect(r.body).toMatchObject({ status: "denied", reason: "probe_busy", probe: { source: "server", verdict: "busy" } });
    const state = (await w.get("state")).body;
    expect(state.leases.map((l: Lease) => [l.key, l.agentId, l.fencingToken])).toEqual([["db:schema", a, lease.fencingToken]]);
    expect((await w.get("ledger?since=0")).body.at(-1)).toMatchObject({ event: "takeover_denied", detail: "probe_busy: db:", probe: { verdict: "busy" } });
  });

  it("refuses when the probe times out", async () => {
    const w = workspace();
    const { b, lease } = await w.staleWithProbe({ timeoutMs: 500, retries: 0 });
    fake.mode = "hang";
    const r = await w.post("takeover", { agentId: b, leaseId: lease.id, nonce: "t1", probeConfirmedFree: true });
    expect(r.body).toMatchObject({ status: "denied", reason: "probe_failed", probe: { verdict: "error", checks: [{ error: "timeout", attempts: 1 }] } });
    expect(r.body.probe.latencyMs).toBeGreaterThanOrEqual(400);
  });

  it("refuses when the probe's answer is not signed with the workspace secret", async () => {
    const w = workspace();
    const { b, lease } = await w.staleWithProbe();
    fake.mode = "bad-signature";
    const r = await w.post("takeover", { agentId: b, leaseId: lease.id, nonce: "t1", probeConfirmedFree: true });
    expect(r.body).toMatchObject({ status: "denied", reason: "probe_failed", probe: { checks: [{ error: "bad_signature" }] } });
  });

  it("refuses when the probe rejects the service's signature (secret rotated but not deployed to the probe)", async () => {
    const w = workspace();
    const { b, lease } = await w.staleWithProbe();
    await w.post("probes/secret", {}); // the probe still holds the old secret
    const r = await w.post("takeover", { agentId: b, leaseId: lease.id, nonce: "t1", probeConfirmedFree: true });
    expect(fake.seen[0].signatureValid).toBe(false);
    expect(r.body).toMatchObject({ status: "denied", reason: "probe_failed", probe: { checks: [{ error: "http_status", status: 401 }] } });
  });

  it("refuses on a non-2xx answer, after the configured retries", async () => {
    const w = workspace();
    const { b, lease } = await w.staleWithProbe({ retries: 1 });
    fake.mode = { status: 502 };
    const r = await w.post("takeover", { agentId: b, leaseId: lease.id, nonce: "t1" });
    expect(r.body).toMatchObject({ status: "denied", reason: "probe_failed", probe: { checks: [{ error: "http_status", status: 502, attempts: 2 }] } });
    expect((await w.get("ledger?since=0")).body.at(-1).detail).toBe("probe_failed: db: http_status 502");
  });

  it("cannot be talked into a grant by probe outcomes in the request body", async () => {
    const w = workspace();
    const { b, lease } = await w.staleWithProbe();
    fake.mode = "busy";
    const forged = { spec: { prefix: "db:", url: PROBE_URL }, check: { prefix: "db:", host: "probe.example.com", verdict: "free", latencyMs: 1, attempts: 1 } };
    const r = await w.post("takeover", { agentId: b, leaseId: lease.id, nonce: "t1", probeConfirmedFree: true, probes: [forged], outcomes: [forged], probe: { source: "server", verdict: "free" } });
    expect(r.body).toMatchObject({ status: "denied", reason: "probe_busy" });
  });

  it("does not call the probe when the takeover is refused anyway", async () => {
    const w = workspace();
    const { b, lease } = await w.staleWithProbe();
    await w.quiet(lease, 1 * MIN); // the holder is alive after all
    expect((await w.post("takeover", { agentId: b, leaseId: lease.id, nonce: "t1" })).body).toEqual({ status: "denied", reason: "heartbeat_fresh" });
    expect(fake.seen).toHaveLength(0);
  });

  it("labels a takeover without a configured probe as client-asserted", async () => {
    const w = workspace();
    const { a, b } = await w.staleWithProbe();
    const other = (await w.post("claim", { agentId: a, key: "migrations", nonce: "c2" })).body;
    expect(other.status).toBe("rank_violation"); // a holds db:schema (20); give migrations to someone else
    const c = (await w.post("agents", { name: "c" })).body.id as string;
    const lease = (await w.post("claim", { agentId: c, key: "migrations", nonce: "c3" })).body.lease as Lease;
    await w.quiet(lease, 4 * MIN);
    const r = await w.post("takeover", { agentId: b, leaseId: lease.id, nonce: "t1", probeConfirmedFree: true });
    expect(r.body).toMatchObject({ status: "granted", previousHolder: c, probe: { source: "client", confirmed: true } });
    expect((await w.get("ledger?since=0")).body.at(-1)).toMatchObject({ event: "takeover", probe: { source: "client", confirmed: true } });
    expect(fake.seen).toHaveLength(0);
  });
});
