import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { CoordinationEngine } from "../../src/core/engine";
import { MemoryStore } from "../../src/core/store";
import { ledgerTail } from "../../src/dashboard/live";
import { SqlStore } from "../../src/do/sql-store";
import { renderDashboardPage } from "../../src/dashboard/page";
import worker from "../../src/index";
import { frames } from "./live-frames";

// Open mode (no API_TOKEN). Auth cases for the stream are in tests/runtime-operator/dashboard.test.ts.

let counter = 0;
const ORIGIN = "https://example.test";

function workspace() {
  const name = `dash-${++counter}`;
  const testEnv = env;
  async function post(path: string, body: unknown) {
    const res = await worker.fetch(
      new Request(`${ORIGIN}/v1/workspaces/${name}/${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
      testEnv,
    );
    return (await res.json()) as any;
  }
  function open(headers: Record<string, string> = {}) {
    return worker.fetch(
      new Request(`${ORIGIN}/v1/workspaces/${name}/live`, { headers: { upgrade: "websocket", ...headers } }),
      testEnv,
    );
  }
  return { name, post, open, env: testEnv };
}

describe("live dashboard: connect", () => {
  it("upgrades and sends a snapshot of state and the ledger tail, in acquisition order", async () => {
    const w = workspace();
    await w.post("resources", { key: "zeta", rank: 20 });
    await w.post("resources", { key: "alpha", rank: 20 });
    await w.post("resources", { key: "migrations", rank: 10 });

    const res = await w.open();
    expect(res.status).toBe(101);
    const snap = await frames(res).next();
    expect(snap.type).toBe("snapshot");
    expect(typeof snap.serverTime).toBe("number");
    expect(snap.resources.map((r: any) => r.key)).toEqual(["migrations", "alpha", "zeta"]);
    expect(snap.leases).toEqual([]);
    expect(snap.events.map((e: any) => e.event)).toEqual(["resource_defined", "resource_defined", "resource_defined"]);
  });

  it("echoes the alm.v1 subprotocol when offered", async () => {
    const res = await workspace().open({ "sec-websocket-protocol": "alm.v1" });
    expect(res.status).toBe(101);
    expect(res.headers.get("sec-websocket-protocol")).toBe("alm.v1");
  });

  it("requires a WebSocket upgrade", async () => {
    const w = workspace();
    const res = await worker.fetch(new Request(`${ORIGIN}/v1/workspaces/${w.name}/live`), w.env);
    expect(res.status).toBe(426);
  });

  it("keeps each socket's cursor in its hibernation attachment, not in memory", async () => {
    const w = workspace();
    await w.post("resources", { key: "migrations", rank: 10 });
    const live = frames(await w.open());
    const snap = await live.next();
    const lastSeq = snap.events[snap.events.length - 1].seq;

    const stub = env.COORDINATOR.get(env.COORDINATOR.idFromName(w.name));
    const attachments = await runInDurableObject(stub, (_i, state) =>
      state.getWebSockets().map((s) => s.deserializeAttachment()),
    );
    expect(attachments).toEqual([{ cursor: lastSeq, credential: { kind: "open" } }]);
  });
});

describe("live dashboard: events", () => {
  it("pushes the claim_granted event and the new lease after a grant", async () => {
    const w = workspace();
    await w.post("resources", { key: "migrations", rank: 10 });
    const agent = await w.post("agents", { name: "builder" });
    const live = frames(await w.open());
    await live.next(); // snapshot

    const claim = await w.post("claim", { agentId: agent.id, key: "migrations", nonce: "n1", purpose: "<b>run</b>" });
    expect(claim.status).toBe("granted");

    const frame = await live.until((f) => f.type === "events" && f.events.some((e: any) => e.event === "claim_granted"));
    const granted = frame.events.find((e: any) => e.event === "claim_granted");
    expect(granted).toMatchObject({ agentId: agent.id, key: "migrations", fencingToken: claim.lease.fencingToken });
    expect(frame.leases).toHaveLength(1);
    // Agent text is carried as data, unmodified but wrapped as untrusted (docs/issues/011);
    // the page unwraps it and inserts it as text, never HTML.
    expect(frame.leases[0]).toMatchObject({ id: claim.lease.id, purpose: { untrusted_text: "<b>run</b>" } });
    expect(granted.detail).toEqual({ untrusted_text: "<b>run</b>" });
  });

  it("sends each event once, in order, across several commits", async () => {
    const w = workspace();
    await w.post("resources", { key: "migrations", rank: 10 });
    const agent = await w.post("agents", { name: "a" });
    const live = frames(await w.open());
    const snap = await live.next();

    const claim = await w.post("claim", { agentId: agent.id, key: "migrations", nonce: "n1" });
    await w.post("release", { agentId: agent.id, leaseId: claim.lease.id });
    const one = await live.next();
    const two = await live.next();
    const seqs = [...one.events, ...two.events].map((e: any) => e.seq);
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
    expect(new Set(seqs).size).toBe(seqs.length);
    expect(seqs[0]).toBeGreaterThan(snap.events[snap.events.length - 1].seq);
    expect(two.events.map((e: any) => e.event)).toEqual(["release"]);
    expect(two.leases).toEqual([]);
  });

  it("is read-only: client frames never change state; 'resync' returns a snapshot", async () => {
    const w = workspace();
    await w.post("resources", { key: "migrations", rank: 10 });
    const agent = await w.post("agents", { name: "a" });
    const live = frames(await w.open());
    await live.next();

    live.ws.send(JSON.stringify({ op: "claim", agentId: agent.id, key: "migrations", nonce: "x" }));
    live.ws.send("resync");
    const again = await live.next();
    expect(again.type).toBe("snapshot");
    expect(again.leases).toEqual([]);
  });
});

describe("live dashboard: waiting agents (issue 114)", () => {
  async function held(key: string) {
    const w = workspace();
    const [holder, waiter] = [(await w.post("agents", { name: "holder" })).id as string, (await w.post("agents", { name: "waiter" })).id as string];
    const claim = (agentId: string, k: string, more: object = {}) => w.post("claim", { agentId, key: k, nonce: crypto.randomUUID(), ...more });
    if (!key.startsWith("path:")) await w.post("resources", { key, rank: 10 });
    const { lease } = await claim(holder, key);
    const live = frames(await w.open());
    const snap = await live.next();
    const after = (event: string) => live.until((f) => f.type === "events" && f.events.some((e: any) => e.event === event));
    return { ...w, holder, waiter, claim, lease, live, snap, after };
  }

  it("sends a wait as it is declared, asked again and withdrawn, with agent text wrapped", async () => {
    const w = await held("path:src/a.ts");
    expect(w.snap.waits).toEqual([]);

    // Another key than the holder's: a directory over the leased file.
    const { wait } = await w.claim(w.waiter, "path:src/", { wait: {}, purpose: "<i>refactor</i>" });
    const declared = await w.after("wait_started");
    expect(declared.waits).toEqual([expect.objectContaining({ id: wait.id, key: "path:src/", purpose: { untrusted_text: "<i>refactor</i>" } })]);
    expect(declared.waits[0].blockedBy).toEqual([expect.objectContaining({ leaseId: w.lease.id, key: "path:src/a.ts" })]);

    await w.claim(w.waiter, "path:src/", { wait: {}, purpose: "still here" });
    const again = await w.after("claim_denied");
    expect(again.waits[0]).toMatchObject({ id: wait.id, purpose: { untrusted_text: "still here" } });

    await w.post("wait/withdraw", { agentId: w.waiter, waitId: wait.id });
    expect((await w.after("wait_ended")).waits).toEqual([]);
  });

  it("clears the wait in the frame that grants the key", async () => {
    const w = await held("db");
    await w.claim(w.waiter, "db", { wait: {} });
    await w.after("wait_started");
    await w.post("release", { agentId: w.holder, leaseId: w.lease.id });
    const released = await w.after("release");
    expect(released.waits[0].blockedBy).toEqual([]);
    await w.claim(w.waiter, "db", { wait: {} });
    expect((await w.after("wait_ended")).waits).toEqual([]);
  });

  it("pushes a frame without the wait when the alarm lapses it", async () => {
    const w = await held("path:src/a.ts");
    const stub = env.COORDINATOR.get(env.COORDINATOR.idFromName(w.name));
    const clock = { now: Date.now() };
    const inObject = <R>(fn: (instance: any, state: DurableObjectState) => R) => runInDurableObject(stub, fn);
    await inObject((instance, state) => {
      instance.engine = new CoordinationEngine(new SqlStore(state.storage), () => clock.now);
    });
    const { wait } = await w.claim(w.waiter, "path:src/a.ts", { wait: {} });
    await w.after("wait_started");
    clock.now = wait.lapsesAt;
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect((await w.after("wait_ended")).waits).toEqual([]);
  });

  it("gives a leased path key that was never defined a row of its own, once, in order", async () => {
    const w = workspace();
    await w.post("resources", { key: "path:src/c.ts", rank: 0 });
    const agent = (await w.post("agents", { name: "a" })).id as string;
    for (const key of ["path:src/b.ts", "path:src/c.ts"]) await w.post("claim", { agentId: agent, key, nonce: key, mode: "shared" });
    const other = (await w.post("agents", { name: "b" })).id as string;
    await w.post("claim", { agentId: other, key: "path:src/b.ts", nonce: "x", mode: "shared" });
    const snap = await frames(await w.open()).next();
    expect(snap.resources.map((r: any) => r.key)).toEqual(["path:src/b.ts", "path:src/c.ts"]);
    expect(snap.leases).toHaveLength(3);
  });
});

describe("live dashboard: page", () => {
  it("serves the bare /dashboard page and 404s other methods", async () => {
    expect((await worker.fetch(new Request(`${ORIGIN}/dashboard`), env)).status).toBe(200);
    expect((await worker.fetch(new Request(`${ORIGIN}/dashboard/x`, { method: "POST" }), env)).status).toBe(404);
  });

  it("labels takeovers by how the resource was confirmed free, with text nodes only (docs/issues/016)", async () => {
    const html = await (await worker.fetch(new Request(`${ORIGIN}/dashboard`), env)).text();
    expect(html).toContain("function probeBadge(p)");
    expect(html).toContain('"server probe: " + verdict');
    expect(html).toContain("probe: client-asserted");
    expect(html).not.toMatch(/innerHTML|insertAdjacentHTML|outerHTML/);
  });

  it("serves exactly the page tests/dashboard-page.test.ts parses in Node, nonce aside", async () => {
    // workerd cannot compile code at runtime, so the script's syntax is checked in the unit
    // project. This ties that check to what the deployed Worker sends.
    const nonceless = (html: string) => html.replace(/nonce="[A-Za-z0-9]+"/g, 'nonce=""');
    const served = await (await worker.fetch(new Request(`${ORIGIN}/dashboard/demo`), env)).text();
    expect(nonceless(served)).toBe(nonceless(await renderDashboardPage().text()));
  });
});

describe("ledgerTail", () => {
  it("finds the highest seq and the last n events for any ledger length", () => {
    for (const total of [0, 1, 2, 3, 7, 8, 9, 64, 65, 300]) {
      const engine = new CoordinationEngine(new MemoryStore());
      for (let i = 0; i < total; i++) engine.registerAgent(`a${i}`);
      const { events, maxSeq } = ledgerTail(engine, 5);
      expect(maxSeq).toBe(total);
      expect(events.map((e) => e.seq)).toEqual(
        Array.from({ length: Math.min(5, total) }, (_, i) => total - Math.min(5, total) + i + 1),
      );
    }
  });
});
