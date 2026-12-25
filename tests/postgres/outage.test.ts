import { afterAll, beforeAll, describe, it } from "vitest";
import { CoordinationEngine } from "../../src/core/engine";
import { MemoryStore } from "../../src/core/store";
import type { Lease } from "../../src/core/types";
import { check, enter, grant, LIFE, MARGIN, T0, World, write } from "./harness";

// G6a, and G3a from end to end: the generations and expiries come from ALM's real engine, on the same simulated clock. Only
// the signature is the tests' own, because ALM does not issue grants yet.

let w: World;
let t = T0;
let engine: CoordinationEngine;
let a: string;
let b: string;
let n = 0;
beforeAll(async () => {
  w = await World.create();
  engine = new CoordinationEngine(new MemoryStore(), () => t, () => `id${++n}`);
  engine.defineResource({ key: "backfill", rank: 1 });
  a = engine.registerAgent("agent-a").id;
  b = engine.registerAgent("agent-b").id;
  await w.admin.query("UPDATE alm.agents SET agent_id = CASE role_name WHEN 'agent_a' THEN $1 ELSE $2 END", [a, b]);
});
afterAll(() => w?.destroy());

const claim = (agentId: string): Lease => {
  const r = engine.claim({ agentId, key: "backfill", nonce: `n${++n}` });
  if (r.status !== "granted") throw new Error(r.status);
  return r.lease;
};
/** What ALM would sign: at most 5 minutes, and never longer than the lease. */
const signed = (l: Lease) => grant("a", l.fencingToken, { agent: l.agentId, issued: t, expires: Math.min(t + LIFE, l.heartbeatAt + l.ttlMs) });
const advance = async (ms: number) => {
  await w.pass(t + ms, t);
  t += ms;
};

describe("G6a ALM is unreachable", () => {
  it("stops protected writes within one grant lifetime, and nobody else gets in", async () => {
    const [ca, cb] = [await w.server.connect("agent_a"), await w.server.connect("agent_b")];
    const lease = claim(a);
    let token = signed(lease);
    // Ten minutes of work with ALM there: one generation, renewed by heartbeat every minute.
    const results = new Set<string>();
    for (let i = 0; i < 10; i++) {
      await advance(60_000);
      engine.heartbeat(a);
      token = signed(engine.state().leases[0]);
      results.add(await write(ca, token, `batch ${i}`));
    }
    check("G2c", "Ten minutes of batches under one generation, renewed by heartbeat", [[...results], await w.mark()], [["committed"], lease.fencingToken]);

    // ALM is gone from here on: no heartbeat, no renewal, no claim.
    const since = t;
    let lastAccepted = t;
    for (let i = 0; i < 40; i++) {
      await advance(10_000);
      if ((await write(ca, token, "alone")) === "committed") lastAccepted = t;
    }
    check("G6a", "The last accepted write, after ALM was lost", { within: lastAccepted - since <= LIFE - MARGIN, workedOn: lastAccepted > since }, { within: true, workedOn: true });
    check("G6a", "Afterwards: the owner, and another agent without a grant", [await write(ca, token, "x"), await write(cb, null, "x")], ["expired", "no_grant"]);

    // ALM is back. The lease (15 minutes) has lapsed, so another agent may claim.
    await advance(15 * 60_000);
    const next = claim(b);
    check("G6a", "ALM is back: a new owner, with a newer generation", [next.fencingToken > lease.fencingToken, await enter(cb, signed(next)), await write(ca, token, "x")], [true, `entered ${next.fencingToken}`, "superseded"]);
  });
});
