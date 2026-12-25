import { afterAll, beforeAll, describe, it } from "vitest";
import { Alm, check, enter, LIFE, MARGIN, World, write } from "./harness";

// G6a: ALM's own engine and signer, on the same simulated clock as the database.

let w: World;
let alm: Alm;
beforeAll(async () => {
  w = await World.create();
  alm = await Alm.create(w);
});
afterAll(() => w?.destroy());

describe("G6a ALM is unreachable", () => {
  it("stops protected writes within one grant lifetime, and nobody else gets in", async () => {
    const [ca, cb] = [await w.server.connect("agent_a"), await w.server.connect("agent_b")];
    const lease = alm.claim(alm.a);
    let token = await alm.ask(alm.a, lease);
    // Ten minutes of work with ALM there: one generation, renewed by heartbeat every minute.
    const results = new Set<string>();
    for (let i = 0; i < 10; i++) {
      await alm.advance(60_000);
      alm.engine.heartbeat(alm.a);
      token = await alm.ask(alm.a, lease);
      results.add(await write(ca, token, `batch ${i}`));
    }
    check("G2c", "Ten minutes of batches under one generation, renewed by heartbeat", [[...results], await w.mark()], [["committed"], lease.fencingToken]);

    // ALM is gone from here on: no heartbeat, no renewal, no claim.
    const since = alm.t;
    let lastAccepted = alm.t;
    for (let i = 0; i < 40; i++) {
      await alm.advance(10_000);
      if ((await write(ca, token, "alone")) === "committed") lastAccepted = alm.t;
    }
    check("G6a", "The last accepted write, after ALM was lost", { within: lastAccepted - since <= LIFE - MARGIN, workedOn: lastAccepted > since }, { within: true, workedOn: true });
    check("G6a", "Afterwards: the owner, and another agent without a grant", [await write(ca, token, "x"), await write(cb, null, "x")], ["expired", "no_grant"]);

    // ALM is back. The lease (15 minutes) has lapsed, so another agent may claim.
    await alm.advance(15 * 60_000);
    const next = alm.claim(alm.b);
    check("G6a", "ALM is back: a new owner, with a newer generation", [next.fencingToken > lease.fencingToken, await enter(cb, await alm.ask(alm.b, next)), await write(ca, token, "x")], [true, `entered ${next.fencingToken}`, "superseded"]);
  });
});
