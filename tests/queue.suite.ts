import { describe, expect, it } from "vitest";
import { CoordinationEngine } from "../src/core/engine";
import { verifyStore } from "../src/core/invariants";
import { parsePathKey, pathsOverlap, subtreeBefore } from "../src/core/paths";
import type { Store } from "../src/core/store";
import type { BatchClaimResult, ClaimResult, Lease, LeaseMode, WaitView } from "../src/core/types";
import { DEFAULT_WAIT_QUEUE, WAIT_LIMITS } from "../src/core/waiting";

/**
 * The fair wait queue (docs/issues/013, docs/design.md "The queue"). R1 to R5 are its rules there.
 *
 * Four parts: each rule by itself, small scripts in every order, random agents that follow the engine's replies, and the
 * setting. Two checks run in the second and the third part, and neither uses the engine's own queue code:
 *  - `ring` follows who waits for whom from claim to claim, by what the engine answers.
 *  - `rules` is R1 to R5 written out as docs/design.md has them, and says what the answer should have been.
 *
 * Run over every Store implementation. `withStore` gives each call a store of its own. `runs`: how many random agents' runs,
 * how many random scripts, and how many states of one script are looked at. Without `states`, all of them.
 */
export function queueSuite(withStore: <T>(fn: (store: Store) => T) => Promise<T>, runs: { walks: number; scripts: number; states?: number }): void {
  const SEC = 1_000;
  const MIN = 60 * SEC;
  const HOUR = 60 * MIN;
  const T0 = 1_700_000_000_000;

  interface Want {
    keys: string[];
    mode: LeaseMode;
  }
  type Asked = Want & { agentId: string };
  type Reply = ClaimResult | BatchClaimResult;

  // ----- A world: one engine, a clock, and the two checks -----

  function world(store: Store) {
    const clock = { now: T0 };
    const faults: unknown[] = [];
    let ids = 0;
    let n = 0;
    const start = (on = store) =>
      new CoordinationEngine(on, () => clock.now, () => `id${String(++ids).padStart(6, "0")}`, { heartbeatIntervalMs: MIN, staleFactor: 3, defaultTtlMs: 48 * HOUR, onWaitFault: (e) => faults.push(e) });
    const nonce = () => `n${++n}`;
    const w = {
      store, clock, faults, start, nonce,
      engine: start(),
      agent: (name: string) => w.engine.registerAgent(name).id,
      /** One attempt, for one key or several at once. `wait`: it says that it waits. */
      ask(agentId: string, keys: string | string[], more: { mode?: LeaseMode; wait?: boolean; ttlMs?: number } = {}): Reply {
        const { wait = true, ...rest } = more;
        const req = { agentId, nonce: nonce(), ...rest, ...(wait ? { wait: {} } : {}) };
        const list = typeof keys === "string" ? [keys] : keys;
        const r = list.length === 1 ? w.engine.claim({ ...req, key: list[0] }) : w.engine.claimBatch({ ...req, keys: list });
        w.engine.expireStale(); // as the Durable Object does after every commit
        return r;
      },
      hold(agentId: string, keys: string | string[], mode: LeaseMode = "exclusive"): Lease[] {
        const r = w.ask(agentId, keys, { mode, wait: false });
        if (r.status !== "granted") throw new Error(`${keys} for ${agentId}: ${JSON.stringify(r)}`);
        return "lease" in r ? [r.lease] : r.leases;
      },
      release(agentId: string, ...keys: string[]) {
        for (const l of store.leasesForAgent(agentId)) if (keys.length === 0 || keys.includes(l.key)) expect(w.engine.release(agentId, l.id)).toBe(true);
        w.engine.expireStale();
      },
      waits: () => w.engine.state().waits,
      keysOf: (x: { key: string; keys?: string[] }) => x.keys ?? [x.key],
      /** What would happen, without it happening. */
      peek<T>(fn: () => T): T {
        let out: { value: T } | undefined;
        try {
          store.transaction(() => {
            out = { value: fn() };
            throw UNDO;
          });
        } catch (e) {
          if (e !== UNDO) throw e;
        }
        return out!.value;
      },
      events: (...names: string[]) => store.readLedger(0, 100_000).filter((e) => names.includes(e.event)),
    };
    return w;
  }
  type World = ReturnType<typeof world>;
  const UNDO = new Error("undo");

  /** What overlaps, and what comes before what: from the path rules and the ranks, not from the engine. */
  function order(store: Store) {
    const pattern = (key: string) => {
      const p = parsePathKey(key);
      if (!p.ok) throw new Error(key);
      return p.pattern;
    };
    const isPath = (key: string) => key.startsWith("path:");
    const overlap = (a: string, b: string) => a === b || (isPath(a) && isPath(b) && pathsOverlap(pattern(a), pattern(b)));
    const clash = (a: string, am: LeaseMode, b: string, bm: LeaseMode) => (am === "exclusive" || bm === "exclusive") && overlap(a, b);
    const ranked = (key: string) => ({ key, rank: store.getResource(key)?.rank ?? 0 });
    /** Named resources have a rank of their own in these tests, so equal ranks means two paths. */
    const before = (a: { key: string; rank: number }, b: { key: string; rank: number }) =>
      a.key !== b.key && (a.rank !== b.rank ? a.rank < b.rank : subtreeBefore(pattern(a.key).literalPrefix, pattern(b.key).literalPrefix));
    return { overlap, clash, ranked, before };
  }

  /** One file or one named resource, not a batch, a directory or a glob. */
  const oneThing = (keys: string[]) => keys.length === 1 && !/\*|\/$/.test(keys[0]);

  /** The rules as docs/design.md states them, in its words, and slow. */
  function rules(w: World) {
    const { store, clock } = w;
    const { overlap, clash, ranked, before } = order(store);
    const now = clock.now;
    const all = store.allLeases().filter((l) => l.heartbeatAt + l.ttlMs > now);
    const escalation = all.find((l) => l.escalation);
    const leases = all.filter((l) => !l.escalation);
    const held = (agentId: string) => leases.filter((l) => l.agentId === agentId);
    const refusedByEscalation = (agentId: string) => escalation !== undefined && (escalation.escalation!.state === "pending" ? held(agentId).length === 0 : agentId !== escalation.agentId);
    const inOrder = (agentId: string, keys: string[]) => held(agentId).every((h) => keys.every((k) => before(h, ranked(k))));

    interface Counting extends Asked { id: string; since: number; behind: Counting[]; way: string[]; floor: Lease[] }
    /** R2: what it keeps */
    const keeps = (x: Counting): string[] => {
      const age = now - x.since;
      if (x.way.length === 0 || oneThing(x.keys) || (age >= 10 * MIN && age < 30 * MIN)) return x.keys;
      return age < 10 * MIN ? x.way : [];
    };
    /** R3 */
    const wantsToo = (x: Counting, { keys, mode }: Want) => keys.filter((q) => x.keys.some((k) => clash(q, mode, k, x.mode)));
    const kept = (x: Counting, who: Want) => wantsToo(x, who).filter((q) => keeps(x).some((y) => overlap(q, y)));
    const holdsBack = (x: Counting, who: Asked) => kept(x, who).length > 0 && held(who.agentId).every((h) => x.floor.every((l) => before(h, l)));
    /** R2 */
    const leasesOf = (who: Asked) => leases.filter((l) => l.agentId !== who.agentId && who.keys.some((k) => clash(k, who.mode, l.key, l.mode)));
    const behind = (who: Asked, older: Counting[]) => older.filter((x) => x.agentId !== who.agentId && holdsBack(x, who));

    const open = w.waits().map((x) => ({ id: x.id, agentId: x.agentId, keys: w.keysOf(x), mode: x.mode, since: x.since, askedAt: x.askedAt }));
    const counting: Counting[] = [];
    if (w.engine.settings().waitQueue === "on") {
      for (const x of open) {
        const claimable = x.keys.every((k) => k.startsWith("path:") || store.getResource(k)?.modes?.includes(x.mode));
        if (now >= x.askedAt + 2 * MIN || store.getAgent(x.agentId)?.revokedAt !== undefined || !claimable || !inOrder(x.agentId, x.keys) || refusedByEscalation(x.agentId)) continue; // R1
        const b = behind(x, counting);
        counting.push({
          ...x, behind: b,
          way: [...leasesOf(x).map((l) => l.key), ...b.flatMap((y) => keeps(y).filter((k) => kept(y, x).some((q) => overlap(q, k))))],
          floor: [...leasesOf(x), ...b.flatMap((y) => y.floor)],
        });
      }
    }
    return {
      counting, wantsToo, kept, before, held, overlap,
      /** R4 and R5a: what is in the way of a claim that is in order, and that no escalation refuses. */
      of({ agentId, keys, mode }: Asked) {
        const wanted = { agentId, mode, keys: keys.filter((k) => !held(agentId).some((l) => l.key === k)) };
        const place = wanted.keys.length === 0 ? undefined : open.find((x) => x.agentId === agentId && x.mode === mode && wanted.keys.every((k) => x.keys.includes(k)));
        const older = place ? counting.filter((x) => open.findIndex((o) => o.id === x.id) < open.indexOf(place)) : counting;
        return { wanted, place, older, leases: leasesOf(wanted), ahead: behind(wanted, older) };
      },
    };
  }

  /**
   * Looks for agents that wait for each other. `open`: the claims that agents are still asking for. A refused claim leads to
   * the leases in its way and the waits it is behind, a wait to what is in its own way, a lease to all open claims of its
   * holder, and an escalation, while it is pending, to all holders. It asks the engine, and undoes that.
   */
  function ring(w: World, open: Asked[]): string | undefined {
    const waits = w.waits();
    const { clash } = order(w.store);
    const leases = w.store.allLeases().filter((l) => l.heartbeatAt + l.ttlMs > w.clock.now);
    const escalation = leases.find((l) => l.escalation);
    const name = (x: Asked) => `${x.agentId} asks for ${x.keys.join("+")} ${x.mode}`;
    const claimsOf = (agentId: string): Node[] => open.filter((x) => x.agentId === agentId).map((x) => ({ name: name(x), next: () => inTheWay(x) }));
    interface Node { name: string; next: () => Node[] }
    const inTheWay = (x: Asked): Node[] => {
      const r = w.peek(() => w.ask(x.agentId, x.keys, { mode: x.mode, wait: false }));
      if (r.status === "escalated") {
        const holders = [...new Set(leases.filter((l) => !l.escalation).map((l) => l.agentId))];
        return escalation!.escalation!.state === "pending" ? holders.flatMap(claimsOf) : claimsOf(escalation!.agentId);
      }
      if (r.status !== "conflict") return [];
      const wanted = x.keys.filter((k) => !leases.some((l) => l.agentId === x.agentId && l.key === k));
      const holders = leases.filter((l) => l.agentId !== x.agentId && !l.escalation && wanted.some((k) => clash(k, x.mode, l.key, l.mode)));
      const ahead = (r.ahead ?? []).map((a) => {
        const q = waits.find((o) => o.agentId === a.agentId && o.mode === a.mode && o.since === w.clock.now - a.waitedMs && w.keysOf(o).includes(a.key));
        if (!q) throw new Error(`no such wait: ${JSON.stringify(a)}`);
        return { name: `wait of ${q.agentId} for ${w.keysOf(q).join("+")}`, next: () => inTheWay({ agentId: q.agentId, keys: w.keysOf(q), mode: q.mode }) };
      });
      return [...[...new Set(holders.map((l) => l.agentId))].flatMap(claimsOf), ...ahead];
    };
    const done = new Set<string>();
    const path: string[] = [];
    const visit = (node: Node): string | undefined => {
      if (path.includes(node.name)) return [...path.slice(path.indexOf(node.name)), node.name].join(" -> ");
      if (done.has(node.name)) return undefined;
      path.push(node.name);
      for (const next of node.next()) {
        const found = visit(next);
        if (found) return found;
      }
      path.pop();
      done.add(node.name);
      return undefined;
    };
    for (const x of open) for (const node of claimsOf(x.agentId)) {
      const found = visit(node);
      if (found) return found;
    }
    return undefined;
  }

  // ----- One rule at a time -----

  /**
   * A test in a world of its own, with `aa` < `path:...` < `kk` < `yy` < `zz` in the acquisition order. Nothing in the queue
   * code may have failed on the way.
   */
  const test = (name: string, fn: (w: World, ...agents: string[]) => void) =>
    it(name, () => withStore((store) => {
      const w = world(store);
      for (const [key, rank] of [["aa", -10], ["kk", 10], ["yy", 20], ["zz", 30]] as const) w.engine.defineResource({ key, rank });
      fn(w, ...["a", "b", "c", "d", "e"].map(w.agent));
      expect(w.faults).toEqual([]);
      expect(verifyStore(store, w.clock.now)).toMatchObject({ ok: true, violations: [] });
    }));
  const placeOf = (r: Reply) => (r.status === "conflict" && r.wait && "place" in r.wait ? r.wait.place : undefined);
  const behindOf = (r: Reply) => (r.status === "conflict" ? (r.ahead ?? []).map((x) => x.agentId) : undefined);
  /** Lets time pass while these agents keep asking, once a minute. Their replies are not looked at. */
  const pass = (w: World, ms: number, ...asks: [agentId: string, keys: string | string[], more?: { mode?: LeaseMode }][]) => {
    for (const end = w.clock.now + ms; w.clock.now < end; ) {
      w.clock.now = Math.min(end, w.clock.now + MIN);
      w.engine.expireStale();
      for (const [agentId, keys, more] of asks) expect(w.ask(agentId, keys, more).status).toBe("conflict");
    }
  };

  describe("the first to wait goes first", () => {
    test("a freed key is kept for the longest wait, and each reply says who goes first", (w, a, b, c) => {
      w.hold(a, "zz");
      expect(w.ask(b, "zz")).toMatchObject({ status: "conflict", holders: [{ agentId: a }], wait: { place: 1 } });
      expect(w.ask(b, "zz")).not.toHaveProperty("ahead");
      w.clock.now += 30 * SEC;
      const second = w.ask(c, "zz", { mode: "shared" });
      expect(second).toMatchObject({ holders: [{ agentId: a }], ahead: [{ agentId: b, key: "zz", mode: "exclusive", waitedMs: 30 * SEC, next: false, expiresInMs: 90 * SEC }], wait: { place: 2 } });
      w.release(a);
      const kept = w.ask(c, "zz", { mode: "shared" });
      expect(kept).toEqual({ status: "conflict", holders: [], ahead: [{ agentId: b, key: "zz", mode: "exclusive", waitedMs: 30 * SEC, next: true, expiresInMs: 90 * SEC }], wait: expect.objectContaining({ place: 2 }) });
      expect(w.events("claim_denied").at(-1)).toMatchObject({ agentId: c, key: "zz", mode: "shared", detail: `conflict; behind the wait of ${b}` });
      expect(w.engine.state().leases).toEqual([]);
      expect(w.ask(b, "zz").status).toBe("granted");
      expect(w.ask(c, "zz", { mode: "shared" })).toMatchObject({ holders: [{ agentId: b }], wait: { place: 1 } });
    });

    test("of several that wait for the same, only the first goes next", (w, a, b, c, d) => {
      w.hold(a, "zz");
      for (const agentId of [b, c, d]) w.ask(agentId, "zz"), (w.clock.now += SEC);
      w.release(a);
      expect(w.ask(a, "zz")).toMatchObject({ holders: [], ahead: [{ agentId: b, next: true }, { agentId: c, next: false }, { agentId: d, next: false }], wait: { place: 4 } });
    });

    test("an agent that does not say it waits has no place, and can be refused by those that do", (w, a, b, c) => {
      w.hold(a, "zz");
      expect(w.ask(c, "zz", { wait: false })).not.toHaveProperty("wait");
      w.ask(b, "zz");
      w.release(a);
      expect(w.ask(c, "zz", { wait: false })).toEqual({ status: "conflict", holders: [], ahead: [expect.objectContaining({ agentId: b, next: true })] });
      expect(w.ask(a, "zz", { wait: false }).status).toBe("conflict"); // also the one that has just released it
      expect(w.waits()).toHaveLength(1);
    });

    test("overlapping paths are one line, whoever asks for which", (w, a, b, c, d, e) => {
      w.hold(a, "path:src/a.ts");
      expect(placeOf(w.ask(b, "path:src/"))).toBe(1);
      expect(behindOf(w.ask(c, "path:src/a.ts"))).toEqual([b]);
      expect(behindOf(w.ask(d, "path:**/*.ts"))).toEqual([b, c]);
      expect(w.ask(e, "path:docs/x.md").status).toBe("granted");
      w.release(a);
      for (const [agent, key, ahead] of [[d, "path:**/*.ts", [b, c]], [c, "path:src/a.ts", [b]]] as const) expect(behindOf(w.ask(agent, key))).toEqual(ahead);
      w.hold(b, "path:src/");
      w.release(b);
      w.hold(c, "path:src/a.ts");
    });

    test("shared waits next to each other have their turn together, and a new shared claim does not pass an exclusive wait", (w, a, b, c, d, e) => {
      w.hold(a, "zz");
      const shared = { mode: "shared" } as const;
      expect(placeOf(w.ask(b, "zz", shared))).toBe(1);
      expect(placeOf(w.ask(c, "zz", shared))).toBe(1);
      expect(placeOf(w.ask(d, "zz"))).toBe(3);
      expect(placeOf(w.ask(e, "zz", shared))).toBe(2);
      w.release(a);
      expect(behindOf(w.ask(e, "zz", shared))).toEqual([d]);
      expect(w.ask(c, "zz", shared).status).toBe("granted");
      expect(behindOf(w.ask(e, "zz", shared))).toEqual([d]); // though it could share with c
      expect(w.ask(b, "zz", shared).status).toBe("granted");
      w.release(b);
      w.release(c);
      expect(w.ask(d, "zz").status).toBe("granted");
    });

    test("only the first 20 that go ahead are listed, and the rest are counted", (w, a, _b, c) => {
      w.hold(a, "zz");
      const line = Array.from({ length: 23 }, (_, i) => w.agent(`w${i}`));
      for (const id of line) w.ask(id, "zz");
      const r = w.ask(c, "zz");
      expect(r).toMatchObject({ moreAhead: 3, wait: { place: 24 } });
      expect(behindOf(r)).toEqual(line.slice(0, 20));
      expect(w.ask(line[19], "zz")).not.toHaveProperty("moreAhead");
    });

    test("a refresh and an upgrade are never held back, nor a release or a heartbeat", (w, a, b, c) => {
      w.hold(a, "zz", "shared");
      w.ask(b, "zz");
      w.ask(c, ["zz", "yy"]);
      expect(w.ask(a, "zz", { mode: "shared" }).status).toBe("granted");
      expect(w.ask(a, "zz").status).toBe("granted"); // shared to exclusive, alone
      expect(w.ask(a, "zz", { mode: "shared" }).status).toBe("granted");
      expect(w.engine.heartbeat(a)).toHaveLength(1);
      w.release(a);
    });

    test("a takeover asks nobody in the line, and leaves the line as it is", (w, a, b, c, d) => {
      const [lease] = w.hold(a, "zz");
      w.ask(b, "zz");
      pass(w, 4 * MIN, [b, "zz"], [c, "zz"]);
      const before = w.waits().map((x) => [x.id, x.since]);
      expect(w.engine.takeover({ agentId: d, leaseId: lease.id, probeConfirmedFree: true, nonce: w.nonce() }).status).toBe("granted");
      expect(w.waits().map((x) => [x.id, x.since])).toEqual(before);
      expect(behindOf(w.ask(c, "zz"))).toEqual([b]);
    });

    test("a reply is given again for the same nonce, whatever has changed", (w, a, b, c) => {
      w.hold(a, "zz");
      w.ask(b, "zz");
      const req = { agentId: c, key: "zz", nonce: "same", wait: {} };
      const first = w.engine.claim(req);
      w.release(a);
      expect(w.ask(b, "zz").status).toBe("granted");
      w.release(b);
      expect(w.engine.claim(req)).toEqual(first);
      expect(w.engine.state().leases).toEqual([]);
    });

    test("a restarted service, and a restarted agent, find the same line", (w, a, b, c) => {
      w.hold(a, "zz");
      w.ask(b, "zz");
      w.ask(c, "zz");
      w.release(a);
      w.engine = w.start();
      expect(behindOf(w.ask(c, "zz"))).toEqual([b]);
      expect(w.ask(b, "zz").status).toBe("granted");
    });
  });

  describe("R1: a wait counts", () => {
    test("until two minutes after its agent last asked, and has its place back if it asks again within seven", (w, a, b, c, d) => {
      w.hold(a, "zz");
      w.ask(b, "zz");
      w.ask(c, "zz");
      w.release(a);
      w.clock.now += 2 * MIN - 1;
      expect(behindOf(w.ask(d, "zz"))).toEqual([b, c]);
      w.clock.now += 1;
      expect(w.ask(d, "zz").status).toBe("granted"); // both have been quiet for two minutes
      w.clock.now += 4 * MIN;
      expect(placeOf(w.ask(c, "zz"))).toBe(1); // b does not count now
      expect(placeOf(w.ask(b, "zz"))).toBe(1); // and is ahead of c again
      expect(behindOf(w.ask(c, "zz"))).toEqual([b]);
      w.clock.now += WAIT_LIMITS.lapseMs;
      expect(placeOf(w.ask(c, "zz"))).toBe(1); // a new wait: both had lapsed
      expect(behindOf(w.ask(b, "zz"))).toEqual([c]);
    });

    test("while its agent is there: one that signs off or is revoked goes out of the line at once", (w, a, b, c, d) => {
      w.hold(a, "zz");
      for (const agent of [b, c, d]) w.ask(agent, "zz");
      expect(w.engine.signOff(b).status).toBe("signed_off");
      expect(behindOf(w.ask(d, "zz"))).toEqual([c]);
      w.engine.revokeAgent(c);
      expect(placeOf(w.ask(d, "zz"))).toBe(1);
      expect(w.engine.withdrawWait(d, w.waits()[0].id)).toEqual({ withdrawn: true });
      w.release(a);
      expect(w.ask(b, "zz").status).toBe("granted");
    });

    test("not for an agent that is revoked, also if its wait was left behind", (w, a, b, c) => {
      w.hold(a, "zz");
      w.ask(b, "zz");
      w.release(a);
      w.store.putAgent({ ...w.store.getAgent(b)!, revokedAt: w.clock.now });
      expect(w.waits()).toHaveLength(1);
      expect(w.ask(c, "zz").status).toBe("granted");
    });

    test("while its keys can still be claimed in its mode", (w, a, b, c) => {
      w.hold(a, "zz", "shared");
      w.ask(b, ["yy", "zz"]);
      w.release(a);
      expect(behindOf(w.ask(c, "zz", { mode: "shared" }))).toEqual([b]);
      w.engine.defineResource({ key: "zz", rank: 30, modes: ["shared"] });
      w.hold(c, "zz", "shared");
      w.release(c);
      w.engine.defineResource({ key: "zz", rank: 30 });
      expect(behindOf(w.ask(c, "zz", { mode: "shared" }))).toEqual([b]);
    });

    test("and all of that also holds in a long line, for which agents and definitions are read at once", (w, a, b, c, d) => {
      const accent = (form: "NFC" | "NFD") => "path:docs/\u00e9.md".normalize(form);
      w.hold(a, "zz");
      w.ask(b, [accent("NFC"), "zz"]);
      w.ask(c, ["yy", "zz"]);
      w.ask(d, "zz");
      const crowd = Array.from({ length: 60 }, (_, i) => w.engine.registerAgent(`crowd ${i}`).id);
      for (const agentId of crowd) w.ask(agentId, "zz");
      w.release(a);
      const first = () => behindOf(w.peek(() => w.ask(a, "zz")))?.[0];
      expect(first()).toBe(b);
      w.engine.defineResource({ key: accent("NFD"), rank: 0, modes: ["shared"] });
      expect(first()).toBe(c);
      w.engine.defineResource({ key: "yy", rank: 20, modes: ["shared"] });
      expect(first()).toBe(d);
      w.store.putAgent({ ...w.store.getAgent(d)!, revokedAt: w.clock.now });
      expect(first()).toBe(crowd[0]);
      expect(w.ask(crowd[0], "zz").status).toBe("granted");
    });

    test("and among many more keys that others wait for", (w, a, b, c, d) => {
      const [busy, many] = [w.agent("busy"), w.agent("many")];
      w.hold(busy, "path:a/00");
      w.ask(many, Array.from({ length: 40 }, (_, i) => `path:a/${String(i).padStart(2, "0")}`));
      const [file, directory] = ["path:s/a.ts", "path:s/"];
      w.hold(a, file);
      w.ask(b, file);
      w.ask(c, file);
      w.release(a);
      expect(w.ask(a, file, { wait: false })).toMatchObject({ holders: [], ahead: [{ agentId: b, next: true }, { agentId: c, next: false }] });
      w.engine.withdrawWait(c, w.waits().find((x) => x.agentId === c)!.id);
      expect(behindOf(w.ask(d, directory))).toEqual([b]); // it is not d's turn, so d keeps only that file
      w.hold(a, "path:s/b.ts");
    });

    test("while its keys come after everything its agent holds, by the ranks of now", (w, a, b, c) => {
      w.hold(b, "kk");
      w.hold(a, "zz");
      w.ask(b, "zz");
      w.release(a);
      expect(behindOf(w.ask(c, "zz"))).toEqual([b]);
      w.engine.defineResource({ key: "zz", rank: 5 }); // nobody holds it
      expect(w.ask(b, "zz").status).toBe("rank_violation");
      w.hold(c, "zz");
      w.release(c);
      w.engine.defineResource({ key: "zz", rank: 30 });
      expect(behindOf(w.ask(c, "zz"))).toEqual([b]); // it asked less than two minutes ago
    });

    // The one fixed test for R1d (docs/issues/013): without it, b and c wait for each other until two minutes have passed.
    test("not when its agent has moved on, and now holds something later", (w, a, p, q) => {
      w.hold(a, "zz");
      w.hold(q, "yy");
      expect(placeOf(w.ask(p, ["aa", "zz"]))).toBe(1);
      expect(behindOf(w.ask(q, "zz"))).toEqual([p]);
      w.hold(p, "kk"); // it moves on
      expect(w.ask(p, "yy")).toMatchObject({ status: "conflict", holders: [{ agentId: q }] });
      w.release(a);
      w.clock.now += MIN;
      expect(w.ask(q, "zz").status).toBe("granted");
    });

    test("not while an escalation would refuse its agent, and it has its place back after that", (w, a, b, c, d) => {
      w.hold(a, "zz");
      w.hold(c, "yy");
      w.ask(b, "zz");
      w.ask(d, "zz");
      expect(w.engine.escalate({ agentId: d, reason: "push", nonce: w.nonce() })).toMatchObject({ status: "pending" });
      expect(w.ask(b, "zz")).toMatchObject({ status: "escalated" });
      expect(w.ask(d, "zz")).toMatchObject({ status: "escalated" }); // its own waits, too
      w.release(a);
      expect(w.ask(c, "zz").status).toBe("granted"); // or c, b and d would wait for each other
      w.release(c, "zz");
      w.release(d); // it gives up
      expect(behindOf(w.ask(c, "zz"))).toEqual([b, d]);
    });
  });

  describe("R2 and R3: what a wait holds back", () => {
    test("a batch, while it is blocked: only the keys that are fought over, from ten to thirty minutes all of them, and then none", (w, a, b, c, d) => {
      w.hold(a, "zz");
      w.ask(b, ["path:src/", "zz"]);
      w.hold(c, "path:src/a.ts"); // free, and b could not use it yet
      w.release(c);
      expect(behindOf(w.ask(c, "zz"))).toEqual([b]);
      pass(w, 10 * MIN - 1, [b, ["path:src/", "zz"]]);
      w.hold(d, "path:src/a.ts");
      w.release(d);
      w.clock.now += 1;
      expect(w.ask(d, "path:src/a.ts")).toMatchObject({ status: "conflict", holders: [], ahead: [{ agentId: b, key: "path:src/", next: false }] });
      w.hold(d, "path:docs/");
      w.release(d);
      pass(w, 20 * MIN - 1, [b, ["path:src/", "zz"]]);
      expect(behindOf(w.ask(d, "path:src/a.ts"))).toEqual([b]);
      expect(behindOf(w.ask(d, "zz", { wait: false }))).toEqual([b]);
      w.clock.now += 1;
      w.hold(d, "path:src/a.ts"); // it has had its chance, and now keeps nothing
      w.release(d);
      expect(behindOf(w.ask(d, "zz", { wait: false }))).toEqual([]);
      w.release(a);
      expect(w.ask(d, "path:src/a.ts")).toMatchObject({ status: "conflict", holders: [], ahead: [{ agentId: b, next: true }] }); // it is its turn
      expect(w.ask(b, ["path:src/", "zz"]).status).toBe("granted");
    });

    // The first of each pair is held for an hour. The agents that wait for the others keep a file that nobody uses from another agent.
    const all = "path:**";
    for (const [held, ...waits] of [["zz", [all, "zz"]], ["path:src/a.ts", all], ["path:src/a.ts", all, all], ["path:src/a.ts", "path:src/", all], ["zz", [all, "zz"], [all, "zz"]], ["path:src/a.ts", "path:src/a.ts", all, all]] as [string, ...(string | string[])[]][]) {
      test(`so while ${held} is held, waits for ${waits.map((x) => [x].flat().join(" + ")).join(", and for ")} stop the others for twenty minutes`, (w, a, b, c, d, e) => {
        const [free, waiting] = ["path:src/b.ts", [b, c, d].slice(0, waits.length)];
        w.hold(a, held);
        const refused: number[] = [];
        for (let i = 0; i < 60; i++, w.clock.now += MIN) {
          for (const [n, agentId] of waiting.entries()) expect(w.ask(agentId, waits[n]).status).toBe("conflict");
          if (w.ask(e, free, { wait: false }).status === "granted") w.release(e);
          else refused.push(i);
        }
        expect(refused).toEqual(Array.from({ length: 20 }, (_, i) => 10 + i));
        w.release(a);
        for (const [n, agentId] of waiting.entries()) { // and each has its turn, and keeps all of its keys for that
          if (waits[n] === held) w.hold(e, free), w.release(e);
          else expect(w.ask(e, free, { wait: false })).toMatchObject({ holders: [], ahead: [{ agentId, next: true }] });
          expect(w.ask(agentId, waits[n]).status).toBe("granted");
          w.release(agentId);
        }
        w.hold(e, free);
      });
    }

    test("one file always, however old the wait is", (w, a, b, c, d) => {
      w.hold(a, "path:src/");
      pass(w, 45 * MIN, [b, "path:src/a.ts"]);
      const r = w.ask(c, "path:src/**/a.ts");
      expect(behindOf(r)).toEqual([b]);
      w.release(a);
      expect(behindOf(w.ask(d, "path:src/", { wait: false }))).toEqual([b, c]);
      w.hold(d, "path:src/b.ts");
      expect(w.ask(b, "path:src/a.ts").status).toBe("granted");
    });

    test("so nobody passes a wait for one file for ever, also behind a batch that is more than thirty minutes old", (w, a, b, c, d, e) => {
      const [batch, file] = [["path:a.ts", "path:z.ts"], "path:z.ts"];
      const other = w.agent("other");
      w.hold(a, "path:a.ts");
      w.hold(d, "path:k.ts"); // these two hold something for all of the time, and take turns with the file
      w.hold(e, "path:m.ts");
      w.hold(d, file, "shared");
      let [has, next, holder, taker] = [d, e, a, other];
      let passes = 0;
      const stream = () => {
        if (w.ask(next, file, { mode: "shared" }).status === "granted") {
          w.release(has, file);
          [has, next] = [next, has];
          passes++;
        } else w.release(has, file);
      };
      for (let i = 0; i < 33; i++, w.clock.now += MIN) {
        expect(w.ask(b, batch).status).toBe("conflict");
        expect(w.ask(c, file).status).toBe("conflict");
        if (i < 30) stream();
        else if (w.ask(next, file, { mode: "shared" }).status === "granted") throw new Error("the stream goes on");
      }
      expect(passes).toBeGreaterThan(25); // while the batch goes first, for a.ts could be what somebody waits for who has k.ts
      stream();
      expect(w.ask(c, file).status).toBe("granted");
      w.release(c);
      // The batch can be passed for as long as one of its files is in use at any moment.
      w.hold(has, file, "shared");
      for (let i = 0; i < 60; i++, w.clock.now += MIN) {
        w.release(holder);
        w.hold(taker, "path:a.ts");
        [holder, taker] = [taker, holder];
        stream();
        expect(w.ask(b, batch).status).toBe("conflict");
      }
      expect(passes).toBeGreaterThan(85);
      w.release(has, file);
      w.release(holder);
      expect(w.ask(taker, "path:a.ts")).toMatchObject({ status: "conflict", holders: [], ahead: [{ agentId: b, next: true }] });
      expect(w.ask(b, batch).status).toBe("granted");
    });

    test("and what one waits behind is fought over only as far as that one keeps it", (w, a, b, c, d, e) => {
      w.hold(a, "path:src/a.ts");
      w.ask(b, "path:src/");
      pass(w, 10 * MIN, [b, "path:src/"]); // keeps all of it
      const r = w.ask(c, "path:**");
      expect(behindOf(r)).toEqual([b]);
      expect(behindOf(w.ask(d, "path:src/b.ts", { wait: false }))).toEqual([b, c]);
      w.hold(d, "path:docs/x.md");
      w.release(d);
      pass(w, 5 * MIN, [c, "path:**"]); // b has gone, and c keeps only what a has
      w.hold(e, "path:src/b.ts");
      expect(behindOf(w.ask(d, "path:src/a.ts", { wait: false }))).toEqual([c]);
    });

    test("by its own age, also next to an older one for the same", (w, a, b, c, d) => {
      const both = ["aa", "zz"];
      w.hold(a, "aa");
      w.ask(b, both, { mode: "shared" });
      pass(w, 10 * MIN, [b, both, { mode: "shared" }]);
      w.ask(c, both, { mode: "shared" }); // new, and nobody fights over zz
      const r = w.ask(d, "zz");
      expect(behindOf(r)).toEqual([b]);
      expect(placeOf(r)).toBe(2);
    });

    test("by its own leases, also next to an older one that waits for fewer", (w, a, b, c, d, e) => {
      w.hold(a, "aa");
      w.hold(a, "yy");
      for (const agent of [b, e]) w.hold(agent, "kk", "shared");
      w.ask(b, "yy", { mode: "shared" }); // for the lease on yy
      w.ask(c, ["aa", "yy"]);
      w.ask(d, "yy", { mode: "shared" }); // for the same, and behind c for the one on aa, which comes before kk
      expect(behindOf(w.ask(e, "yy", { wait: false }))).toEqual([b]);
      expect(behindOf(w.ask(b, "yy", { wait: false }))).toEqual([]);
    });

    test("but an agent is never behind its own waits, so that it can have its turn with one of them", (w, a, b, c) => {
      w.hold(a, "yy");
      w.hold(a, "zz");
      w.ask(b, "zz", { mode: "shared" });
      w.ask(b, ["yy", "zz"]);
      w.release(a);
      expect(w.ask(c, "yy")).toMatchObject({ status: "conflict", holders: [], ahead: [{ agentId: b, key: "yy", next: true }] });
      expect(w.ask(b, ["yy", "zz"]).status).toBe("granted");
    });

    test("not an agent that holds something which does not come before every lease it waits for", (w, a, b, c, d, e) => {
      w.hold(a, "kk");
      w.hold(c, "yy");
      w.hold(d, "path:src/x.ts");
      pass(w, 11 * MIN, [b, ["kk", "zz"]]);
      expect(w.ask(c, "zz").status).toBe("granted"); // a could be waiting for yy
      w.release(c, "zz");
      expect(behindOf(w.ask(d, "zz"))).toEqual([b]); // nobody who holds kk or later can wait for this one
      expect(behindOf(w.ask(e, "zz"))).toEqual([b, d]);
    });

    test("by the leases that those ahead of it wait for, too", (w, a, b, c, d) => {
      w.hold(a, "path:docs/b.md");
      pass(w, 11 * MIN, [b, "path:docs/"]);
      expect(behindOf(w.ask(c, "path:docs/m/x.md"))).toEqual([b]);
      expect(w.ask(a, "path:docs/m/x.md").status).toBe("granted"); // it passes c, which waits behind b, which waits for a
      w.release(a);
      expect(behindOf(w.ask(d, "path:docs/m/x.md"))).toEqual([b, c]);
      expect(w.ask(b, "path:docs/").status).toBe("granted");
    });

    test("a batch as a whole, by what its agent held before it", (w, a, b, c) => {
      w.hold(a, "yy");
      w.ask(b, "yy");
      w.release(a);
      // Grants made while the batch is decided must not make it look as if c held kk already.
      const r = w.ask(c, ["kk", "yy", "zz"]);
      expect(r).toMatchObject({ status: "conflict", holders: [], failedKey: "yy", ahead: [{ agentId: b, key: "yy", next: true }], wait: { place: 2 } });
      expect(w.store.leasesForAgent(c)).toEqual([]);
      expect(w.events("claim_denied").at(-1)).toMatchObject({ key: "yy", detail: `conflict; behind the wait of ${b}; batch of 3: nothing granted` });
      expect(w.waits().map((x) => [x.agentId, w.keysOf(x), x.blockedBy])).toEqual([[b, ["yy"], []], [c, ["kk", "yy", "zz"], []]]);
      expect(w.ask(b, "yy").status).toBe("granted");
      w.release(b);
      expect(w.ask(c, ["kk", "yy", "zz"]).status).toBe("granted");
    });
  });

  describe("R5: a place is used once", () => {
    test("(a) it is that of the agent's oldest wait in that mode which has every key it still wants", (w, a, b, c) => {
      w.hold(a, "zz");
      w.ask(b, ["kk", "zz"]);
      w.ask(c, "zz");
      w.ask(b, ["yy", "zz"]);
      expect(placeOf(w.ask(b, "zz"))).toBe(1);
      expect(placeOf(w.ask(b, ["yy", "zz"]))).toBe(2); // yy is new since then
      expect(placeOf(w.ask(b, "zz", { mode: "shared" }))).toBe(2); // so is the mode
      w.release(a);
      expect(behindOf(w.ask(c, "zz"))).toEqual([b]);
    });

    test("(a) keys that it holds by now are not wanted any more", (w, a, b, c) => {
      w.hold(b, "kk");
      w.hold(a, "zz");
      w.ask(b, ["kk", "zz"]);
      expect(w.waits()).toEqual([expect.objectContaining({ agentId: b, key: "zz" })]);
      w.ask(c, "zz");
      w.release(a);
      expect(w.ask(b, ["kk", "zz"]).status).toBe("granted");
    });

    test("(b) a grant for some of its keys ends the wait, and the rest starts again behind the others", (w, a, b, c) => {
      w.hold(a, ["kk", "zz"]);
      w.ask(b, ["kk", "zz"]);
      w.ask(c, "zz");
      w.release(a, "zz");
      expect(w.ask(b, "zz").status).toBe("granted");
      expect(w.events("wait_ended")).toEqual([expect.objectContaining({ agentId: b, key: "zz", detail: "granted after 0s; 1 of 2 keys" })]);
      w.release(b);
      expect(w.ask(b, ["kk", "zz"])).toMatchObject({ failedKey: "kk", holders: [{ agentId: a, key: "kk" }], ahead: [{ agentId: c }], wait: { place: 2 } });
      expect(w.ask(c, "zz").status).toBe("granted");
    });

    test("(c) a refusal narrows the wait to the keys of that ask, which keep the place", (w, a, b, c, d) => {
      w.hold(a, ["yy", "zz"]);
      w.ask(b, ["kk", "yy", "zz"]);
      w.ask(c, ["yy", "zz"]);
      expect(placeOf(w.ask(b, "yy"))).toBe(1);
      expect(w.waits().map((x) => [x.agentId, w.keysOf(x)])).toEqual([[b, ["yy"]], [c, ["yy", "zz"]]]);
      expect(behindOf(w.ask(d, "zz"))).toEqual([c]); // b no longer waits for zz
      expect(placeOf(w.ask(b, ["yy", "zz"]))).toBe(3); // so asking for it is new: behind c and d
    });

    test("(b) a refresh or a change of mode of a lease that it has uses no place", (w, a, b, c) => {
      w.hold(a, "zz");
      w.hold(b, "kk", "shared");
      w.ask(b, "zz");
      w.ask(c, "zz");
      for (const mode of ["shared", "exclusive", "shared"] as const) w.hold(b, "kk", mode);
      expect(placeOf(w.ask(b, "zz"))).toBe(1);
      expect(w.waits()).toHaveLength(2);
    });

    test("(d) its other waits end when it holds all their keys, and not before", (w, a, b) => {
      w.hold(a, ["yy", "zz"]);
      w.ask(b, "zz");
      w.ask(b, ["yy", "zz"]);
      w.ask(b, ["kk", "yy", "zz"]);
      expect(w.waits()).toHaveLength(3);
      w.release(a);
      expect(w.ask(b, ["yy", "zz"]).status).toBe("granted");
      expect(w.waits().map(w.keysOf)).toEqual([["kk", "yy", "zz"]]);
    });

    test("an agent has a place for one key also when the workspace has no room for more waits", (w, a, b, c) => {
      w.hold(a, "path:**");
      for (let i = 0; i < WAIT_LIMITS.perWorkspace / WAIT_LIMITS.perAgent; i++) {
        const agent = w.agent(`w${i}`);
        for (let k = 0; k < WAIT_LIMITS.perAgent; k++) w.ask(agent, `path:f${i}/${k}`);
      }
      expect(w.waits()).toHaveLength(WAIT_LIMITS.perWorkspace);
      expect(placeOf(w.ask(b, "path:src/x.ts"))).toBe(1);
      expect(behindOf(w.ask(c, "path:src/x.ts"))).toEqual([b]);
      w.release(a);
      expect(w.ask(c, "path:src/x.ts").status).toBe("conflict");
      expect(w.ask(b, "path:src/x.ts").status).toBe("granted");
    });
  });

  describe("a batch that can never be granted", () => {
    const IMPOSSIBLE: Record<string, [keys: string[], reason: object, mode?: LeaseMode]> = {
      "two keys that overlap": [["path:src/", "zz", "path:src/a.ts"], { status: "rank_violation", failedKey: "path:src/a.ts", highestHeld: { key: "path:src/", rank: 0 }, message: expect.stringContaining("same batch") }],
      "a glob over another key": [["path:src/**/x.ts", "zz", "path:src/a.ts"], { status: "rank_violation", message: expect.stringContaining("same batch") }],
      "a key that does not exist": [["zz", "nope"], { status: "unknown_resource", failedKey: "nope" }],
      "a key that is no key": [["zz", "path:../x"], { status: "invalid_key", failedKey: "path:../x" }],
      "a mode that a key does not take": [["zz", "readers"], { status: "mode_not_allowed", failedKey: "readers" }],
    };
    for (const [what, [keys, reason]] of Object.entries(IMPOSSIBLE)) {
      test(`${what}: refused at once for that reason, although another of its keys is held, and it gets no place`, (w, a, b, c) => {
        w.engine.defineResource({ key: "readers", rank: 40, modes: ["shared"] });
        w.hold(a, "zz");
        const r = w.ask(b, keys);
        expect(r).toMatchObject(reason);
        expect(r).not.toHaveProperty("wait");
        expect(w.waits()).toEqual([]);
        expect(w.events("claim_denied").at(-1)?.detail).toMatch(new RegExp(`^(rank_violation: in one batch with|unknown_resource|invalid_key|mode_not_allowed).*; batch of ${keys.length}: nothing granted$`));
        w.release(a);
        expect(w.ask(c, "zz").status).toBe("granted");
      });
    }

    test("does not touch a wait that the agent has", (w, a, b) => {
      w.hold(a, "zz");
      w.ask(b, ["path:src/", "zz"]);
      const before = w.waits();
      w.clock.now += MIN;
      expect(w.ask(b, ["path:src/", "path:src/a.ts", "zz"]).status).toBe("rank_violation");
      expect(w.waits()).toEqual(before);
    });

    test("nor does it wait when a change of the path case makes two of its keys one", (w, a, b) => {
      w.hold(a, "zz");
      w.ask(b, ["path:src/A.ts", "path:src/a.ts", "zz"]);
      expect(w.engine.setPathCase("insensitive").status).toBe("updated");
      w.release(a);
      expect(w.ask(a, "zz").status).toBe("granted"); // b's wait does not count: its keys cannot be held together
      expect(w.ask(b, ["path:src/A.ts", "path:src/a.ts", "zz"])).toMatchObject({ status: "conflict", wait: { place: 1 } }); // the service sees one key
    });
  });

  // The sequences in which the first draft of the rules let others pass a waiter for ever. Each round is one more pass.
  describe("nobody is passed for ever", () => {
    const shared = { mode: "shared" } as const;
    const silent = { wait: false } as const;
    const CASES: Record<string, { waiters: [string | string[], string | string[]]; first: [string, string]; last: string }> = {
      "a batch and a single key": { waiters: [["aa", "zz"], "zz"], first: ["kk", "yy"], last: "zz" },
      "a glob and a file": { waiters: ["path:p/**/x", "path:p/m/x"], first: ["path:p/a", "path:p/b"], last: "path:p/m/x" },
      "a directory and a key": { waiters: [["path:p/", "zz"], "zz"], first: ["path:p/a", "kk"], last: "zz" },
    };
    for (const [what, { waiters, first, last }] of Object.entries(CASES)) {
      test(`${what}, by two agents that hold something earlier and take the key in turns`, (w, p, q, x, y) => {
        w.hold(x, first[0]);
        w.hold(y, first[1]);
        w.hold(x, last, "shared");
        w.ask(p, waiters[0]);
        w.ask(q, waiters[1]);
        pass(w, 11 * MIN, [p, waiters[0]], [q, waiters[1]]);
        /** One asks for the key while the other has it. Then the other lets go, and begins again. */
        const turn = (agent: string, other: string, start: string) => {
          w.clock.now += 30 * SEC;
          w.ask(agent, last, { ...shared, ...silent });
          w.release(other);
          w.ask(other, start, silent);
          return [p, q].filter((id, i) => w.ask(id, waiters[i]).status === "granted");
        };
        let served: string[] = [];
        for (let round = 0; round < 12 && served.length === 0; round++) served = [...turn(y, x, first[0]), ...turn(x, y, first[1])];
        expect(served).toContain(p); // the first of the two
      });
    }

    test("a single key, by a batch that is ahead and keeps taking it alone", (w, h, p, q) => {
      w.hold(h, "aa"); // for hours
      w.ask(p, ["aa", "zz"]);
      pass(w, 11 * MIN, [p, ["aa", "zz"]]);
      let taken = 0;
      for (let round = 0; round < 5 && w.ask(q, "zz").status !== "granted"; round++) {
        w.clock.now += 30 * SEC;
        if (w.ask(p, "zz").status === "granted") taken++;
        w.ask(q, "zz"); // it goes on asking
        w.release(p);
        w.ask(p, ["aa", "zz"]);
      }
      expect(w.store.leasesForAgent(q).map((l) => l.key)).toEqual(["zz"]);
      expect(taken).toBe(1); // its place was good for one
    });
  });

  // ----- Every order -----

  const NAMED = [["aa", -10], ["zz", 30]] as const;
  const PATHS = ["path:p/", "path:p/a", "path:p/b", "path:p/m/", "path:p/m/x", "path:p/n", "path:p/**/x", "path:q"];
  const setUp = (w: World) => {
    for (const [key, rank] of NAMED) w.engine.defineResource({ key, rank });
  };
  const randomFrom = (seed: number) => {
    let x = (seed * 0x9e3779b9) >>> 0;
    const random = (max: number) => {
      x = (x + 0x6d2b79f5) >>> 0;
      let t = x;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) % max;
    };
    return { random, pick: <T>(from: readonly T[]): T => from[random(from.length)] };
  };
  type Random = ReturnType<typeof randomFrom>;
  /** Up to `count` claims that one agent can hold together, mostly in order. Few keys, so that agents meet. */
  const someSteps = ({ random, pick }: Random, pool: string[], can: (held: string[], key: string) => boolean, count: number): Want[] => {
    const [steps, all]: [Want[], string[]] = [[], []];
    let from = 0;
    for (let i = 0; i < count; i++) {
      const keys: string[] = [];
      for (let j = from; j < pool.length && keys.length < 2; j++) if (random(2) === 0 && can(all, pool[j])) keys.push(pool[j]), all.push(pool[j]), (from = j + 1);
      if (keys.length > 0) steps.push({ keys, mode: random(3) === 0 ? "shared" : "exclusive" });
    }
    if (steps.length > 1 && random(6) === 0) steps.reverse();
    return steps.length > 0 ? steps : [{ keys: [pick(pool)], mode: "exclusive" }];
  };
  const somePool = (store: Store, { random, pick }: Random, size: number) => {
    const { before, ranked } = order(store);
    const pool = new Set<string>();
    while (pool.size < size) pool.add(pick([...PATHS, ...NAMED.map(([key]) => key)]));
    const sorted = [...pool].sort((a, b) => (before(ranked(a), ranked(b)) ? -1 : before(ranked(b), ranked(a)) ? 1 : a < b ? -1 : 1));
    return { pool: sorted, can: (held: string[], key: string) => held.every((h) => before(ranked(h), ranked(key))), random };
  };

  interface Script {
    steps: Want[];
    /** It asks for the whole workspace, and goes on asking for its first step meanwhile. */
    escalates?: boolean;
    silent?: boolean;
  }

  /**
   * Every order in which these agents can act, with time in between: a wait that goes quiet for two minutes, or turns ten
   * minutes old, and then thirty. An agent that gets `rank_violation` or `upgrade_conflict` lets go and asks for everything at once. It stops
   * after `most` states, and then `all` is false.
   */
  function everyOrder(store: Store, scripts: Script[], most: number): { states: number; all: boolean; wrong?: string } {
    interface At { agent: number; pos: number }
    const w = world(store);
    type Act = (p: At[]) => void;
    const DONE = 99;
    const start = () => {
      setUp(w);
      return scripts.map((_, i): At => ({ agent: i, pos: 0 }));
    };
    const ids: string[] = [];
    const whole = (s: Script): Want => ({ keys: s.steps.flatMap((x) => x.keys), mode: s.steps.some((x) => x.mode === "exclusive") ? "exclusive" : "shared" });
    /** At -1 it has let go once, and asks for all of it. */
    const wants = ({ agent, pos }: At): Want | undefined => (pos === -1 ? whole(scripts[agent]) : scripts[agent].steps[pos]);
    const act = (i: number): Act => (p) => {
      const [at, script, id] = [p[i], scripts[i], ids[i]];
      if (at.pos === DONE) return;
      const want = wants(at);
      if (script.escalates) {
        if (want) w.ask(id, want.keys, { mode: want.mode });
        w.release(id); // it was granted: it does not need it alone
        if (w.engine.escalate({ agentId: id, reason: "push", nonce: w.nonce() }).status === "granted") w.release(id), (at.pos = DONE);
      } else if (!want) {
        w.release(id);
        at.pos = DONE;
      } else {
        const r = w.ask(id, want.keys, { mode: want.mode, wait: !script.silent });
        if (r.status === "granted") at.pos = at.pos === -1 ? script.steps.length : at.pos + 1;
        else if (r.status === "rank_violation" || r.status === "upgrade_conflict") w.release(id), (at.pos = -1);
      }
    };
    const quiet = (n: number): Act => () => {
      const x = store.listWaits().sort((a, b) => a.since - b.since || (a.id < b.id ? -1 : 1))[n];
      store.putWait({ ...x, askedAt: T0 - 3 * MIN });
    };
    const AGES = [0, 10 * MIN, 30 * MIN];
    const ageOf = (x: { since: number }) => AGES.filter((age) => x.since <= T0 - age).length - 1;
    /** The oldest wait that is not at this age yet. The order stays as it is. */
    const older = (age: number): Act => () => {
      const [x] = store.listWaits().filter((x) => ageOf(x) < age).sort((a, b) => a.since - b.since || (a.id < b.id ? -1 : 1));
      store.putWait({ ...x, since: T0 - AGES[age] });
    };
    const key = (p: At[]) =>
      JSON.stringify([
        p.map((x) => x.pos),
        store.allLeases().map((l) => `${ids.indexOf(l.agentId)} ${l.key} ${l.mode} ${l.escalation?.state ?? ""}`).sort(),
        w.waits().map((x) => `${ids.indexOf(x.agentId)} ${w.keysOf(x).join("+")} ${x.mode} ${x.askedAt < T0} ${ageOf(x)}`),
      ]);

    return w.peek(() => {
      ids.push(...scripts.map((_, i) => w.agent(`agent ${i}`)));
      const first = start();
      const seen = new Map<string, Act[]>([[key(first), []]]);
      const todo = [...seen.values()];
      let states = 0;
      while (todo.length > 0) {
        const path = todo.pop()!;
        if (++states > most) return { states, all: false };
        const wrong = w.peek(() => {
          const p = structuredClone(first);
          for (const a of path) a(p);
          const here = key(p);
          const tell = (what: string) => `${what}\n${JSON.stringify(scripts)}\n${here}`;
          const check = verifyStore(store, w.clock.now);
          if (!check.ok) return tell(JSON.stringify(check.violations));
          const loop = ring(w, p.flatMap((at) => (at.pos === DONE ? [] : [wants(at)].filter((x) => x !== undefined).map((x) => ({ agentId: ids[at.agent], ...x })))));
          if (loop) return tell(`a ring: ${loop}`);
          const next = (a: Act) => w.peek(() => {
            const q = structuredClone(p);
            a(q);
            const there = key(q);
            if (!seen.has(there)) seen.set(there, [...path, a]), todo.push(seen.get(there)!);
            return there !== here;
          });
          const moved = p.map((_, i) => next(act(i)));
          if (!moved.includes(true) && p.some((at) => at.pos !== DONE)) return tell("nobody can go on");
          const waits = w.waits();
          waits.forEach((x, n) => x.askedAt >= T0 && next(quiet(n)));
          if (waits.some((x) => ageOf(x) < 1)) next(older(1));
          const eldest = waits.find((x) => ageOf(x) < 2);
          if (eldest && ageOf(eldest) === 1) next(older(2));
          return undefined;
        });
        if (wrong) return { states, all: false, wrong };
      }
      expect(w.faults).toEqual([]);
      return { states, all: true };
    });
  }

  describe("small scripts, in every order", () => {
    const x = (...keys: string[]): Want => ({ keys, mode: "exclusive" });
    /** The rings that the rules are there to prevent, as small as they get. */
    const RINGS: Record<string, Script[]> = {
      "a directory that somebody works in": [{ steps: [x("path:p/a"), x("path:p/m/x")] }, { steps: [x("path:p/")] }],
      "two that want all that somebody works in": [{ steps: [x("path:p/a"), x("path:p/m/x")] }, { steps: [x("path:p/")] }, { steps: [x("path:p/")] }],
      "a line behind a directory": [{ steps: [x("path:p/")] }, { steps: [x("path:p/b"), x("path:p/m/x")] }, { steps: [x("path:p/m/x")] }],
      "a batch that somebody works in": [{ steps: [x("path:p/a", "zz")] }, { steps: [x("path:p/a"), x("zz")] }, { steps: [x("zz")] }],
      "an escalation by an agent that waits": [{ steps: [x("path:q")], escalates: true }, { steps: [x("path:p/a"), x("path:q")] }, { steps: [x("path:q")] }],
      "an escalation, and somebody else who waits": [{ steps: [], escalates: true }, { steps: [x("path:p/a"), x("path:q")] }, { steps: [x("path:q")] }, { steps: [x("path:q")] }],
      "an upgrade": [{ steps: [{ keys: ["zz"], mode: "shared" }, x("zz")] }, { steps: [{ keys: ["zz"], mode: "shared" }, x("zz")] }, { steps: [x("zz")] }],
      "an agent that does not say it waits": [{ steps: [x("path:p/a"), x("path:p/m/x")], silent: true }, { steps: [x("path:p/")] }, { steps: [x("path:p/m/x")] }],
    };
    for (const [what, scripts] of Object.entries(RINGS)) {
      it(`everybody can always go on: ${what}`, async () => {
        const { wrong, states, all } = await withStore((store) => everyOrder(store, scripts, runs.states ?? 5_000));
        expect(wrong).toBeUndefined();
        expect(states).toBeGreaterThan(10);
        if (runs.states === undefined) expect(all).toBe(true);
      }, 60_000);
    }

    it("everybody can always go on: random scripts", async () => {
      let done = 0;
      for (let seed = 1; done < runs.scripts; seed++) {
        const r = await withStore((store) => {
          const from = randomFrom(seed);
          const { pool, can } = store.transaction(() => somePoolOf(store, from));
          const scripts = Array.from({ length: 3 }, (): Script => (from.random(8) === 0 ? { steps: [{ keys: [from.pick(pool)], mode: "exclusive" }], escalates: true } : { steps: someSteps(from, pool, can, 1 + from.random(2)), silent: from.random(6) === 0 }));
          return everyOrder(store, scripts, runs.states ?? 400);
        });
        expect(r.wrong, `seed ${seed}`).toBeUndefined();
        if (r.all || runs.states !== undefined) done++; // the others are too large
      }
    }, 60_000);
    /** The resources must exist for their ranks to be known. everyOrder defines them again. */
    const somePoolOf = (store: Store, from: Random) => {
      for (const [key, rank] of NAMED) store.putResource({ key, rank, modes: ["exclusive", "shared"] });
      return somePool(store, from, 3);
    };
  });

  // ----- Random agents -----

  /**
   * Agents that do as the replies say, with everything that happens to agents, and an administrator who changes things in
   * the middle of a line. Then nothing new happens, and everyone who is still there must get done.
   */
  function walk(store: Store, seed: number): { wrong: string[]; seen: Record<string, number> } {
    interface Walker {
      id: string;
      steps: Want[];
      pos: number;
      /** It says that it waits. */
      declares: boolean;
      escalates: boolean;
      next: number;
      /** Says nothing until `next`. */
      quiet: boolean;
      rounds: number;
      /** Works for most of an hour with the first thing it gets. */
      slow: boolean;
      /** Crashed or revoked: it does nothing any more. `done`: it has nothing left to do. */
      state: "there" | "gone" | "done";
    }
    const from = randomFrom(seed);
    const { random, pick } = from;
    const w = world(store);
    const { clock, engine } = w;
    setUp(w);
    const chance = (n: number) => random(n) === 0;
    const [wrong, seen]: [string[], Record<string, number>] = [[], {}];
    const count = (what: string) => (seen[what] = (seen[what] ?? 0) + 1);
    const say = (what: string) => wrong.length < 5 && wrong.push(`${what} (seed ${seed}, ${(clock.now - T0) / SEC} s)`);
    const { pool, can } = somePool(store, from, 4 + random(2));
    if (chance(10)) engine.updateSettings({ waitQueue: "off" });

    // In some runs one agent works for most of an hour, and others wait patiently, and for more than half an hour.
    const patient = seed % 3 === 0;
    const joins = (): Walker => {
      const escalates = !patient && chance(7);
      const steps = escalates ? (chance(3) ? [] : [{ keys: [pick(pool)], mode: "exclusive" as const }]) : someSteps(from, pool, can, 1 + random(3));
      if (!escalates && chance(8)) steps.push({ keys: steps[0].keys, mode: "exclusive" }), (steps[0] = { ...steps[0], mode: "shared" }); // an upgrade
      return { id: w.agent("walker"), steps, pos: 0, declares: !chance(6), escalates, next: clock.now + random(90) * SEC, quiet: false, rounds: 1 + random(4), slow: false, state: "there" };
    };
    const walkers = Array.from({ length: 4 + random(3) }, joins);
    if (patient) {
      const paired = pool.filter((k) => pool.some((other) => can([k], other) || can([other], k)));
      const held = pick(paired.length > 0 ? paired : pool);
      const both = pool.filter((k) => k === held || can([k], held) || can([held], k)).filter((k, i, all) => all.slice(0, i).every((other) => can([other], k)));
      Object.assign(walkers[0], { steps: [{ keys: [held], mode: "exclusive" }], slow: true, next: clock.now });
      Object.assign(walkers[1], { steps: [{ keys: both, mode: "exclusive" }], declares: true, next: clock.now + MIN });
    }
    const there = () => walkers.filter((x) => x.state === "there");
    const leases = () => JSON.stringify(store.allLeases().sort((a, b) => a.fencingToken - b.fencingToken));
    const mine = (x: Walker) => store.leasesForAgent(x.id).filter((l) => !l.escalation);
    const letGo = (x: Walker) => {
      w.release(x.id);
      x.pos = 0;
    };
    const openClaims = (): Asked[] => there().flatMap((x) => (x.pos < x.steps.length ? [{ agentId: x.id, ...x.steps[x.pos] }] : []));

    /** Holds the line, as everyone sees it (docs/issues/014), against the rules. */
    const look = (should: ReturnType<typeof rules>) => {
      const { waits, kept = [] } = engine.state();
      const on = engine.settings().waitQueue === "on";
      const counting = new Map(should.counting.map((q) => [q.id, q]));
      for (const seen of waits) {
        const q = counting.get(seen.id);
        if (seen.place !== (q && q.behind.length + 1)) say(`shown: place ${seen.place}, and not ${q && q.behind.length + 1}`);
        if ((seen.next === true) !== (q?.way.length === 0)) say("shown: wrong about whose turn it is");
        if (seen.behind !== q?.behind[0]?.id) say("shown: behind the wrong wait");
        if ((seen.noPlace !== undefined) !== (on && !q)) say("shown: wrong about who has no place");
        if ((seen.noPlace === "quiet") !== (on && clock.now >= seen.askedAt + 2 * MIN)) say("shown: wrong about who is quiet");
        if ((seen.estimate === undefined) !== (on ? !q || q.way.length === 0 : seen.blockedBy.length === 0)) say("shown: an estimate too many or too few");
      }
      const free = pool.filter((key) => !store.allLeases().some((l) => !l.escalation && l.heartbeatAt + l.ttlMs > clock.now && should.overlap(l.key, key)));
      for (const key of pool) {
        const first = free.includes(key) ? should.counting.find((q) => q.keys.some((k) => should.overlap(k, key)) && should.kept(q, { keys: [key], mode: "exclusive" }).length > 0) : undefined;
        const shown = kept.find((k) => k.key === key);
        if (shown || store.getResource(key) || waits.some((o) => w.keysOf(o).includes(key))) if (shown?.waitId !== first?.id) say(`shown: ${key} is kept for ${shown?.agentId}, and not ${first?.agentId}`);
        if (shown && shown.mode !== first?.mode) say(`shown: ${key} is kept in the wrong mode`);
        // What a shared claim of an agent that holds nothing would get.
        const refused = should.counting.some((q) => should.kept(q, { keys: [key], mode: "shared" }).length > 0);
        if (shown) count(shown.shareable ? "shown as shareable" : "shown as not shareable");
        if (shown && shown.shareable !== (refused || !(store.getResource(key)?.modes ?? ["shared"]).includes("shared") ? undefined : true)) say(`shown: wrong about whether others can share ${key}`);
        if (first) count("shown as kept");
      }
    };

    /** Asks, and holds the answer against the rules. */
    const ask = (x: Walker, want: Want, declares = x.declares): Reply => {
      const [should, asked] = [rules(w), { agentId: x.id, ...want }];
      const { leases: inTheWay, ahead, older, wanted, place } = should.of(asked);
      look(should);
      const had = should.held(x.id);
      const line = (q: (typeof should.counting)[number]): typeof should.counting => q.behind.flatMap((y) => [y, ...line(y)]);
      for (const q of should.counting) {
        // Once each large wait ahead, directly or behind others, is thirty minutes old, only what overlaps one file or one named resource holds up a wait for it.
        const large = line(q).filter((y) => !oneThing(y.keys) && y.way.length > 0);
        if (!oneThing(q.keys) || large.some((y) => clock.now - y.since < 30 * MIN)) continue;
        if (large.length > 0 || q.floor.some((l) => !should.overlap(l.key, q.keys[0]))) say("rule: a large wait holds up one for a single thing");
        if (older.some((y) => !oneThing(y.keys) && y.way.length > 0 && clock.now - y.since >= 30 * MIN && should.wantsToo(y, q).length > 0)) count("not behind an old large one");
      }
      const r = w.ask(x.id, want.keys, { mode: want.mode, wait: declares, ttlMs: pick([6 * MIN, 12 * MIN, HOUR]) });
      count(r.status);
      if (r.status === "granted") {
        if (inTheWay.length > 0) say(`rule: ${want.keys} was granted over a lease`);
        if (ahead.length > 0) say(`rule: ${want.keys} was granted ahead of ${ahead.map((q) => q.agentId)}`);
        for (const q of older) {
          if (q.agentId === x.id || should.wantsToo(q, wanted).length === 0) continue;
          const [age, kept] = [clock.now - q.since, should.kept(q, wanted).length > 0];
          count(kept ? "passed" : age < 10 * MIN ? "not needed yet" : "not kept any more");
          if (kept && had.length === 0) say("rule: an agent that holds nothing passed a wait");
          const one = oneThing(q.keys);
          if ((one || (age >= 10 * MIN && age < 30 * MIN)) && had.every((h) => q.floor.every((l) => should.before(h, l)))) say("rule: a wait was passed for no reason");
        }
        if (place && w.waits().some((o) => o.id === place.id)) say("rule: a place was used, and the wait goes on");
      } else if (r.status === "conflict") {
        if (inTheWay.length === 0 && ahead.length === 0) say(`rule: ${want.keys} was refused for nothing`);
        if (r.holders.length > 0 !== inTheWay.length > 0) say("rule: the reply names the wrong holders");
        if (inTheWay.length === 0) count("kept for others");
        if (JSON.stringify((r.ahead ?? []).map((q) => q.next)) !== JSON.stringify(ahead.map((q) => q.way.length === 0))) say("rule: the reply is wrong about whose turn it is");
        if (JSON.stringify((r.ahead ?? []).map((q) => q.agentId)) !== JSON.stringify(ahead.map((q) => q.agentId))) say(`rule: ${want.keys} is behind ${ahead.map((q) => q.agentId)}, and not ${behindOf(r)}`);
        const on = engine.settings().waitQueue === "on";
        if (declares && placeOf(r) !== (on ? ahead.length + 1 : undefined)) say("rule: the place is wrong");
        if (!declares && r.wait) say("rule: a wait that nobody declared");
      }
      return r;
    };

    const takeOver = (x: Walker) => {
      const lease = pick(store.allLeases().filter((l) => l.agentId !== x.id && !l.escalation));
      const owner = walkers.find((o) => o.id === lease.agentId);
      const line = JSON.stringify(w.waits().filter((o) => o.agentId !== x.id).map((o) => o.id));
      const r = engine.takeover({ agentId: x.id, leaseId: lease.id, probeConfirmedFree: owner?.state !== "there", nonce: w.nonce() });
      if (r.status === "granted") count("takeover");
      if (r.status === "granted" && JSON.stringify(w.waits().filter((o) => o.agentId !== x.id).map((o) => o.id)) !== line) say("rule: a takeover changed the line");
    };

    const act = (x: Walker, calm: boolean) => {
      x.next = clock.now + (30 + random(40)) * SEC;
      x.quiet = false;
      if (!calm && (!patient || chance(20)) && misbehaves(x)) return;
      if (x.escalates) {
        const want = x.steps[x.pos];
        if (want && ask(x, want, true).status === "granted") w.release(x.id), x.pos++;
        const r = engine.escalate({ agentId: x.id, reason: "push", nonce: w.nonce() });
        count(`escalation ${r.status}`);
        if (r.status !== "granted") return;
        w.clock.now += MIN;
        w.release(x.id);
        x.state = "done";
        return;
      }
      const held = mine(x);
      if (x.steps.slice(0, x.pos).some((s) => s.keys.some((k) => !held.some((l) => l.key === k)))) letGo(x); // it lost a lease
      const want = x.steps[x.pos];
      if (!want) {
        letGo(x);
        if (calm || --x.rounds <= 0) x.state = "done";
        return;
      }
      const r = ask(x, want);
      if (r.status === "granted") {
        x.pos++;
        x.next = clock.now + (!calm && x.slow ? 45 * MIN : !calm && chance(4) ? random(25) * MIN : random(60) * SEC); // it works for a while
        x.slow = false;
      } else if (r.status === "rank_violation" || r.status === "upgrade_conflict") {
        x.steps = [{ keys: [...new Set(x.steps.flatMap((s) => s.keys))], mode: x.steps.some((s) => s.mode === "exclusive") ? "exclusive" : "shared" }];
        letGo(x);
      } else if (r.status === "conflict" && store.allLeases().some((l) => l.agentId !== x.id && !l.escalation) && chance(2)) takeOver(x);
    };

    /** What agents do besides asking for the next thing. True: that is all it does now. */
    const misbehaves = (x: Walker): boolean => {
      const own = w.waits().filter((o) => o.agentId === x.id);
      switch (random(26)) {
        case 0: // quiet for a while, and then back
          x.next = clock.now + (60 + random(8 * 60)) * SEC;
          x.quiet = true;
          count("quiet");
          return true;
        case 1:
          if (!chance(3)) return false;
          x.state = "gone";
          count("crash");
          return true;
        case 2:
        case 3: { // asks for something else, and forgets about it
          const other = { keys: [pick(pool)], mode: pick<LeaseMode>(["exclusive", "shared"]) };
          if (mine(x).some((l) => l.key === other.keys[0])) return false;
          if (ask(x, other, true).status === "granted") w.release(x.id, other.keys[0]);
          return false;
        }
        case 4:
        case 5: { // takes a part of what it waits for
          const want = x.steps[x.pos];
          if (x.escalates || !want || want.keys.length < 2) return false;
          if (ask(x, { ...want, keys: [pick(want.keys)] }).status === "granted") count("part of a batch");
          return true;
        }
        case 6:
          if (own.length > 0) engine.withdrawWait(x.id, pick(own).id), count("withdrawn");
          return false;
        case 7:
          if (mine(x).length === 0 && engine.signOff(x.id).status === "signed_off") count("sign-off"), (x.state = chance(2) ? "done" : "there");
          return true;
        case 8: { // a batch that can never be granted
          const bad = pick([["path:p/", "path:p/a"], ["path:p/**/x", "path:p/m/x"], ["path:q", "nope"], ["path:q", "path:../x"]]);
          const before = JSON.stringify(w.waits());
          const r = w.ask(x.id, [...bad, ...NAMED.map(([key]) => key)]);
          if (!["rank_violation", "unknown_resource", "invalid_key", "mode_not_allowed"].includes(r.status)) say(`rule: ${bad} got ${r.status}`);
          if (JSON.stringify(w.waits()) !== before) say("rule: a batch that can never be granted waits");
          count("impossible");
          return false;
        }
        default:
          return false;
      }
    };

    const administrator = () => {
      const [key, rank] = pick(NAMED);
      switch (random(260)) {
        case 0:
        case 1: {
          const before = [leases(), JSON.stringify(store.listWaits())];
          engine.updateSettings({ waitQueue: engine.settings().waitQueue === "on" ? "off" : "on" });
          if (leases() !== before[0] || JSON.stringify(store.listWaits()) !== before[1]) say("rule: the setting changed a lease or a wait");
          return count("switched");
        }
        case 2:
        case 3:
        case 4: // to the other end of the order, or back
          if (store.allLeases().some((l) => l.key === key)) return;
          engine.defineResource({ key, rank: store.getResource(key)!.rank === rank ? -rank : rank });
          return count("rank");
        case 5: {
          const { modes } = store.getResource(key)!;
          engine.defineResource({ key, rank: store.getResource(key)!.rank, modes: modes!.length === 1 ? ["exclusive", "shared"] : ["shared"] });
          return count("modes");
        }
        case 6: {
          const x = pick(walkers);
          if (x.state !== "there") return;
          engine.revokeAgent(x.id);
          x.state = "gone";
          return count("revoked");
        }
        case 7:
          if (!chance(3)) return;
          engine.applyRestore({ fence: 0, ledgerSeq: 0, revokedTokens: [], revokedAgents: [], unreadable: 0 }, { id: "r", target: { at: T0 }, reason: "test" }, { role: "operator" });
          if (w.waits().length > 0) say("rule: a restore left a wait");
          return count("restored");
        default:
          if (there().length < 5 && chance(3)) walkers.push(joins());
      }
    };

    const tick = (calm: boolean) => {
      clock.now += (10 + random(35)) * SEC;
      engine.expireStale();
      if (!calm) administrator();
      for (const x of there()) if (!x.quiet) engine.heartbeat(x.id);
      for (const x of there()) if (x.next <= clock.now) act(x, calm);
      const loop = ring(w, openClaims());
      if (loop) say(`ring: ${loop}`);
    };
    for (let i = 0; i < 110 && wrong.length === 0; i++) {
      if (patient && i === 10) for (const x of store.listWaits()) store.putWait({ ...x, since: x.since - 25 * MIN }); // as if that had passed
      tick(false);
    }
    // Nothing new happens. The administrator allows both modes again, or nobody could be granted one of them.
    for (const [key] of NAMED) engine.defineResource({ key, rank: store.getResource(key)!.rank });
    for (const end = clock.now + 6 * HOUR; there().length > 0 && clock.now < end && wrong.length === 0; ) tick(true);
    if (there().length > 0 && wrong.length === 0) say(`stuck: ${JSON.stringify(openClaims())}`);

    expect(w.faults).toEqual([]);
    expect(verifyStore(store, clock.now)).toMatchObject({ ok: true, violations: [] });
    return { wrong, seen };
  }

  describe("random agents", () => {
    it("never wait for each other, all get done, and get the answers that the rules give", async () => {
      const total: Record<string, number> = {};
      for (let seed = 1; seed <= runs.walks; seed++) {
        const { wrong, seen } = await withStore((store) => walk(store, seed));
        expect(wrong).toEqual([]);
        for (const [what, n] of Object.entries(seen)) total[what] = (total[what] ?? 0) + n;
      }
      // It did exercise them. The rare ones only show in many runs.
      const often = ["granted", "conflict", "kept for others", "rank_violation", "quiet", "part of a batch", "impossible", "withdrawn", "shown as kept", "shown as shareable", "shown as not shareable"];
      const rare = ["passed", "not needed yet", "not kept any more", "not behind an old large one", "escalated", "upgrade_conflict", "crash", "takeover", "sign-off", "switched", "rank", "modes", "revoked", "restored", "escalation granted", "escalation pending"];
      for (const what of runs.walks >= 40 ? [...often, ...rare] : often) expect(total[what] ?? 0, what).toBeGreaterThan(0);
    }, 120_000);
  });

  // ----- The setting, and faults -----

  describe("the setting", () => {
    test("is on until an administrator changes it, and is stored only then, also if it equals the default", (w) => {
      expect(DEFAULT_WAIT_QUEUE).toBe("on");
      expect(w.engine.settings().waitQueue).toBe(DEFAULT_WAIT_QUEUE);
      w.engine.updateSettings({ waiting: { pingAfterMs: 2 * MIN } });
      expect(w.store.getSetting("waitQueue")).toBeUndefined(); // so a new default would apply to it
      expect(w.engine.updateSettings({ waitQueue: "on" }, { role: "operator" })).toEqual({ status: "updated", waitQueue: "on" });
      expect(w.store.getSetting("waitQueue")).toBe("on"); // and to this one it would not
      expect(w.engine.updateSettings({ waitQueue: "on" })).toEqual({ status: "unchanged", waitQueue: "on" });
      expect(w.engine.updateSettings({ waitQueue: "off" })).toEqual({ status: "updated", waitQueue: "off" });
      expect(w.events("settings_changed").slice(1).map((e) => e.detail)).toEqual(["waitQueue: on (default) -> on", "waitQueue: on -> off"]);
      for (const bad of ["ON", "", true, null, 1, {}]) expect(() => w.engine.updateSettings({ waitQueue: bad, mergeGate: "required" })).toThrow(/waitQueue must be one of: on, off/);
      expect(w.engine.settings()).toMatchObject({ waitQueue: "off", mergeGate: "off" });
      w.store.putSetting("waitQueue", "sometimes"); // no longer valid
      expect(w.engine.settings().waitQueue).toBe(DEFAULT_WAIT_QUEUE);
    });

    test("takes effect in the middle of a line, both ways, and ends or changes no lease and no wait", (w, a, b, c, d) => {
      w.hold(d, "yy");
      w.hold(a, "zz");
      w.ask(b, "zz");
      w.clock.now += SEC;
      w.ask(c, "zz");
      w.release(a);
      const all = () => [w.store.allLeases(), w.store.listWaits()];
      const before = all();
      expect(behindOf(w.ask(c, "zz"))).toEqual([b]);
      w.engine.updateSettings({ waitQueue: "off" });
      expect(all()).toEqual(before);
      const [lease] = w.hold(c, "zz"); // whoever claims first
      const refused = w.ask(b, "zz");
      expect(refused).toMatchObject({ status: "conflict", holders: [{ agentId: c }], wait: { id: before[1][0].id } }); // it still waits, and is still seen
      expect(refused).not.toHaveProperty("ahead");
      expect(placeOf(refused)).toBeUndefined();
      expect(w.waits()).toEqual([expect.objectContaining({ agentId: b, blockedBy: [expect.objectContaining({ leaseId: lease.id })] })]);
      w.engine.updateSettings({ waitQueue: "on" });
      expect(w.store.allLeases().map((l) => l.id).sort()).toEqual([before[0][0].id, lease.id].sort());
      w.ask(a, "zz");
      w.release(c);
      expect(behindOf(w.ask(a, "zz"))).toEqual([b]); // the order from before
      expect(w.ask(b, "zz").status).toBe("granted");
    });
  });

  it("a fault in the queue code leaves the decision to the leases, and is reported", () =>
    withStore((store) => {
      let armed = false;
      const failing = new Proxy(store, {
        get(target, name) {
          const value = Reflect.get(target, name, target);
          if (typeof value !== "function") return value;
          return (...args: unknown[]) => {
            if (armed && /Wait/.test(String(name))) throw new Error("storage failed");
            return value.apply(target, args);
          };
        },
      });
      const w = world(store);
      w.engine = w.start(failing);
      setUp(w);
      const [a, b, c] = ["a", "b", "c"].map(w.agent);
      w.hold(a, "zz");
      w.ask(b, "zz");
      expect(w.ask(c, "zz", { wait: false })).toMatchObject({ ahead: [{ agentId: b }] });
      armed = true;
      expect(w.engine.claim({ agentId: c, key: "zz", nonce: "held", wait: {} })).toEqual({ status: "conflict", holders: [expect.objectContaining({ agentId: a })], wait: { notRecorded: "error" } });
      expect(w.engine.claimBatch({ agentId: c, keys: ["aa", "zz"], nonce: "batch" })).toMatchObject({ status: "conflict", failedKey: "zz" });
      expect(store.leasesForAgent(c)).toEqual([]);
      expect(w.engine.release(a, store.leasesForAgent(a)[0].id)).toBe(true);
      expect(w.engine.claim({ agentId: c, key: "zz", nonce: "free" }).status).toBe("granted"); // as without a queue
      expect(w.faults.length).toBeGreaterThan(0);
      armed = false;
      expect(store.listWaits()).toHaveLength(1); // b's, as it was
      expect(verifyStore(store, w.clock.now)).toMatchObject({ ok: true, violations: [] });
    }));

  describe("a fault in any step of the queue code leaves the decision to the leases, for one key and for a batch:", () => {
    type Steps = Record<"readLine" | "waitsAhead" | "showAhead" | "heldBack", (...args: never[]) => unknown>;
    const fail = () => {
      throw new Error("queue failed");
    };
    const STEPS: Record<string, (engine: Steps) => void> = {
      "reading the line": (engine) => (engine.readLine = fail),
      "finding who is ahead": (engine) => (engine.waitsAhead = fail),
      "listing them": (engine) => (engine.showAhead = fail),
      "finding the key that is kept": (engine) => {
        const { waitsAhead } = engine;
        engine.waitsAhead = (...args) => (waitsAhead.apply(engine, args) as object[]).map((x) => ({ ...x, kept: undefined }));
      },
      "writing the refusal": (engine) => (engine.heldBack = fail),
    };
    for (const [what, breakIt] of Object.entries(STEPS)) {
      it(what, () => withStore((store) => {
        const w = world(store);
        setUp(w);
        const [a, b, c] = ["a", "b", "c"].map(w.agent);
        w.hold(a, "zz");
        w.ask(b, "zz");
        breakIt(w.engine as unknown as Steps);
        for (const keys of ["zz", ["aa", "zz"]]) {
          w.faults.length = 0;
          const refused = w.ask(c, keys);
          expect(refused).toMatchObject({ status: "conflict", holders: [{ agentId: a }], wait: { id: expect.any(String) } }); // it is recorded all the same
          expect(refused).not.toHaveProperty("ahead");
          expect(placeOf(refused)).toBeUndefined();
          expect(w.faults).toHaveLength(1);
        }
        w.release(a);
        for (const keys of ["zz", ["aa", "zz"]]) {
          w.hold(c, keys); // b goes first, but nobody can tell
          w.release(c);
        }
        expect(verifyStore(store, w.clock.now)).toMatchObject({ ok: true, violations: [] });
      }));
    }
  });
}
