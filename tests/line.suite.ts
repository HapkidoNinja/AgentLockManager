import { describe, expect, it } from "vitest";
import { CoordinationEngine } from "../src/core/engine";
import { verifyStore } from "../src/core/invariants";
import { slackMessage } from "../src/core/slack";
import type { Store } from "../src/core/store";
import type { BatchClaimResult, ClaimResult, LeaseMode, WaitNotice, WaitReply, WaitView } from "../src/core/types";
import { WAIT_LIMITS } from "../src/core/waiting";

/**
 * The line as people and agents see it (docs/issues/014, docs/design.md "How long a wait may take"): each wait's place, what
 * is in its way, for whom a free resource is kept, and the estimate. That the places follow the rules of the queue, also in
 * random runs, is in queue.suite.ts, which has the rules written out.
 *
 * Run over every Store implementation. `withStore` gives each call a store of its own. `runs`: how many random runs.
 */
export function lineSuite(withStore: <T>(fn: (store: Store) => T) => Promise<T>, runs: number): void {
  const SEC = 1_000;
  const MIN = 60 * SEC;
  const HOUR = 60 * MIN;
  const T0 = 1_700_000_000_000;
  type Reply = ClaimResult | BatchClaimResult;
  type Recorded = Extract<WaitReply, { id: string }>;

  function world(store: Store) {
    const clock = { now: T0 };
    const faults: unknown[] = [];
    let [ids, n] = [0, 0];
    const engine = new CoordinationEngine(store, () => clock.now, () => `id${String(++ids).padStart(6, "0")}`, { heartbeatIntervalMs: MIN, staleFactor: 3, defaultTtlMs: 48 * HOUR, onWaitFault: (e) => faults.push(e) });
    const w = {
      store, clock, faults, engine,
      agent: (name: string) => engine.registerAgent(name).id,
      ask(agentId: string, keys: string | string[], more: { mode?: LeaseMode; wait?: boolean; etaMs?: number; pingAfterMs?: number } = {}): Reply {
        const { wait = true, pingAfterMs, ...rest } = more;
        const [req, list] = [{ agentId, nonce: `n${++n}`, ...rest, ...(wait ? { wait: { pingAfterMs } } : {}) }, [keys].flat()];
        const r = list.length === 1 ? engine.claim({ ...req, key: list[0] }) : engine.claimBatch({ ...req, keys: list });
        engine.expireStale(); // as the Durable Object does after every commit
        return r;
      },
      /** `eta`: how much longer it says that it needs. */
      hold(agentId: string, keys: string | string[], eta?: number, mode: LeaseMode = "exclusive") {
        const r = w.ask(agentId, keys, { mode, wait: false, etaMs: eta });
        if (r.status !== "granted") throw new Error(`${keys} for ${agentId}: ${JSON.stringify(r)}`);
      },
      /** Asks, is refused, and gets the same place and estimate as everyone sees in the state. */
      wait(agentId: string, keys: string | string[], mode: LeaseMode = "exclusive"): Recorded {
        const r = w.ask(agentId, keys, { mode });
        if (r.status !== "conflict" || !r.wait || !("id" in r.wait)) throw new Error(`${keys} for ${agentId}: ${JSON.stringify(r)}`);
        const { id, place, estimate } = r.wait;
        const seen = w.seen(agentId);
        expect(seen.id).toBe(id);
        expect(place).toBe(seen.place);
        const at = estimate && "inMs" in estimate ? { at: clock.now + estimate.inMs, ...(estimate.notBefore ? { notBefore: true } : {}) } : estimate;
        const { goodUntil: _, ...shown } = (seen.estimate ?? {}) as { goodUntil?: number };
        expect(at).toEqual(shown);
        return r.wait;
      },
      release(agentId: string) {
        for (const l of store.leasesForAgent(agentId)) engine.release(agentId, l.id);
        engine.expireStale();
      },
      /** The newest wait of this agent, as the state has it. */
      seen: (agentId: string): WaitView => engine.state().waits.filter((x) => x.agentId === agentId).at(-1)!,
      estimate: (agentId: string) => w.seen(agentId).estimate,
      /** Which free keys are kept, for whom, and for how long from now. */
      kept: () => (engine.state().kept ?? []).map((k) => [k.key, k.agentId, k.until - clock.now]),
      /** Lets time pass while these agents keep asking, once a minute. */
      pass(ms: number, ...asks: [agentId: string, keys: string | string[]][]) {
        for (const end = clock.now + ms; clock.now < end; ) {
          clock.now = Math.min(end, clock.now + MIN);
          engine.expireStale();
          for (const [agentId, keys] of asks) expect(w.ask(agentId, keys).status).toBe("conflict");
        }
      },
    };
    return w;
  }
  type World = ReturnType<typeof world>;

  /** `aa` < `path:...` < `kk` < `yy` < `zz` in the acquisition order. Nothing that shows the line may have failed on the way. */
  const test = (name: string, fn: (w: World, ...agents: string[]) => void) =>
    it(name, () => withStore((store) => {
      const w = world(store);
      for (const [key, rank] of [["aa", -10], ["kk", 10], ["yy", 20], ["zz", 30]] as const) w.engine.defineResource({ key, rank });
      fn(w, ...["a", "b", "c", "d", "e"].map(w.agent));
      expect(w.faults).toEqual([]);
      expect(verifyStore(store, w.clock.now)).toMatchObject({ ok: true, violations: [] });
    }));
  const at = (ms: number, more: object = {}) => ({ at: T0 + ms, ...more });
  const notBefore = (ms: number, more: object = {}) => at(ms, { notBefore: true, ...more });
  const unknown = (why: string) => ({ unknown: why });

  describe("with nobody ahead", () => {
    test("one holder: when it says that it is done", (w, a, b) => {
      w.hold(a, "zz", 12 * MIN);
      w.wait(b, "zz");
      expect(w.seen(b)).toMatchObject({ place: 1, estimate: at(12 * MIN), blockedBy: [{ agentId: a, key: "zz" }], freshUntil: T0 + WAIT_LIMITS.freshMs });
      for (const none of ["next", "behind", "noPlace"]) expect(w.seen(b)).not.toHaveProperty(none);
      w.engine.heartbeat(a, { etaMs: 20 * MIN }); // it changes its mind
      expect(w.estimate(b)).toEqual(at(20 * MIN));
    });

    test("several holders: the last of them, and the page may believe it only until the first is late", (w, a, b, c) => {
      w.hold(a, "zz", 12 * MIN, "shared");
      w.hold(b, "zz", 5 * MIN, "shared");
      w.wait(c, "zz");
      expect(w.estimate(c)).toEqual(at(12 * MIN, { goodUntil: T0 + 5 * MIN }));
      w.release(b);
      expect(w.estimate(c)).toEqual(at(12 * MIN));
    });

    test("not known if a holder gave no finish time, also if another did", (w, a, b, c) => {
      w.hold(a, "zz", 12 * MIN, "shared");
      w.hold(b, "zz", undefined, "shared");
      w.wait(c, "zz");
      expect(w.estimate(c)).toEqual(unknown("no_finish_time"));
      w.release(b);
      expect(w.estimate(c)).toEqual(at(12 * MIN));
    });

    test("not known once a holder is overdue, which frees nothing", (w, a, b, c) => {
      w.hold(a, "zz", MIN, "shared");
      w.hold(b, "zz", undefined, "shared");
      w.wait(c, "zz");
      w.clock.now += MIN;
      w.release(b);
      w.wait(c, "zz");
      expect(w.estimate(c)).toEqual(at(MIN)); // it is due now, not overdue
      w.clock.now += 1;
      w.wait(c, "zz");
      expect(w.estimate(c)).toEqual(unknown("overdue"));
      expect(w.engine.state()).not.toHaveProperty("kept");
      expect(w.store.allLeases().map((l) => l.agentId)).toEqual([a]);
    });

    test("overdue is the reason that is given if it is one of two", (w, a, b, c) => {
      w.hold(a, "zz", MIN, "shared");
      w.hold(b, "zz", undefined, "shared");
      w.clock.now += 2 * MIN;
      w.wait(c, "zz");
      expect(w.estimate(c)).toEqual(unknown("overdue"));
    });

    test("a batch, a directory or a glob can be passed, so it is served at the earliest then", (w, a, b, c, d) => {
      w.hold(a, "path:src/a.ts", 5 * MIN);
      w.hold(a, "zz", 12 * MIN);
      w.engine.heartbeat(a, { etaMs: 12 * MIN });
      w.wait(b, ["path:src/a.ts", "yy", "zz"]);
      expect(w.estimate(b)).toEqual(notBefore(12 * MIN));
      expect(w.seen(b)).toMatchObject({ place: 1, blockedBy: [{ key: "path:src/a.ts" }, { key: "zz" }] });
      w.engine.withdrawWait(b, w.seen(b).id);
      w.wait(c, "path:src/");
      expect(w.estimate(c)).toEqual(notBefore(12 * MIN));
      w.engine.withdrawWait(c, w.seen(c).id);
      w.wait(d, "path:src/*.ts");
      expect(w.estimate(d)).toEqual(notBefore(12 * MIN));
    });

    test("not of a finish time that is no date, as clients could once store", (w, a, b) => {
      w.hold(a, "zz", MIN);
      w.store.putLease({ ...w.store.leasesForAgent(a)[0], etaAt: 1e300 });
      w.wait(b, "zz");
      expect(w.estimate(b)).toEqual(unknown("no_finish_time"));
    });
  });

  describe("with others ahead", () => {
    test("the place counts them, and the estimate is only the earliest", (w, a, b, c, d) => {
      w.hold(a, "zz", 12 * MIN);
      const first = w.wait(b, "zz");
      w.clock.now += SEC;
      expect(w.wait(c, "zz")).toMatchObject({ place: 2, estimate: { inMs: 12 * MIN - SEC, notBefore: true } });
      w.clock.now += SEC;
      w.wait(d, "zz");
      expect(w.engine.state().waits.map((x) => [x.agentId, x.place, x.behind, x.estimate])).toEqual([
        [b, 1, undefined, at(12 * MIN)], [c, 2, first.id, notBefore(12 * MIN)], [d, 3, first.id, notBefore(12 * MIN)],
      ]);
    });

    test("not known when nobody holds anything: those ahead do not say how long they need", (w, a, b, c) => {
      w.hold(a, "zz", 12 * MIN);
      w.wait(b, "zz");
      w.clock.now += SEC;
      w.wait(c, "zz");
      w.release(a);
      expect(w.seen(b)).toMatchObject({ next: true, place: 1, blockedBy: [] });
      expect(w.seen(b)).not.toHaveProperty("estimate"); // it only has to ask
      expect(w.seen(c)).toMatchObject({ place: 2, blockedBy: [], estimate: unknown("others_first") });
      expect(w.seen(c)).not.toHaveProperty("next");
      w.wait(c, "zz");
      expect(w.ask(b, "zz", { etaMs: 3 * MIN }).status).toBe("granted"); // now it holds, and says
      expect(w.estimate(c)).toEqual(at(3 * MIN + SEC));
    });

    test("counts the leases that those ahead wait for, however far", (w, a, b, c, d, e) => {
      w.hold(a, "zz", 30 * MIN);
      w.hold(b, "path:src/a.ts", 5 * MIN);
      w.wait(c, ["path:src/a.ts", "zz"]);
      w.pass(10 * MIN, [c, ["path:src/a.ts", "zz"]]);
      w.engine.heartbeat(b, { etaMs: 5 * MIN });
      w.wait(d, "path:src/a.ts"); // behind c, which waits for zz too: for twenty minutes more at most
      expect(w.estimate(d)).toEqual(notBefore(30 * MIN, { goodUntil: T0 + 15 * MIN }));
      w.wait(e, "path:src/a.ts"); // and e only behind both
      expect(w.seen(e)).toMatchObject({ place: 3, estimate: notBefore(30 * MIN, { goodUntil: T0 + 15 * MIN }) });
      w.engine.heartbeat(a, { etaMs: 2 * HOUR });
      expect(w.estimate(e)).toEqual(notBefore(30 * MIN, { goodUntil: T0 + 15 * MIN }));
    });

    test("only the earliest, too, while an older large wait keeps nothing: it goes first again once it is its turn", (w, a, b, c, d) => {
      w.hold(a, "path:src/", 12 * MIN);
      w.wait(b, ["path:src/a.ts", "path:src/b.ts"]);
      w.store.putWait({ ...w.store.listWaits()[0], since: T0 - 40 * MIN });
      w.wait(c, "path:src/b.ts");
      w.wait(d, "path:src/c.ts");
      expect(w.seen(c)).toMatchObject({ place: 1, estimate: notBefore(12 * MIN) });
      expect(w.seen(d)).toMatchObject({ place: 1, estimate: at(12 * MIN) }); // nobody else wants that one
      w.release(a);
      expect(w.ask(c, "path:src/b.ts")).toMatchObject({ status: "conflict", ahead: [{ agentId: b, next: true }] });
      expect(w.ask(d, "path:src/c.ts").status).toBe("granted");
    });

    test("only the earliest, too, while an older wait for the same has no place because of what its agent holds", (w, a, b, c) => {
      w.hold(a, "yy", 10 * MIN);
      w.wait(b, "yy");
      w.hold(b, "zz", 5 * MIN);
      w.clock.now += SEC;
      expect(w.wait(c, "yy")).toMatchObject({ place: 1, estimate: { inMs: 10 * MIN - SEC, notBefore: true } });
      expect([w.seen(b).noPlace, w.estimate(c)]).toEqual(["refused", notBefore(10 * MIN)]);
      w.release(b);
      w.wait(b, "yy");
      expect([w.seen(b), w.seen(c)]).toMatchObject([{ place: 1, estimate: at(10 * MIN) }, { place: 2, estimate: notBefore(10 * MIN) }]);
      w.release(a); // every holder was punctual, and c is not served
      expect(w.ask(c, "yy")).toMatchObject({ status: "conflict", ahead: [{ agentId: b, next: true }] });
      expect(w.ask(b, "yy").status).toBe("granted");
    });

    test("only the earliest, too, while an older wait for the same has no place because its agent is quiet", (w, a, b, c, d, e) => {
      w.hold(a, "path:src/", HOUR);
      w.wait(b, ["path:src/a.ts", "path:src/b.ts"]);
      w.wait(c, "path:src/c.ts", "shared");
      w.pass(2 * MIN, [d, "path:src/b.ts"], [e, "path:src/c.ts"]);
      expect([w.seen(b).noPlace, w.seen(c).noPlace]).toEqual(["quiet", "quiet"]);
      expect(w.wait(d, "path:src/b.ts")).toMatchObject({ place: 1, estimate: { notBefore: true } });
      expect(w.wait(e, "path:src/c.ts")).toMatchObject({ place: 1, estimate: { notBefore: true } });
      w.engine.withdrawWait(b, w.seen(b).id); // now it cannot come back to its place
      expect(w.wait(d, "path:src/b.ts").estimate).not.toHaveProperty("notBefore");
      expect(w.wait(e, "path:src/c.ts")).toMatchObject({ estimate: { notBefore: true } });
      w.pass(5 * MIN, [d, "path:src/b.ts"], [e, "path:src/c.ts"]); // nor can c, whose wait has lapsed
      expect(w.wait(e, "path:src/c.ts").estimate).not.toHaveProperty("notBefore");
    });

    test("but not because of a wait without a place that is no rival: newer, shared like it, its own, or for something else", (w, a, b, c, d, e) => {
      for (const key of ["path:src/", "yy", "zz"]) w.hold(a, key, HOUR);
      w.wait(b, "path:src/a.ts", "shared");
      w.wait(c, "path:src/c.ts", "shared");
      w.wait(d, "yy");
      w.clock.now += SEC;
      w.wait(e, "yy");
      w.clock.now += 2 * MIN;
      for (const quiet of [b, c, d, e]) expect(w.seen(quiet).noPlace).toBe("quiet");
      for (const [agentId, key, mode] of [[d, "yy", "exclusive"], [d, "path:src/a.ts", "shared"], [c, "path:src/c.ts", "exclusive"], [d, "zz", "exclusive"]] as const) {
        const { place, estimate } = w.wait(agentId, key, mode);
        expect([key, place, estimate]).toEqual([key, 1, { inMs: 58 * MIN - SEC }]);
      }
    });

    test("a lease that only one ahead waits for makes it not known, too", (w, a, b, c, d) => {
      w.hold(a, "zz");
      w.hold(b, "kk", 5 * MIN);
      w.wait(c, ["kk", "zz"]);
      w.wait(d, "kk");
      expect(w.estimate(d)).toEqual(unknown("no_finish_time"));
      w.engine.heartbeat(a, { etaMs: MIN });
      w.clock.now += MIN + 1;
      expect(w.estimate(d)).toEqual(unknown("overdue"));
    });

    test("a large wait ahead tells nothing of when, until it is ten minutes old: it can be passed", (w, a, b, c) => {
      w.hold(a, "zz", 25 * MIN);
      const batch: [string, string[]] = [b, ["path:src/", "zz"]];
      w.wait(...batch);
      w.pass(10 * MIN, batch);
      w.wait(c, "path:src/a.ts");
      expect(w.seen(c)).toMatchObject({ place: 2, blockedBy: [], estimate: notBefore(25 * MIN) });
      w.engine.heartbeat(a, { etaMs: HOUR });
      expect(w.estimate(c)).toEqual(notBefore(30 * MIN)); // from then on b keeps nothing
      w.pass(20 * MIN, batch);
      expect(w.ask(c, "path:src/a.ts").status).toBe("granted");
    });

    test("each only counts who is directly ahead, and the estimate goes through all of them", (w, a, b, c, d) => {
      w.hold(a, "zz", HOUR);
      const [one, two]: [string, string[]][] = [[b, ["yy", "zz"]], [c, ["kk", "yy"]]];
      w.wait(...one);
      w.pass(10 * MIN, one);
      w.wait(...two);
      w.wait(d, "yy");
      expect(w.seen(c)).toMatchObject({ place: 2, behind: w.seen(b).id, blockedBy: [], estimate: notBefore(30 * MIN) });
      expect(w.seen(d)).toMatchObject({ place: 3, behind: w.seen(b).id, blockedBy: [], estimate: notBefore(30 * MIN) });
    });

    test("shared waits that have their turn together have the same place", (w, a, b, c, d, e) => {
      w.hold(a, "zz", 12 * MIN);
      for (const [agentId, mode] of [[b, "shared"], [c, "shared"], [d, "exclusive"], [e, "shared"]] as const) {
        w.wait(agentId, "zz", mode);
        w.clock.now += SEC;
      }
      const line = () => w.engine.state().waits.map((x) => [x.agentId, x.next ? "next" : x.place, x.estimate]);
      // The place of e counts only d. The order is that of the list.
      expect(line()).toEqual([[b, 1, at(12 * MIN)], [c, 1, at(12 * MIN)], [d, 3, notBefore(12 * MIN)], [e, 2, notBefore(12 * MIN)]]);
      w.release(a);
      expect(line()).toEqual([[b, "next", undefined], [c, "next", undefined], [d, 3, unknown("others_first")], [e, 2, unknown("others_first")]]);
      expect(w.ask(c, "zz", { mode: "shared", etaMs: 5 * MIN }).status).toBe("granted");
      expect(line()).toEqual([[b, "next", undefined], [d, 2, notBefore(5 * MIN + 4 * SEC)], [e, 2, notBefore(5 * MIN + 4 * SEC)]]);
    });
  });

  describe("without a place", () => {
    test("an agent that stopped asking: the others go first, until it asks again", (w, a, b, c) => {
      w.hold(a, "zz", HOUR);
      w.wait(b, "zz");
      w.clock.now += SEC;
      w.wait(c, "zz");
      w.pass(2 * MIN - SEC, [c, "zz"]);
      expect(w.seen(b)).toMatchObject({ noPlace: "quiet", askedAt: T0, blockedBy: [{ agentId: a }] });
      for (const none of ["place", "next", "behind", "estimate"]) expect(w.seen(b)).not.toHaveProperty(none);
      expect(w.seen(c)).toMatchObject({ place: 1, estimate: at(HOUR) });
      w.wait(b, "zz");
      expect(w.seen(b)).toMatchObject({ place: 1, estimate: at(HOUR) });
      expect(w.seen(c)).toMatchObject({ place: 2, behind: w.seen(b).id, estimate: notBefore(HOUR) });
    });

    test("an agent that would be refused for another reason, for as long as that lasts", (w, a, b, c) => {
      w.hold(a, "yy", HOUR);
      w.wait(b, "yy");
      w.hold(b, "zz");
      expect(w.seen(b)).toMatchObject({ noPlace: "refused" });
      expect(w.seen(b)).not.toHaveProperty("estimate");
      w.release(b);
      expect(w.seen(b)).toMatchObject({ place: 1, estimate: at(HOUR) });
      w.engine.escalate({ agentId: c, reason: "push", nonce: "e" });
      expect(w.seen(b)).toMatchObject({ noPlace: "refused" });
    });

    test("an agent that has got a part of its batch: its next claim is for the rest, and is not refused for that", (w, a, b) => {
      w.hold(a, "kk");
      w.hold(a, "zz");
      const batch: [string, string[]] = [b, ["kk", "zz"]];
      w.wait(...batch);
      w.pass(4 * MIN, batch);
      const [kk] = w.store.leasesForAgent(a);
      expect(w.engine.takeover({ agentId: b, leaseId: kk.id, probeConfirmedFree: true, nonce: "t" }).status).toBe("granted");
      expect(w.seen(b)).toMatchObject({ keys: ["kk", "zz"], noPlace: "refused" });
      expect(w.ask(...batch)).toMatchObject({ status: "conflict", wait: { id: w.seen(b).id, place: 1 } });
      expect(w.seen(b)).toMatchObject({ key: "zz", place: 1 });
    });
  });

  describe("what is kept", () => {
    test("a free resource, for the first in line, until two minutes after it last asked", (w, a, b, c) => {
      w.hold(a, "zz");
      w.wait(b, "zz");
      w.clock.now += 30 * SEC;
      w.wait(c, "zz");
      expect(w.kept()).toEqual([]); // it is held
      w.release(a);
      expect(w.kept()).toEqual([["zz", b, 90 * SEC]]);
      w.clock.now += 90 * SEC;
      expect(w.kept()).toEqual([["zz", c, 30 * SEC]]); // b did not ask, and c goes first
      w.clock.now += 30 * SEC;
      expect(w.kept()).toEqual([]);
      expect(w.engine.state()).not.toHaveProperty("kept");
    });

    test("every free key of a batch, defined or not, and what overlaps it, but only for as long as it keeps them", (w, a, b) => {
      w.engine.defineResource({ key: "path:src/", rank: 0 });
      const batch: [string, string[]] = [b, ["path:src/a.ts", "yy", "zz"]];
      w.hold(a, "zz", HOUR);
      w.wait(...batch);
      expect(w.kept()).toEqual([]); // not in the first ten minutes
      w.pass(10 * MIN, batch);
      expect(w.kept().sort()).toEqual([["path:src/", b, 2 * MIN], ["path:src/a.ts", b, 2 * MIN], ["yy", b, 2 * MIN]]);
      w.pass(19 * MIN, batch);
      expect(w.kept().map(([, , ms]) => ms)).toEqual([MIN, MIN, MIN]); // thirty minutes are over then
      w.pass(MIN, batch);
      expect(w.kept()).toEqual([]);
      w.release(a);
      expect(w.kept().map(([key]) => key).sort()).toEqual(["path:src/", "path:src/a.ts", "yy", "zz"]); // it is its turn
    });

    test("says in which mode, and whether others can share it: if nobody that keeps it wants it exclusively", (w, a, b, c, d) => {
      const shown = () => (w.engine.state().kept ?? []).map(({ waitId: _, until: __, ...k }) => k);
      const nobody = (r: Reply) => expect(r).toMatchObject({ status: "conflict", holders: [] });
      const free = () => { w.hold(a, "zz"); w.wait(b, "zz", "shared"); w.release(a); };
      free();
      expect(shown()).toEqual([{ key: "zz", agentId: b, mode: "shared", shareable: true }]);
      nobody(w.ask(c, "zz", { wait: false }));
      expect(w.ask(c, "zz", { wait: false, mode: "shared" }).status).toBe("granted");
      expect(shown()).toEqual([]);
      w.release(c);
      w.ask(d, "zz"); // it waits for all of it, behind b
      expect(shown()).toEqual([{ key: "zz", agentId: b, mode: "shared" }]);
      nobody(w.ask(c, "zz", { wait: false, mode: "shared" }));
      expect(w.ask(b, "zz", { mode: "shared" }).status).toBe("granted");
      w.release(b);
      expect(shown()).toEqual([{ key: "zz", agentId: d, mode: "exclusive" }]);
      nobody(w.ask(c, "zz", { wait: false, mode: "shared" }));
    });

    test("does not say that others can share what is defined for one holder only", (w, a, b, c) => {
      w.engine.defineResource({ key: "path:src/", rank: 0, modes: ["exclusive"] });
      w.hold(a, "path:src/");
      w.wait(b, "path:src/a.ts", "shared");
      w.release(a);
      expect(w.engine.state().kept!.map((k) => [k.key, k.shareable])).toEqual([["path:src/", undefined], ["path:src/a.ts", true]]);
      expect(w.ask(c, "path:src/", { wait: false, mode: "shared" }).status).toBe("mode_not_allowed");
      expect(w.ask(c, "path:src/a.ts", { wait: false, mode: "shared" }).status).toBe("granted");
    });

    test("before its turn, not from an agent that holds something later in the order", (w, a, b, c, d) => {
      const batch: [string, string[]] = [b, ["aa", "yy"]];
      w.hold(a, "aa", HOUR);
      w.wait(...batch);
      w.pass(10 * MIN, batch);
      expect(w.kept()).toEqual([["yy", b, 2 * MIN]]);
      expect(w.seen(b)).not.toHaveProperty("next"); // which is how one can tell
      w.hold(d, "kk");
      expect(w.ask(c, "yy", { wait: false })).toMatchObject({ status: "conflict", holders: [] });
      expect(w.ask(d, "yy", { wait: false }).status).toBe("granted");
    });

    test("is what others are refused, and for whom", (w, a, b, c) => {
      w.hold(a, "path:src/", HOUR);
      w.wait(b, "path:src/a.ts");
      w.release(a);
      expect(w.kept()).toEqual([["path:src/a.ts", b, 2 * MIN]]);
      expect(w.ask(c, "path:src/a.ts", { wait: false })).toMatchObject({ status: "conflict", holders: [], ahead: [{ agentId: b, expiresInMs: 2 * MIN }] });
      w.hold(c, "path:src/b.ts");
    });
  });

  describe("with the queue off", () => {
    test("nobody has a place and nothing is kept, and the estimate is the earliest: whoever claims first gets it", (w, a, b, c) => {
      w.engine.updateSettings({ waitQueue: "off" });
      w.hold(a, "zz", 12 * MIN);
      expect(w.wait(b, "zz")).toMatchObject({ estimate: { inMs: 12 * MIN, notBefore: true } });
      w.wait(c, "zz");
      for (const agentId of [b, c]) {
        expect(w.estimate(agentId)).toEqual(notBefore(12 * MIN));
        for (const none of ["place", "noPlace", "next", "behind"]) expect(w.seen(agentId)).not.toHaveProperty(none);
      }
      w.release(a);
      expect(w.kept()).toEqual([]);
      expect(w.seen(b)).not.toHaveProperty("estimate");
      w.engine.updateSettings({ waitQueue: "on" });
      expect(w.kept()).toEqual([["zz", b, 2 * MIN]]);
      expect(w.seen(c)).toMatchObject({ place: 2 });
    });
  });

  describe("a message to a person", () => {
    const PING = 5 * MIN;
    const told = (w: World) => {
      const m = w.engine.takeNotice()!;
      w.engine.settleNotice(m.notice.id, m.notice.kind, { ok: true });
      return m.notice;
    };

    test("says who is next and when the first of those in it may be served, and falls due as before", (w, a, b, c) => {
      w.engine.setNoticeAddress({ kind: "slack", url: "https://hooks.slack.com/services/T0/B0/x" });
      w.hold(a, "zz", 12 * MIN);
      w.ask(b, "zz");
      w.clock.now += SEC;
      w.ask(c, "zz");
      w.pass(PING - 2 * SEC, [b, "zz"], [c, "zz"]);
      expect(w.engine.takeNotice()).toBeUndefined();
      w.clock.now += SEC;
      const notice = told(w);
      expect(notice).toMatchObject({ kind: "ping", waiters: [{ agentId: b }, { agentId: c }], next: { agentId: b, name: "b" }, estimate: at(12 * MIN) });
      w.release(a);
      expect(w.ask(b, "zz").status).toBe("granted");
      const resolved = w.engine.takeNotice();
      if (resolved) for (const none of ["next", "estimate"]) expect(resolved.notice).not.toHaveProperty(none);
    });

    /** Two hold yy. b has waited longest and has no place. c has one, and is why the message is sent. */
    const placeless = (w: World, [a, b, c, d]: string[], after: number, lose: () => void = () => {}) => {
      w.engine.setNoticeAddress({ kind: "slack", url: "https://hooks.slack.com/services/T0/B0/x" });
      w.hold(a, "yy", 20 * MIN, "shared");
      w.hold(d, "yy", 10 * MIN, "shared");
      w.ask(b, "yy");
      w.clock.now += SEC;
      w.ask(c, "yy", { pingAfterMs: after });
      lose();
      w.clock.now += after;
      w.ask(c, "yy", { pingAfterMs: after });
      const notice = told(w);
      expect(notice).toMatchObject({ kind: "ping", waiters: [{ agentId: b }, { agentId: c }], next: { agentId: c } });
      expect(w.seen(c)).toMatchObject({ place: 1, estimate: { at: T0 + 20 * MIN } });
      expect(w.seen(b).estimate).toBeUndefined();
      expect(notice).not.toHaveProperty("estimate"); // that of c is not b's
      expect(text(notice)).toContain("Next in line: c.");
      expect(text(notice)).not.toContain("turn");
      return w.seen(b).noPlace;
    };
    const text = (notice: WaitNotice) => slackMessage(notice).blocks.flatMap((x) => x.elements as { elements?: { text: string }[] }[]).flatMap((x) => x.elements ?? []).map((x) => x.text).join("");

    test("gives no agent the estimate of another, when the one that has waited longest holds something later", (w, ...agents) => {
      expect(placeless(w, agents, MIN, () => w.hold(agents[1], "zz"))).toBe("refused");
    });

    test("gives no agent the estimate of another, when the one that has waited longest has gone quiet", (w, ...agents) => {
      expect(placeless(w, agents, 2 * MIN)).toBe("quiet");
    });

    /** a holds the directory. b has waited longest for src/x.ts and has no place, unless `placed`. The others ask after it, in this order. */
    const directory = (w: World, a: string, b: string, others: [agentId: string, keys: string | string[], mode?: LeaseMode][], { mode = "exclusive", quiet = false, placed = false }: { mode?: LeaseMode; quiet?: boolean; placed?: boolean } = {}) => {
      w.engine.setNoticeAddress({ kind: "slack", url: "https://hooks.slack.com/services/T0/B0/x" });
      w.hold(a, "path:src/", 20 * MIN);
      w.ask(b, "path:src/x.ts", { mode });
      if (!quiet && !placed) w.hold(b, "zz");
      const after = quiet ? WAIT_LIMITS.freshMs : MIN;
      const askAll = () => {
        for (const [agentId, keys, m] of others) {
          w.clock.now += SEC;
          w.ask(agentId, keys, { mode: m, pingAfterMs: after });
        }
      };
      askAll();
      w.clock.now += after;
      if (placed) w.ask(b, "path:src/x.ts", { mode });
      askAll();
      const notice = told(w);
      expect(notice).toMatchObject({ kind: "ping", waiters: [{ agentId: b, key: "path:src/x.ts" }, ...others.map(([agentId]) => ({ agentId }))] });
      expect(w.seen(b).noPlace).toBe(placed ? undefined : quiet ? "quiet" : "refused");
      for (const [agentId] of others) expect(w.seen(agentId).place).toBeGreaterThan(0);
      if (!placed) expect(notice).not.toHaveProperty("estimate");
      return notice;
    };
    const namesNobody = (notice: WaitNotice) => {
      expect(notice).not.toHaveProperty("next");
      expect(text(notice)).not.toContain("Next in line");
    };

    for (const quiet of [false, true]) {
      const why = quiet ? "has gone quiet" : "holds something later";
      test(`names nobody who waits for another file in the same directory, when the first one ${why}`, (w, a, b, c) => {
        namesNobody(directory(w, a, b, [[c, "path:src/y.ts"]], { quiet }));
      });

      test(`names the one that waits for the same file, not an older one for another, when the first one ${why}`, (w, a, b, c, d, e) => {
        const notice = directory(w, a, b, [[c, "path:src/y.ts"], [d, "path:src/x.ts"], [e, "path:src/x.ts"]], { quiet });
        expect(notice.next).toEqual({ agentId: d, name: "d" });
        expect(text(notice)).toContain("Next in line: d.");
      });

      test(`names nobody who would share the same file, when the first one ${why}`, (w, a, b, c) => {
        namesNobody(directory(w, a, b, [[c, "path:src/x.ts", "shared"]], { mode: "shared", quiet }));
      });
    }

    test("names one that waits for the same file exclusively if the first one would share it, and the other way round", (w, a, b, c, d) => {
      expect(directory(w, a, b, [[c, "path:src/x.ts", "shared"], [d, "path:src/x.ts"]], { mode: "shared" }).next).toMatchObject({ agentId: d });
    });

    test("names one whose directory or batch has the file in it", (w, a, b, c, d) => {
      expect(directory(w, a, b, [[c, "path:src/y.ts"], [d, ["path:src/w.ts", "path:src/x.ts"]]]).next).toMatchObject({ agentId: d });
    });

    test("names the first one itself if it has a place, also when others wait for other files", (w, a, b, c, d) => {
      const notice = directory(w, a, b, [[c, "path:src/y.ts"], [d, "path:src/x.ts"]], { placed: true });
      expect(notice).toMatchObject({ next: { agentId: b }, estimate: at(20 * MIN) });
      expect(text(notice)).toContain("Next in line: b.");
    });

    test("names the one ahead that wants the same, not one further ahead that waits for something else", (w, a, b, c, d, e) => {
      w.engine.setNoticeAddress({ kind: "slack", url: "https://hooks.slack.com/services/T0/B0/x" });
      w.hold(a, "path:src/x.ts", 60 * MIN);
      w.hold(e, "path:src/y.ts", 60 * MIN);
      const [forY, both, forX] = [[d, "path:src/y.ts"], [c, ["path:src/y.ts", "path:src/z.ts"]], [b, ["path:src/x.ts", "path:src/z.ts"]]] as [string, string | string[]][];
      w.ask(...forY);
      w.clock.now += SEC;
      w.ask(...both);
      w.pass(WAIT_LIMITS.keepsAllAfterMs, forY, both); // from now on, c keeps z from b as well
      expect(told(w).waiters.map((x) => x.agentId)).toEqual([d, c]);
      w.ask(...forX);
      w.pass(PING, forY, both, forX);
      expect(w.seen(c).behind).toBe(w.seen(d).id);
      expect(w.seen(b).behind).toBe(w.seen(c).id);
      const notice = told(w);
      expect(notice.waiters.map((x) => x.agentId)).toEqual([b]);
      expect(notice.next).toMatchObject({ agentId: c });
      expect(notice.estimate).toEqual(w.estimate(b));
    });

    test("names nobody while the queue is off", (w, a, b) => {
      w.engine.setNoticeAddress({ kind: "slack", url: "https://hooks.slack.com/services/T0/B0/x" });
      w.engine.updateSettings({ waitQueue: "off" });
      w.hold(a, "zz", 12 * MIN);
      w.ask(b, "zz");
      w.pass(PING, [b, "zz"]);
      const notice = told(w);
      for (const none of ["next", "estimate"]) expect(notice).not.toHaveProperty(none);
    });
  });

  describe("a fault in what is only shown", () => {
    /** The steps of it, by their names in the engine. */
    for (const step of ["showLine", "standings", "estimateFor", "isForOneThing", "clashesWith"]) {
      it(`in ${step}, changes no reply but the estimate, and is reported`, () => withStore((store) => {
        const play = (broken: boolean) => {
          let out: unknown;
          try {
            store.transaction(() => {
              const w = world(store);
              w.engine.defineResource({ key: "yy", rank: 1 });
              w.engine.defineResource({ key: "zz", rank: 2 });
              const [a, b, c] = ["a", "b", "c"].map(w.agent);
              if (broken) (w.engine as any)[step] = () => { throw new Error("broken"); };
              const said: unknown[] = [];
              w.hold(a, "zz", MIN);
              said.push(w.ask(b, "zz"), w.ask(c, ["yy", "zz"]), w.engine.expireStale(), w.engine.planAlarm(null));
              w.release(a);
              said.push(w.ask(c, "zz"), w.ask(b, "zz"), w.engine.state().leases, w.engine.state().waits.map((x) => x.id));
              w.clock.now += 49 * HOUR;
              said.push(w.engine.expireStale(), store.readLedger(0, 1_000).map(({ seq: _seq, ...e }) => e));
              expect(w.faults.length > 0).toBe(broken);
              out = JSON.parse(JSON.stringify(said, (k, v) => (k === "estimate" ? undefined : v)));
              throw UNDO;
            });
          } catch (e) {
            if (e !== UNDO) throw e;
          }
          return out;
        };
        const plain = play(false);
        expect(JSON.stringify(plain)).toContain('"place":2');
        expect(play(true)).toEqual(plain);
      }));
    }
    const UNDO = new Error("undo");

    it("lists the waits all the same, without a place", () => withStore((store) => {
      const w = world(store);
      w.engine.defineResource({ key: "zz", rank: 2 });
      const [a, b] = ["a", "b"].map(w.agent);
      w.hold(a, "zz", MIN);
      w.ask(b, "zz");
      (w.engine as any).readLine = () => { throw new Error("broken"); };
      const [seen] = w.engine.state().waits;
      expect(seen).toMatchObject({ agentId: b, key: "zz", blockedBy: [{ agentId: a }] });
      for (const none of ["place", "noPlace", "estimate"]) expect(seen).not.toHaveProperty(none);
    }));
  });

  describe("random agents", () => {
    const randomFrom = (seed: number) => {
      let state = seed * 7919 + 17;
      const random = (k: number) => { state = (state * 1103515245 + 12345) & 0x7fffffff; return (state >> 8) % k; };
      return { random, pick: <T>(list: readonly T[]): T => list[random(list.length)] };
    };
    const POOL = ["aa", "path:src/", "path:src/a.ts", "path:src/b.ts", "path:src/*.ts", "path:docs/x.md", "zz"];
    const defined = (w: World) => { for (const [key, rank] of [["aa", -10], ["zz", 30]] as const) w.engine.defineResource({ key, rank }); };

    /**
     * Agents that hold nothing when they claim, say how long they need, keep to it (or, if not `punctual`, are late at
     * times), and ask every minute until they are served. The `restless` stop asking for a while now and then, or take zz
     * meanwhile if that comes later: then their wait has no place, and they come back to it.
     */
    function walk(store: Store, seed: number, punctual: boolean, restless = false) {
      const { random, pick } = randomFrom(seed);
      const w = world(store);
      defined(w);
      const seen = { early: 0, about: 0, unknown: 0 };
      const agents = Array.from({ length: 6 }, (_, i) => ({ id: w.agent(`w${i}`), want: undefined as { keys: string[]; mode: LeaseMode } | undefined, until: 0, away: false, next: T0 + random(120) * SEC, notBefore: 0, about: undefined as number | undefined }));
      for (const end = T0 + 2 * HOUR; w.clock.now < end; ) {
        const x = agents.reduce((p, q) => (q.next < p.next ? q : p));
        w.clock.now = Math.max(w.clock.now, x.next);
        w.engine.expireStale();
        if (x.until) {
          w.release(x.id);
          Object.assign(x, { until: 0, next: w.clock.now + random(4 * 60) * SEC });
          continue;
        }
        if (x.away) {
          w.release(x.id);
          x.away = false;
        }
        if (!x.want) {
          const keys = [...new Set(Array.from({ length: pick([1, 1, 1, 2, 3]) }, () => pick(POOL)))].filter((k, _, all) => !/^path:src/.test(k) || all.find((o) => /^path:src/.test(o)) === k);
          Object.assign(x, { want: { keys, mode: pick(["exclusive", "exclusive", "shared"] as const) }, notBefore: 0, about: undefined });
        }
        const need = (1 + random(40)) * MIN;
        const r = w.ask(x.id, x.want!.keys, { mode: x.want!.mode, etaMs: need });
        if (r.status === "granted") {
          if (!restless) expect(w.clock.now, `${x.want!.keys}, seed ${seed}`).toBeGreaterThanOrEqual(x.notBefore); // it can be, if one ahead is away
          Object.assign(x, { want: undefined, until: 1, next: w.clock.now + need + (punctual || random(3) > 0 ? 0 : random(20) * MIN) });
          continue;
        }
        if (r.status !== "conflict" || !r.wait || !("id" in r.wait)) throw new Error(JSON.stringify(r));
        // If all are punctual, "expected about" comes true: whoever reads it is served at its first ask after that.
        if (punctual && x.about !== undefined) expect(w.clock.now, `${x.want!.keys}, seed ${seed}`).toBeLessThanOrEqual(x.about);
        const e = r.wait.estimate!;
        if (random(4) === 0) { // everyone sees the same as the agent that asked
          const { place, estimate = {} } = w.seen(x.id);
          const { goodUntil: _, ...shown } = estimate as { goodUntil?: number };
          expect([r.wait.place, "inMs" in e ? { at: w.clock.now + e.inMs, ...(e.notBefore ? { notBefore: true } : {}) } : e]).toEqual([place, shown]);
        }
        if ("unknown" in e) seen.unknown++;
        else {
          seen[e.notBefore ? "early" : "about"]++;
          x.notBefore = Math.max(x.notBefore, w.clock.now + e.inMs);
          x.about = e.notBefore ? undefined : w.clock.now + e.inMs;
        }
        x.next = w.clock.now + MIN;
        if (!restless || random(4) > 0) continue;
        const most = (3 + random(5)) * MIN;
        if (random(2) > 0 && !x.want!.keys.includes("zz") && w.ask(x.id, "zz", { wait: false, etaMs: most }).status !== "granted") continue;
        Object.assign(x, { away: true, about: undefined, next: w.clock.now + most });
      }
      expect(w.faults).toEqual([]);
      return seen;
    }

    for (const punctual of [true, false]) {
      it(`are never served before the estimate, if holders ${punctual ? "are punctual, and by the time that is expected" : "need at least the time that they gave"}`, async () => {
        const total = { early: 0, about: 0, unknown: 0 };
        for (let seed = 1; seed <= runs; seed++) {
          const seen = await withStore((store) => walk(store, seed, punctual));
          for (const k of ["early", "about", "unknown"] as const) total[k] += seen[k];
        }
        for (const k of ["early", "about", "unknown"] as const) expect(total[k], k).toBeGreaterThan(5);
      }, 60_000);
    }

    it("are served by the time that is expected, also if others stop asking or take something else, and come back to their place", async () => {
      const total = { early: 0, about: 0, unknown: 0 };
      for (let seed = 1; seed <= runs * 2; seed++) {
        const seen = await withStore((store) => walk(store, seed, true, true));
        for (const k of ["early", "about", "unknown"] as const) total[k] += seen[k];
      }
      for (const k of ["early", "about", "unknown"] as const) expect(total[k], k).toBeGreaterThan(5);
    }, 60_000);

    it("get the same replies with and without finish times, apart from the times themselves", async () => {
      const play = (store: Store, seed: number, estimates: boolean) => {
        const { random, pick } = randomFrom(seed);
        const w = world(store);
        defined(w);
        const agents = ["a", "b", "c", "d", "e"].map(w.agent);
        const said: unknown[] = [];
        for (let i = 0; i < 250; i++) {
          w.clock.now += random(20) * SEC;
          const [agentId, op, etaMs, keys, mode] = [pick(agents), random(12), (1 + random(30)) * MIN, [pick(POOL), pick(POOL)], pick<LeaseMode>(["exclusive", "exclusive", "shared"])];
          const eta = estimates ? { etaMs } : {};
          if (op < 6) said.push(w.ask(agentId, keys[0], { mode, wait: random(5) > 0, ...eta }));
          else if (op < 9) said.push(w.ask(agentId, keys, { mode, ...eta }));
          else if (op === 9) said.push(w.engine.heartbeat(agentId, eta));
          else if (op === 10) said.push(w.release(agentId));
          else {
            const [lease] = w.store.allLeases().sort((p, q) => p.fencingToken - q.fencingToken);
            if (lease) said.push(w.engine.takeover({ agentId, leaseId: lease.id, probeConfirmedFree: true, nonce: `t${i}` }));
          }
          if (i % 100 === 99) said.push(w.engine.updateSettings({ waitQueue: i === 99 ? "off" : "on" }));
          said.push(w.engine.state(), w.engine.planAlarm(null));
        }
        said.push(w.engine.ledger(0, 5_000));
        expect(w.faults).toEqual([]);
        return said;
      };
      const without = (v: unknown) => JSON.parse(JSON.stringify(v, (k, x) => (k === "etaAt" || k === "etaInMs" || k === "estimate" ? undefined : x)));
      for (let seed = 1; seed <= Math.max(2, runs / 4); seed++) {
        const [plain, estimated] = [await withStore((s) => play(s, seed, false)), await withStore((s) => play(s, seed, true))];
        expect(without(estimated)).toEqual(without(plain));
        for (const some of ['"inMs"', '"notBefore"', '"overdue"', '"kept"', '"behind"', '"ahead"', '"granted"']) expect(JSON.stringify(estimated), some).toContain(some);
        expect(JSON.stringify(plain)).not.toContain('"inMs"');
      }
    }, 60_000);
  });
}
