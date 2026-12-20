import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import worker from "../../src/index";

// Issue 035: upgrading a shared lease to exclusive, end to end through the Worker, the
// Coordinator's routes and SQLite. Open mode, one workspace (so one Durable Object) per test.

let counter = 0;
const BASE = "https://example.test/v1/workspaces";

function workspace() {
  const ws = `upgrade-${++counter}`;
  async function call(method: string, path: string, body?: unknown) {
    const res = await worker.fetch(
      new Request(`${BASE}/${ws}/${path}`, {
        method,
        headers: body === undefined ? {} : { "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
      env,
    );
    return { status: res.status, body: (await res.json()) as any };
  }
  const post = (p: string, b: unknown) => call("POST", p, b);
  const get = (p: string) => call("GET", p);
  return { post, get };
}

async function setup(names: string[]) {
  const w = workspace();
  await w.post("resources", { key: "db:schema", rank: 20 });
  const ids: string[] = [];
  for (const name of names) ids.push((await w.post("agents", { name })).body.id);
  let n = 0;
  const claim = (agentId: string, key: string, mode: "shared" | "exclusive") =>
    w.post("claim", { agentId, key, mode, nonce: `n${++n}` });
  return { w, ids, claim };
}

describe("shared to exclusive upgrade through the Worker (issue 035)", () => {
  it("two holders upgrading concurrently are both refused with upgrade_conflict; following the advice, one wins", async () => {
    const { w, ids: [a, b], claim } = await setup(["a", "b"]);
    const la = (await claim(a, "db:schema", "shared")).body.lease;
    const lb = (await claim(b, "db:schema", "shared")).body.lease;

    // Both upgrades in flight at once. The Durable Object serializes them; neither waits.
    const [ra, rb] = await Promise.all([claim(a, "db:schema", "exclusive"), claim(b, "db:schema", "exclusive")]);
    expect(ra.status).toBe(200);
    expect(rb.status).toBe(200);
    expect(ra.body).toMatchObject({ status: "upgrade_conflict", key: "db:schema", holders: [{ agentId: b, mode: "shared" }] });
    expect(rb.body).toMatchObject({ status: "upgrade_conflict", key: "db:schema", holders: [{ agentId: a, mode: "shared" }] });

    const state = (await w.get("state")).body;
    expect(state.leases.map((l: any) => [l.agentId, l.mode, l.fencingToken]).sort()).toEqual(
      [[a, "shared", la.fencingToken], [b, "shared", lb.fencingToken]].sort(),
    );

    // a follows the advice: release, then claim exclusive, which is an ordinary conflict.
    expect((await w.post("release", { agentId: a, leaseId: la.id })).body).toEqual({ released: true });
    expect((await claim(a, "db:schema", "exclusive")).body.status).toBe("conflict");
    // b is now the only holder, so its upgrade is granted with a newer fencing token.
    const won = (await claim(b, "db:schema", "exclusive")).body;
    expect(won.status).toBe("granted");
    expect(won.lease).toMatchObject({ id: lb.id, agentId: b, mode: "exclusive" });
    expect(won.lease.fencingToken).toBeGreaterThan(Math.max(la.fencingToken, lb.fencingToken));

    const ledger = (await w.get("ledger?since=0")).body as any[];
    const denied = ledger.filter((e) => e.event === "claim_denied" && e.detail === "upgrade_conflict");
    expect(denied.map((e) => e.agentId).sort()).toEqual([a, b].sort());
    expect(ledger.filter((e) => e.event === "upgrade")).toEqual([
      expect.objectContaining({ agentId: b, key: "db:schema", leaseId: lb.id, fencingToken: won.lease.fencingToken, detail: "shared -> exclusive" }),
    ]);
  });

  it("three path holders upgrading concurrently: all refused, none left waiting, leases intact", async () => {
    const { w, ids, claim } = await setup(["a", "b", "c"]);
    for (const id of ids) expect((await claim(id, "path:src/", "shared")).body.status).toBe("granted");
    const results = await Promise.all(ids.map((id) => claim(id, "path:src/", "exclusive")));
    expect(results.map((r) => r.body.status)).toEqual(["upgrade_conflict", "upgrade_conflict", "upgrade_conflict"]);
    const leases = (await w.get("state")).body.leases as any[];
    expect(leases.map((l) => l.mode)).toEqual(["shared", "shared", "shared"]);
  });
});
