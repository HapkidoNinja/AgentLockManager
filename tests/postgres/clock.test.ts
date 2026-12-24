import type pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { check, enter, grant, LIFE, M, MARGIN, outcome, S, T0, World, write } from "./harness";
import { random } from "./random";

// G2d, G2i, G2j: the resource's clock steps, jumps and drifts. `t` is the real time, which is ALM's clock here.

let w: World;
let a: pg.Client;
beforeAll(async () => {
  w = await World.create();
  a = await w.server.connect("agent_a");
});
afterAll(() => w?.destroy());
beforeEach(async () => {
  await w.reset();
  await w.tick(0);
});

/** What a check without the margin would say: the later of the clock and the time mark, against the grant's expiry. */
const withoutMargin = async (expires: number) => (await w.admin.query("SELECT greatest(alm.clock(), time_mark) < to_timestamp($1::float8 / 1000) AS accepted FROM alm.state", [expires])).rows[0].accepted as boolean;

describe("G2i the clock steps back after expiry", () => {
  it("keeps the grant expired, even when the time mark has not advanced since", async () => {
    const life = 60_000;
    const expires = T0 + life;
    const g = grant("a", 1, { life });
    check("G2i", "1. The grant is accepted", await write(a, g, "ok"), "committed");
    // The last tick comes just before expiry, as late as it is allowed to be. Nobody writes at the moment of expiry.
    await w.pass(expires - M + 1, T0);
    for (const back of [1, 100, 1_000, 1_999, 2_000, 4_000, S]) {
      await w.setClock(expires + 1 - back);
      const revived = await withoutMargin(expires);
      check("G2i", `2. It expires unobserved, and the clock steps back ${back} ms (without the margin: ${revived ? "ACCEPTED" : "refused"})`, await write(a, g, "x"), "expired");
    }
    await w.setClock(expires - 1_000);
    check("G2i", "CONTROL: without the margin this step would revive the grant", await withoutMargin(expires), true);
    check("G2i", "The table afterwards", await w.value(), "ok");
  });

  it("lets a grant expire on time while the clock stays behind", async () => {
    const life = 20_000;
    const g = grant("a", 1, { life });
    let accepted = 0;
    let last = 0;
    // The clock steps back 4 seconds and stays there. The operator process goes on counting.
    for (let t = T0 + 1_000; t <= T0 + life + 10_000; t += 1_000) {
      await w.setClock(t - 4_000);
      await w.tick(1_000);
      if ((await enter(a, g)) === "entered 1") {
        accepted++;
        last = t;
      }
    }
    check("G2i", "Clock 4 s behind from then on: last accepted before expiry", { accepted: accepted > 0, last: last - T0 }, { accepted: true, last: life - MARGIN - 1_000 });
  });

  describe("G2o the clock steps back while the operator process is silent", () => {
    // The worst case that is allowed for: the resource's clock is already S behind ALM's. `silent` is the real time since the
    // last tick. The grant is the first one that the margin still lets through at that tick, so it expires M + 1 ms later.
    // The clock goes back to where it was at the tick, so the silence cannot be seen on it.
    const silence = async (silent: number, steppedBack: boolean, dead = false) => {
      const tickAt = T0 + 100_000;
      const expires = tickAt + M + 1;
      await w.setClock(tickAt - S);
      await w.admin.query("UPDATE alm.state SET time_mark = alm.clock(); UPDATE alm.operators SET time_mark = alm.clock()");
      await w.tick(0);
      if (dead) await w.killOperator();
      await w.setClock(tickAt - S + (steppedBack ? 0 : silent));
      const result = await enter(a, grant("a", 1, { issued: tickAt - 60_000, expires }));
      if (dead) w.op = await w.server.connect("op");
      return { result, expired: tickAt + silent >= expires };
    };

    it("is safe up to M of silence, to the millisecond", async () => {
      for (const silent of [0, 1, M - 1, M]) check("G2o", `Silent for ${silent} ms, clock stepped back over it`, await silence(silent, true), { result: "entered 1", expired: false });
    });

    it("KNOWN LIMIT: beyond M, a process that hangs is not noticed, and an expired grant is accepted", async () => {
      for (const silent of [M + 1, M + 1_000, 60_000]) check("G2o", `KNOWN LIMIT: hung for ${silent} ms, clock stepped back over it`, await silence(silent, true), { result: "entered 1", expired: true });
    });

    it("refuses when either failure comes alone, and when the process is dead", async () => {
      check("G2o", `Hung for ${M + 1} ms, clock right`, await silence(M + 1, false), { result: "time_mark_stale", expired: true });
      for (const silent of [1, M + 1, 60_000]) check("G2o", `Dead for ${silent} ms, clock stepped back over it`, await silence(silent, true, true), { result: "operator_absent", expired: silent > M });
    });

    it("notices a death inside an open transaction", async () => {
      await a.query("BEGIN");
      await a.query("SELECT alm.enter($1)", [grant("a", 1)]);
      await a.query("UPDATE accounts SET v = 'x' WHERE id = 1");
      await w.killOperator();
      const next = await outcome(async () => (await a.query("UPDATE accounts SET v = 'y' WHERE id = 1")).command);
      await a.query("ROLLBACK");
      w.op = await w.server.connect("op");
      check("G2o", "The operator process dies between two writes of one transaction", next, "operator_absent");
    });
  });
});

describe("G2j a clock that cannot be trusted", () => {
  it("refuses every write, with a fresh grant too, until a person reopens the resource", async () => {
    const old = grant("a", 1);
    await w.pass(T0 + 20_000, T0);
    await w.setClock(T0 + 20_000 - S);
    check("G2j", "Exactly S behind the time mark", await write(a, old, "ok"), "committed");
    await w.setClock(T0 + 20_000 - S - 1);
    check("G2j", "One millisecond more, old and fresh grant", [await write(a, old, "x"), await write(a, grant("a", 1, { issued: T0 + 20_000 }), "x")], ["clock_untrusted", "clock_untrusted"]);
    await w.tick(500);
    check("G2j", "The operator process does not clear it", [await write(a, old, "x"), await w.operatorStart(), await write(a, old, "x")], ["clock_untrusted", "started", "clock_untrusted"]);

    const now = T0 + 21_000;
    await w.setClock(now); // the clock is mended
    await w.reopen();
    check("G2j", "Reopened: a grant from before", await write(a, old, "x"), "issued_before_recovery");
    await w.pass(now + S + 1, now);
    check("G2j", "Reopened: a grant issued since", await write(a, grant("a", 1, { issued: now + S + 1 }), "new"), "committed");
  });

  it("refuses when the clock jumps far ahead, and still when it returns", async () => {
    const g = grant("a", 1);
    await w.setClock(T0 + 3_600_000);
    check("G2j", "One hour ahead, before a tick", await write(a, g, "x"), "time_mark_stale");
    await w.tick(500);
    check("G2j", "One hour ahead, after a tick", await write(a, g, "x"), "expired");
    await w.setClock(T0 + 1_000);
    check("G2j", "Back to the right time, with a fresh grant", await write(a, grant("a", 1, { issued: T0 + 1_000 }), "x"), "clock_untrusted");
  });
});

describe("G2d any mix of steps", () => {
  // The property itself: whatever the clock does, no grant is accepted at or after its expiry by ALM's clock, as long as the
  // clock was within S when the resource was opened and the operator process ticks at least every M.
  for (const seed of [1, 2, 3, 4, 5]) {
    it(`never accepts an expired grant (seed ${seed})`, async () => {
      const { next, int } = random(seed);
      let t = T0;
      let offset = 0;
      let ticked = T0;
      let grants: { token: string; expires: number }[] = [];
      const seen = { accepted: 0, late: 0, wouldRevive: 0, reopened: 0 };
      for (let step = 0; step < 400; step++) {
        const dt = int(0, Math.min(900, ticked + M - t));
        t += dt;
        const p = next();
        if (p < 0.08) offset += int(-4_000, 1_500);
        else if (p < 0.1) offset += int(-30_000, 5_000);
        await w.setClock(t + offset);
        if (next() < 0.5 || t - ticked >= M - 200) {
          await w.tick(t - ticked);
          ticked = t;
        }
        if (grants.length < 4) {
          const life = int(9_000, 25_000);
          grants.push({ token: grant("a", 1, { issued: t, life }), expires: t + life });
        }
        const g = grants[int(0, grants.length - 1)];
        const result = await enter(a, g.token);
        if (result === "entered 1") {
          seen.accepted++;
          if (t >= g.expires) seen.late++;
        } else if (t >= g.expires && (await withoutMargin(g.expires))) seen.wouldRevive++;
        grants = grants.filter((x) => t < x.expires + 8_000);
        // A clock that is lost for good: a person mends it to within S, and reopens.
        if (step % 40 === 39) {
          offset = int(-S, S);
          await w.setClock(t + offset);
          await w.reopen();
          ticked = t;
          seen.reopened++;
        }
      }
      expect(seen.reopened).toBe(10);
      check("G2d", `400 random steps, jumps and ticks, seed ${seed}: ${seen.accepted} accepted, ${seen.wouldRevive} expired grants a check without the margin would have revived`, { acceptedLate: seen.late, enoughAccepted: seen.accepted >= 20, enoughDanger: seen.wouldRevive >= 1 }, { acceptedLate: 0, enoughAccepted: true, enoughDanger: true });
    });
  }
});
