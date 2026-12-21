import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { CoordinationEngine } from "../../src/core/engine";
import { MemoryStore } from "../../src/core/store";
import { ledgerTail } from "../../src/dashboard/live";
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
