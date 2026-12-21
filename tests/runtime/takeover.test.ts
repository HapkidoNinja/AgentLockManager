import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { Lease } from "../../src/core/types";
import { SqlStore } from "../../src/do/sql-store";
import worker from "../../src/index";
import { frames } from "./live-frames";

// Takeover follows the ranked order (docs/issues/034), through the real Worker, the
// workspace's Durable Object and its SQLite storage, in open mode. The ranking rules
// themselves are tested over both stores in tests/engine.suite.ts.

const ORIGIN = "https://example.test";
const MIN = 60_000;
let counter = 0;

function workspace() {
  const name = `takeover-${++counter}`;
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
  const alarmAt = () => runInDurableObject(stub, (_i, state) => state.storage.getAlarm());
  const open = () => worker.fetch(new Request(`${ORIGIN}/v1/workspaces/${name}/live`, { headers: { upgrade: "websocket" } }), env);

  async function claim(agentId: string, key: string): Promise<Lease> {
    const r = await post("claim", { agentId, key, nonce: crypto.randomUUID() });
    if (r.body.status !== "granted") throw new Error(`expected a grant, got ${JSON.stringify(r.body)}`);
    return r.body.lease;
  }

  return { post, get, quiet, alarmAt, open, claim };
}

const hasEvent = (name: string) => (f: any) => f.type === "events" && f.events.some((e: any) => e.event === name);

describe("takeover ranking through the Worker (issue 034)", () => {
  it("refuses an out-of-order takeover, grants it in order with a new fencing token, and logs and broadcasts both", async () => {
    const w = workspace();
    await w.post("resources", { key: "migrations", rank: 10 });
    await w.post("resources", { key: "db:schema", rank: 20 });
    const a = (await w.post("agents", { name: "a" })).body.id as string;
    const b = (await w.post("agents", { name: "b" })).body.id as string;
    const target = await w.claim(a, "migrations");
    const high = await w.claim(b, "db:schema");
    await w.quiet(target, 4 * MIN); // stale (over 3 x 60 s), still live

    const live = frames(await w.open());
    expect((await live.next()).type).toBe("snapshot");

    // b holds rank 20 and asks for rank 10: refused, like a claim would be.
    const attempt = { agentId: b, leaseId: target.id, nonce: "t1", probeConfirmedFree: true };
    const refused = await w.post("takeover", attempt);
    expect(refused.status).toBe(200);
    expect(refused.body).toEqual({
      status: "denied",
      reason: "rank_violation",
      requested: { key: "migrations", rank: 10 },
      highestHeld: { key: "db:schema", rank: 20 },
    });
    const deniedFrame = await live.until(hasEvent("takeover_denied"));
    expect(deniedFrame.events.find((e: any) => e.event === "takeover_denied")).toMatchObject({
      agentId: b,
      key: "migrations",
      leaseId: target.id,
      detail: { untrusted_text: "rank_violation: holds db:schema@20" },
    });
    expect(deniedFrame.leases.find((l: Lease) => l.key === "migrations")).toMatchObject({ agentId: a, fencingToken: target.fencingToken });

    // A retry with the same nonce gets the stored answer, even once it would now succeed.
    await w.post("release", { agentId: b, leaseId: high.id });
    expect((await w.post("takeover", attempt)).body).toEqual(refused.body);
    expect((await w.get("state")).body.leases.map((l: Lease) => [l.key, l.agentId])).toEqual([["migrations", a]]);

    // In order now: granted, with a fencing token above every earlier one.
    const taken = await w.post("takeover", { ...attempt, nonce: "t2" });
    expect(taken.body).toMatchObject({ status: "granted", previousHolder: a, lease: { key: "migrations", agentId: b }, probe: { source: "client", confirmed: true } });
    expect(taken.body.lease.fencingToken).toBeGreaterThan(high.fencingToken);
    const takenFrame = await live.until(hasEvent("takeover"));
    expect(takenFrame.events.find((e: any) => e.event === "takeover")).toMatchObject({
      agentId: b,
      key: "migrations",
      leaseId: taken.body.lease.id,
      fencingToken: taken.body.lease.fencingToken,
      detail: { untrusted_text: `from ${a}` },
      probe: { source: "client", confirmed: true },
    });
    expect(takenFrame.leases.map((l: Lease) => [l.key, l.agentId, l.fencingToken])).toEqual([["migrations", b, taken.body.lease.fencingToken]]);

    const ledger = (await w.get("ledger?since=0")).body as any[];
    expect(ledger.filter((e) => e.event.startsWith("takeover")).map((e) => [e.event, e.detail])).toEqual([
      ["takeover_denied", "rank_violation: holds db:schema@20"],
      ["takeover", `from ${a}`],
    ]);

    // Expiry (issue 002): the alarm wakes no later than the new lease lapses.
    const lease = taken.body.lease as Lease;
    const alarm = await w.alarmAt();
    expect(alarm).not.toBeNull();
    expect(alarm!).toBeLessThanOrEqual(lease.heartbeatAt + lease.ttlMs);
  });

  it("refuses taking over a path that sorts before one the taker holds", async () => {
    const w = workspace();
    const a = (await w.post("agents", { name: "a" })).body.id as string;
    const b = (await w.post("agents", { name: "b" })).body.id as string;
    const target = await w.claim(a, "path:src/api/");
    await w.claim(b, "path:src/web/"); // sorts after src/api/
    await w.quiet(target, 4 * MIN);

    const r = await w.post("takeover", { agentId: b, leaseId: target.id, nonce: "p1", probeConfirmedFree: true });
    expect(r.body).toEqual({
      status: "denied",
      reason: "rank_violation",
      requested: { key: "path:src/api/", rank: 0 },
      highestHeld: { key: "path:src/web/", rank: 0 },
    });
  });
});
