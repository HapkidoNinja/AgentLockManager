import { describe, expect, it as vitestIt } from "vitest";
import { CoordinationEngine } from "../src/core/engine";
import type { RestoreCarry } from "../src/core/restore";
import type { Store } from "../src/core/store";
import { HISTORY_FLOOR, HISTORY_TOKEN, MAX_WATCHED_HISTORY, replayLedger, type WatchedChanges } from "../src/core/token-history";
import { ESCALATION_KEY, type Lease, type LeaseMode, type LedgerEvent } from "../src/core/types";

/**
 * Declared fencing tokens in the merge check, and the token history that decides them (docs/issues/129).
 * Run over every Store implementation, like tests/engine.suite.ts.
 */
export function tokenHistorySuite(
  makeStore: () => Store | Promise<Store>,
  run: (fn: () => Promise<void>) => Promise<void> = (fn) => fn(),
): void {
  const MIN = 60_000;
  const HOUR = 60 * MIN;
  const DAY = 24 * HOUR;
  let clock = 0;
  let ids = 0;
  let n = 0;
  let store: Store;
  let engine: CoordinationEngine;
  const nonce = () => `n${++n}`;
  const open = () => new CoordinationEngine(store, () => clock, () => `id${++ids}`, { heartbeatIntervalMs: MIN, staleFactor: 3, defaultTtlMs: 15 * MIN });

  const setup = async () => {
    clock = 100 * DAY;
    ids = 0;
    store = await makeStore();
    engine = open();
    engine.defineResource({ key: "migrations", rank: 10 });
  };
  const it = (name: string, fn: () => void | Promise<void>) => vitestIt(name, () => run(async () => { await setup(); await fn(); }));

  const agent = (name: string) => engine.registerAgent(name).id;
  function claim(agentId: string, key: string, mode?: LeaseMode, ttlMs?: number): Lease {
    const r = engine.claim({ agentId, key, mode, ttlMs, nonce: nonce() });
    if (r.status !== "granted") throw new Error(`claim of ${key} by ${agentId}: ${r.status}`);
    return r.lease;
  }
  const release = (l: Lease) => expect(engine.release(l.agentId, l.id)).toBe(true);
  const fence = (l: Lease) => ({ key: l.key, fencingToken: l.fencingToken });
  const check = (agentId: string | undefined, paths: string[], ...declared: Lease[]) => engine.checkChange({ agentId, paths, fences: declared.map(fence) });

  describe("the two bugs", () => {
    it("too lenient: leaving the line out does not pass a change made under a lease that expired", () => {
      const [a, b] = [agent("a"), agent("b")];
      const mine = claim(a, "path:src/a.ts", "exclusive", MIN);
      clock += 2 * MIN;
      const theirs = claim(b, "path:src/a.ts");
      release(theirs); // the newer holder is done, so no live lease blocks
      expect(check(a, ["src/a.ts"], mine).ok).toBe(false);
      expect(check(a, ["src/a.ts"]).ok).toBe(false);
    });

    it("too strict: a token whose lease its agent released properly passes", () => {
      const a = agent("a");
      const mine = claim(a, "path:src/a.ts");
      release(mine);
      expect(check(a, ["src/a.ts"], mine)).toMatchObject({ ok: true, fences: [{ valid: true }] });
    });
  });

  describe("the release rule is not a new bypass", () => {
    it("another agent's exclusive lease blocks while live, and still fails after it ends until the owner revalidates", () => {
      const [a, b] = [agent("a"), agent("b")];
      const mine = claim(a, "path:src/a.ts");
      release(mine);
      expect(check(a, ["src/a.ts"], mine).ok).toBe(true);
      const theirs = claim(b, "path:src/");
      const live = check(a, ["src/a.ts"], mine);
      expect(live).toMatchObject({ ok: false, blocking: [{ lease: { agentId: b } }] });
      release(theirs);
      expect(check(a, ["src/a.ts"], mine)).toMatchObject({ ok: false, blocking: [], fences: [{ valid: false, problem: "needs_revalidation" }] });
      const again = claim(a, "path:src/a.ts");
      expect(check(a, ["src/a.ts"], again).ok).toBe(true);
      release(again);
      expect(check(a, ["src/a.ts"], again).ok).toBe(true);
    });

    it("the same with a shared lease passes once that lease ends", () => {
      const [a, b] = [agent("a"), agent("b")];
      const mine = claim(a, "path:src/a.ts");
      release(mine);
      const theirs = claim(b, "path:src/", "shared");
      expect(check(a, ["src/a.ts"], mine).ok).toBe(false);
      release(theirs);
      expect(check(a, ["src/a.ts"], mine).ok).toBe(true);
    });

    it("the same with an exclusive lease on other files passes", () => {
      const [a, b] = [agent("a"), agent("b")];
      const mine = claim(a, "path:src/");
      release(mine);
      const theirs = claim(b, "path:src/other.ts"); // under the declared key, but not a changed file
      expect(check(a, ["src/a.ts"], mine).ok).toBe(true);
      release(theirs);
      expect(check(a, ["src/a.ts"], mine).ok).toBe(true);
    });
  });

  // How a lease of `a` on src/a.ts can end, and what a declared token then says.
  const restoreWorkspace = (carry: Partial<RestoreCarry> = {}) =>
    engine.applyRestore(
      { fence: store.lastFencingToken(), ledgerSeq: store.ledgerBounds()?.maxSeq ?? 0, revokedTokens: [], revokedAgents: [], unreadable: 0, ...carry },
      { id: "r1", target: { at: clock }, reason: "test" },
      { role: "operator" },
    );
  const takeover = (agentId: string, l: Lease): Lease => {
    const r = engine.takeover({ agentId, leaseId: l.id, nonce: nonce(), probeConfirmedFree: true });
    if (r.status !== "granted") throw new Error(`takeover: ${r.status}`);
    return r.lease;
  };
  const escalate = (agentId: string): Lease => {
    const r = engine.escalate({ agentId, reason: "drop a table", nonce: nonce() });
    if (!("lease" in r)) throw new Error(`escalate: ${r.status}`);
    return r.lease;
  };

  describe("each row of the table", () => {
    it("live, this agent's, exactly this key: passes", () => {
      const a = agent("a");
      const mine = claim(a, "path:src/a.ts");
      expect(check(a, ["src/a.ts"], mine)).toMatchObject({ ok: true, fences: [{ ...fence(mine), valid: true }] });
      expect(check(a, ["src/a.ts"], mine).needsToken).toBeUndefined();
    });

    it("released by the agent, nothing granted since: passes", () => {
      const a = agent("a");
      const mine = claim(a, "path:src/a.ts");
      release(mine);
      expect(check(a, ["src/a.ts"], mine)).toMatchObject({ ok: true, fences: [{ ...fence(mine), valid: true, released: true }] });
    });

    it("released, then granted to another agent: needs revalidation, and says to whom and which files", () => {
      const [a, b] = [agent("a"), agent("b")];
      const mine = claim(a, "path:src/");
      release(mine);
      const theirs = claim(b, "path:src/a.ts");
      release(theirs);
      expect(check(a, ["src/a.ts", "src/b.ts"], mine)).toMatchObject({
        ok: false,
        fences: [{ valid: false, problem: "needs_revalidation", later: [{ ...fence(theirs), agentId: b, paths: ["src/a.ts"] }] }],
        needsToken: [{ path: "src/a.ts", reason: "refused" }, { path: "src/b.ts", reason: "refused" }],
      });
    });

    it("expired: before and after the sweep", () => {
      const a = agent("a");
      const mine = claim(a, "path:src/a.ts", "exclusive", MIN);
      clock += MIN;
      const answer = { ok: false, fences: [{ valid: false, problem: "expired" }] };
      expect(check(a, ["src/a.ts"], mine)).toMatchObject(answer);
      expect(engine.expireStale().expired).toHaveLength(1);
      expect(check(a, ["src/a.ts"], mine)).toMatchObject(answer);
    });

    it("ended because the agent was revoked: an outcome of its own", () => {
      // A revoked agent is not recognised, so a pull request naming it gets no_agent. The record still says why.
      const a = agent("a");
      const mine = claim(a, "path:src/a.ts");
      engine.revokeAgent(a);
      expect(engine.tokenHistory(mine.fencingToken)).toMatchObject({ status: "revoked", key: "path:src/a.ts", agentId: a, leaseId: mine.id });
      expect(check(a, ["src/a.ts"], mine)).toMatchObject({ ok: false, fences: [{ problem: "no_agent" }] });
      // The agent row is put back, as a restore can leave it: the token stays refused, as revoked.
      const { revokedAt: _, ...active } = store.getAgent(a)!;
      store.putAgent(active);
      expect(check(a, ["src/a.ts"], mine)).toMatchObject({ ok: false, fences: [{ problem: "revoked" }] });
    });

    it("ended by a restore: an outcome of its own", () => {
      const a = agent("a");
      const mine = claim(a, "path:src/a.ts");
      restoreWorkspace();
      expect(check(a, ["src/a.ts"], mine)).toMatchObject({ ok: false, fences: [{ problem: "restored" }] });
    });

    it("taken over, or claimed again while held: superseded, with the newer token, also once that ended", () => {
      const [a, b] = [agent("a"), agent("b")];
      const mine = claim(a, "path:src/a.ts");
      clock += 4 * MIN;
      const taken = takeover(b, mine);
      const answer = { ok: false, fences: [{ problem: "superseded", currentToken: taken.fencingToken }] };
      expect(check(a, ["src/a.ts"], mine)).toMatchObject(answer);
      release(taken);
      expect(check(a, ["src/a.ts"], mine)).toMatchObject(answer);

      const first = claim(a, "path:lib/");
      const second = claim(a, "path:lib/");
      expect(second.id).toBe(first.id);
      expect(check(a, ["lib/x.ts"], first)).toMatchObject({ ok: false, fences: [{ problem: "superseded", currentToken: second.fencingToken }] });
      expect(check(a, ["lib/x.ts"], second).ok).toBe(true);
      release(second);
      expect(check(a, ["lib/x.ts"], first).ok).toBe(false);
      expect(check(a, ["lib/x.ts"], second).ok).toBe(true);
    });

    it("another agent's token, live and released", () => {
      const [a, b] = [agent("a"), agent("b")];
      const theirs = claim(b, "path:src/a.ts");
      expect(check(a, ["src/a.ts"], theirs)).toMatchObject({ ok: false, fences: [{ problem: "not_yours" }] });
      release(theirs);
      expect(check(a, ["src/a.ts"], theirs)).toMatchObject({ ok: false, fences: [{ problem: "not_yours" }] });
    });

    it("a token for another key of the same agent, wider or narrower", () => {
      const a = agent("a");
      const mine = claim(a, "path:src/a.ts");
      for (const key of ["path:src/", "path:src/b.ts", "migrations"]) {
        expect(engine.checkChange({ agentId: a, paths: ["src/a.ts"], fences: [{ key, fencingToken: mine.fencingToken }] })).toMatchObject({ ok: false, fences: [{ problem: "wrong_key" }] });
      }
    });

    it("a token ALM has no record of", () => {
      const a = agent("a");
      const mine = claim(a, "path:src/a.ts");
      for (const fencingToken of [mine.fencingToken + 1, 0, -1]) {
        expect(engine.checkChange({ agentId: a, paths: ["src/a.ts"], fences: [{ key: mine.key, fencingToken }] })).toMatchObject({ ok: false, fences: [{ problem: "no_record" }] });
      }
    });
  });

  describe("a missing token", () => {
    const ends: Record<string, (l: Lease, b: string) => void> = {
      "is live": () => {},
      "was released": (l) => release(l),
      "expired and was not swept": () => { clock += 16 * MIN; },
      "expired and was swept": () => { clock += 16 * MIN; engine.expireStale(); },
      "was taken over": (l, b) => { clock += 4 * MIN; release(takeover(b, l)); },
      "ended by a restore": () => { restoreWorkspace(); },
      "ended with the agent's revocation": (l) => {
        const row = { ...store.getAgent(l.agentId)! };
        engine.revokeAgent(l.agentId);
        store.putAgent(row);
      },
    };
    for (const [how, end] of Object.entries(ends)) {
      for (const mode of ["exclusive", "shared"] as const) {
        it(`fails when the agent's ${mode} lease ${how}`, () => {
          const [a, b] = [agent("a"), agent("b")];
          const mine = claim(a, "path:src/", mode);
          end(mine, b);
          expect(check(a, ["src/a.ts", "README.md"])).toMatchObject({ ok: false, blocking: [], fences: [], needsToken: [{ path: "src/a.ts", reason: "missing" }] });
        });
      }
    }

    it("suggests a token only if it would pass", () => {
      const [a, b] = [agent("a"), agent("b")];
      const mine = claim(a, "path:src/");
      expect(check(a, ["src/a.ts"]).needsToken).toEqual([{ path: "src/a.ts", reason: "missing", use: fence(mine) }]);
      release(mine);
      expect(check(a, ["src/a.ts"]).needsToken![0].use).toEqual(fence(mine));
      release(claim(b, "path:src/a.ts"));
      expect(check(a, ["src/a.ts"]).needsToken).toEqual([{ path: "src/a.ts", reason: "missing" }]);
      release(claim(a, "path:src/a.ts", "shared"));
      expect(check(a, ["src/a.ts"]).needsToken![0].use).toBeUndefined();
    });

    it("is judged per file: every leased file needs one", () => {
      const a = agent("a");
      const one = claim(a, "path:src/a.ts");
      const two = claim(a, "path:src/b.ts");
      expect(check(a, ["src/a.ts", "src/b.ts"], one)).toMatchObject({ ok: false, needsToken: [{ path: "src/b.ts", use: fence(two) }] });
      expect(check(a, ["src/a.ts", "src/b.ts"], one, two).ok).toBe(true);
    });

    it("is not asked for on a file nobody, or only another agent, has leased", () => {
      const [a, b] = [agent("a"), agent("b")];
      release(claim(b, "path:src/a.ts"));
      expect(check(a, ["src/a.ts", "README.md"])).toMatchObject({ ok: true, unleasedPaths: 2 });
    });

    it("is not asked for when the pull request names no recognised agent", () => {
      const a = agent("a");
      release(claim(a, "path:src/a.ts"));
      expect(check(undefined, ["src/a.ts"]).ok).toBe(true);
      expect(check("nobody", ["src/a.ts"])).toMatchObject({ ok: true, actor: { status: "unknown_agent" } });
    });

    it("is not asked for because the agent once held an escalation", () => {
      const a = agent("a");
      const e = escalate(a);
      expect(check(a, ["src/a.ts"]).ok).toBe(true);
      expect(check(a, ["src/a.ts"], e).ok).toBe(true);
      release(e);
      expect(check(a, ["src/a.ts"]).ok).toBe(true);
    });
  });

  describe("later grants", () => {
    it("cover directory and glob keys, and only the files both keys cover", () => {
      const [a, b] = [agent("a"), agent("b")];
      const mine = claim(a, "path:src/**/*.ts");
      release(mine);
      expect(check(a, ["src/x/a.ts"], mine).ok).toBe(true);
      release(claim(b, "path:src/x/*.md"));
      expect(check(a, ["src/x/a.ts"], mine).ok).toBe(true);
      const theirs = claim(b, "path:src/x/");
      release(theirs);
      expect(check(a, ["src/x/a.ts"], mine)).toMatchObject({ ok: false, fences: [{ problem: "needs_revalidation" }] });
      expect(check(a, ["src/y/a.ts"], mine).ok).toBe(true); // theirs does not cover this one
    });

    it("count when they came from a takeover or an escalation, not when they are the agent's own", () => {
      const [a, b, c] = [agent("a"), agent("b"), agent("c")];
      const mine = claim(a, "path:src/a.ts");
      release(mine);
      release(claim(a, "path:src/a.ts")); // its own
      expect(check(a, ["src/a.ts"], mine).ok).toBe(true);
      const shared = claim(b, "path:src/a.ts", "shared");
      clock += 4 * MIN;
      release(takeover(c, shared)); // a shared lease taken over stays shared
      expect(check(a, ["src/a.ts"], mine).ok).toBe(true);
      const pending = claim(c, "migrations");
      const e = escalate(b);
      expect(e.fencingToken).toBe(0);
      expect(check(a, ["src/a.ts"], mine).ok).toBe(true); // pending: not granted yet
      release(pending);
      const active = escalate(b);
      expect(active.fencingToken).toBeGreaterThan(0);
      release(active);
      expect(check(a, ["src/a.ts"], mine)).toMatchObject({ ok: false, fences: [{ problem: "needs_revalidation", later: [{ key: ESCALATION_KEY, agentId: b }] }] });
      const again = claim(a, "path:src/a.ts");
      release(again);
      const taken = claim(b, "path:src/a.ts");
      clock += 4 * MIN;
      release(takeover(c, taken));
      expect(check(a, ["src/a.ts"], again)).toMatchObject({ ok: false, fences: [{ later: [{ agentId: b }, { agentId: c }] }] });
    });

    it("of unknown mode count as exclusive", () => {
      const [a, b] = [agent("a"), agent("b")];
      const mine = claim(a, "path:src/a.ts");
      release(mine);
      const theirs = claim(b, "path:src/a.ts", "shared");
      release(theirs);
      expect(check(a, ["src/a.ts"], mine).ok).toBe(true);
      fromOldLedger((e) => (e.leaseId === theirs.id ? { ...e, mode: undefined } : e));
      expect(check(a, ["src/a.ts"], mine)).toMatchObject({ ok: false, fences: [{ problem: "needs_revalidation" }] });
    });
  });

  describe("shared leases and unknown modes", () => {
    it("a shared token on a changed file passes the table but does not cover the file, live and released", () => {
      const a = agent("a");
      const mine = claim(a, "path:src/a.ts", "shared");
      const answer = {
        ok: false,
        fences: [{ valid: true, readOnly: { mode: "shared", paths: ["src/a.ts"] } }],
        needsToken: [{ path: "src/a.ts", reason: "read_only" }],
      };
      expect(check(a, ["src/a.ts"], mine)).toMatchObject(answer);
      release(mine);
      expect(check(a, ["src/a.ts"], mine)).toMatchObject(answer);
      const write = claim(a, "path:src/");
      expect(check(a, ["src/a.ts"], mine, write).ok).toBe(true);
    });

    it("a shared token on a file that did not change is no failure", () => {
      const a = agent("a");
      const read = claim(a, "path:docs/", "shared");
      const write = claim(a, "path:src/a.ts");
      expect(check(a, ["src/a.ts"], read, write).ok).toBe(true);
      release(read);
      expect(check(a, ["src/a.ts"], read, write).ok).toBe(true);
      expect(check(a, ["README.md"], read).ok).toBe(true);
    });

    it("a token of unknown mode does not cover a changed file", () => {
      const a = agent("a");
      const mine = claim(a, "path:src/a.ts");
      release(mine);
      fromOldLedger((e) => ({ ...e, mode: undefined }));
      expect(engine.tokenHistory(mine.fencingToken)).toMatchObject({ status: "released" });
      expect(engine.tokenHistory(mine.fencingToken)).not.toHaveProperty("mode");
      expect(check(a, ["src/a.ts"], mine)).toMatchObject({ ok: false, fences: [{ valid: true, readOnly: { mode: "unknown" } }], needsToken: [{ reason: "read_only" }] });
    });
  });

  describe("tokenHistory: one lookup by token, for any key (used by docs/issues/130)", () => {
    it("answers for keys that are not paths, and for escalations", () => {
      const a = agent("a");
      const m = claim(a, "migrations", "exclusive", MIN);
      expect(engine.tokenHistory(m.fencingToken)).toEqual({ status: "live", fencingToken: m.fencingToken, key: "migrations", agentId: a, leaseId: m.id, mode: "exclusive", grantedAt: clock });
      const granted = clock;
      clock += 2 * MIN;
      // Past its TTL, not swept: expired, when it lapsed. The sweep records when it ran.
      expect(engine.tokenHistory(m.fencingToken)).toMatchObject({ status: "expired", endedAt: granted + MIN });
      engine.expireStale();
      expect(engine.tokenHistory(m.fencingToken)).toMatchObject({ status: "expired", key: "migrations", leaseId: m.id, endedAt: clock });

      const e = escalate(a);
      expect(engine.tokenHistory(e.fencingToken)).toMatchObject({ status: "live", key: ESCALATION_KEY, agentId: a, leaseId: e.id, mode: "exclusive" });
      release(e);
      expect(engine.tokenHistory(e.fencingToken)).toMatchObject({ status: "released", key: ESCALATION_KEY });
    });

    it("says no_record for a token never issued, and 0, which a pending escalation has", () => {
      const [a, b] = [agent("a"), agent("b")];
      claim(a, "migrations");
      expect(escalate(b).fencingToken).toBe(0);
      for (const t of [0, 999]) expect(engine.tokenHistory(t)).toEqual({ status: "no_record", fencingToken: t });
    });

    it("rolls back with the change it records", () => {
      const a = agent("a");
      const mine = claim(a, "path:src/a.ts");
      expect(() => store.transaction(() => { engine.release(a, mine.id); throw new Error("boom"); })).toThrow("boom");
      expect(engine.tokenHistory(mine.fencingToken).status).toBe("live");
    });
  });

  describe("an existing workspace", () => {
    /** Runs `fn` as a version without a history would: it writes ledger rows and no history. */
    const rolledBack = (fn: () => void) => {
      const current = engine;
      const unread = new Set<PropertyKey>(["putFenceRecord", "putGrantSpan", "deleteFenceRecords", "deleteGrantSpans"]);
      const old = new Proxy(store, {
        get(target, name) {
          if (unread.has(name)) return () => {};
          if (name === "putMeta") return (m: string, v: number) => { if (!m.startsWith("history_")) target.putMeta(m, v); };
          const v = Reflect.get(target, name) as unknown;
          return typeof v === "function" ? v.bind(target) : v;
        },
      });
      engine = new CoordinationEngine(old, () => clock, () => `id${++ids}`, { heartbeatIntervalMs: MIN, staleFactor: 3, defaultTtlMs: 15 * MIN });
      fn();
      engine = current;
    };

    it("gets the same history from its ledger as one that recorded it all along", () => {
      const [a, b] = [agent("a"), agent("b")];
      release(claim(a, "path:src/"));
      claim(a, "path:src/a.ts");
      claim(a, "path:src/a.ts");
      const old = claim(b, "path:lib/", "shared", MIN);
      clock += 2 * MIN;
      engine.expireStale();
      claim(a, "path:zed/", "exclusive", 20 * MIN);
      const held = claim(b, "path:x/", "exclusive", 20 * MIN);
      clock += 4 * MIN;
      const c = agent("c");
      takeover(c, held);
      const before = historyOf();
      expect(before.floor).toBe(0);
      expect(engine.tokenHistory(old.fencingToken).status).toBe("expired");
      fromOldLedger((e) => e);
      expect(historyOf()).toEqual(before);
      // Once only: a later open changes nothing.
      expect(replayLedger(store)).toBe(false);
      expect(historyOf()).toEqual(before);
    });

    it("an interrupted build leaves nothing behind and runs again", () => {
      const a = agent("a");
      for (let i = 0; i < 50; i++) release(claim(a, `path:f${i}`));
      const before = historyOf();
      const rows = store.readLedger(0, 1000);
      forgetHistory();
      let puts = 0;
      const broken = new Proxy(store, {
        get(target, name) {
          if (name === "getMeta") return (m: string) => (m === HISTORY_FLOOR ? undefined : target.getMeta(m));
          if (name === "putFenceRecord") return (r: Parameters<Store["putFenceRecord"]>[0]) => { if (++puts === 20) throw new Error("stopped"); target.putFenceRecord(r); };
          const v = Reflect.get(target, name) as unknown;
          return typeof v === "function" ? v.bind(target) : v;
        },
      });
      expect(() => store.transaction(() => replayLedger(broken))).toThrow("stopped");
      expect(historyOf().records.size).toBe(0);
      expect(rows).toHaveLength(store.readLedger(0, 1000).length);
      fromOldLedger((e) => e);
      expect(historyOf()).toEqual(before);
    });

    it("an old takeover without `previous`: the taken token's end is not known, so it fails", () => {
      const [a, b] = [agent("a"), agent("b")];
      const mine = claim(a, "path:src/a.ts");
      clock += 4 * MIN;
      release(takeover(b, mine));
      fromOldLedger((e) => ({ ...e, previous: undefined }));
      expect(engine.tokenHistory(mine.fencingToken).status).toBe("unrecorded");
      expect(check(a, ["src/a.ts"], mine)).toMatchObject({ ok: false, fences: [{ problem: "history_incomplete" }] });
    });

    it("where older rows are gone, a released token fails and a live one still passes", () => {
      const [a, b] = [agent("a"), agent("b")];
      const released = claim(a, "path:src/a.ts");
      release(released);
      const gone = claim(b, "path:src/a.ts");
      release(gone);
      const live = claim(a, "path:lib/");
      fromOldLedger((e) => (e.leaseId === gone.id || e.leaseId === live.id ? undefined : e));
      expect(store.getMeta(HISTORY_FLOOR)).toBe(gone.fencingToken);
      expect(check(a, ["src/a.ts"], released)).toMatchObject({ ok: false, fences: [{ problem: "history_incomplete" }] });
      expect(check(a, ["lib/x.ts"], live).ok).toBe(true); // from the lease itself: its grant row is gone
      release(live);
      expect(check(a, ["lib/x.ts"], live).ok).toBe(true); // issued after everything that is missing
    });

    describe("rolled back to a version without a history, then deployed again", () => {
      it("learns what happened meanwhile from the ledger, once", () => {
        const [a, b] = [agent("a"), agent("b")];
        const mine = claim(a, "path:src/a.ts");
        release(mine);
        const kept = claim(a, "path:lib/");
        let later!: Lease;
        rolledBack(() => {
          release(later = claim(b, "path:src/"));
          release(claim(a, "path:zed/z.ts"));
          release(kept);
        });
        expect(store.transaction(() => replayLedger(store))).toBe(true);
        expect(check(a, ["src/a.ts"], mine)).toMatchObject({ ok: false, fences: [{ problem: "needs_revalidation", later: [{ fencingToken: later.fencingToken }] }] });
        expect(check(a, ["zed/z.ts"])).toMatchObject({ ok: false, needsToken: [{ path: "zed/z.ts" }] });
        expect(check(a, ["lib/x.ts"], kept).ok).toBe(true);
        expect(store.getMeta(HISTORY_FLOOR)).toBe(0);
        const before = historyOf();
        expect(replayLedger(store)).toBe(false);
        expect(historyOf()).toEqual(before);
      });

      it("where the ledger lost those rows too, a released token from before fails", () => {
        const [a, b] = [agent("a"), agent("b")];
        const mine = claim(a, "path:src/a.ts");
        release(mine);
        let later!: Lease;
        rolledBack(() => release(later = claim(b, "path:src/")));
        store.deleteLedgerRows(store.readLedger(0, 1000).filter((e) => e.leaseId === later.id).map((e) => e.seq!));
        expect(store.transaction(() => replayLedger(store))).toBe(true);
        expect(check(a, ["src/a.ts"], mine)).toMatchObject({ ok: false, fences: [{ problem: "history_incomplete" }] });
      });

      it("until it has caught up, released tokens fail, also those granted since, and nothing is recorded past the gap", () => {
        const [a, b] = [agent("a"), agent("b")];
        const mine = claim(a, "path:src/a.ts");
        release(mine);
        rolledBack(() => release(claim(b, "path:src/")));
        const held = claim(a, "path:lib/");
        const done = claim(a, "path:zed/");
        release(done);
        for (const [path, lease] of [["src/a.ts", mine], ["zed/z.ts", done], ["lib/x.ts", held]] as const) expect(check(a, [path], lease).ok).toBe(false);
        expect(store.transaction(() => replayLedger(store))).toBe(true);
        expect(check(a, ["src/a.ts"], mine).fences[0].problem).toBe("needs_revalidation");
        expect(check(a, ["zed/z.ts"], done).ok).toBe(true);
        expect(check(a, ["lib/x.ts"], held).ok).toBe(true);
      });
    });

    describe("while the history is not complete", () => {
      /** The two ways to get there. Each leaves a workspace where `a` leased src/a.ts and released it, and no build has succeeded since. */
      const states: Record<string, () => Promise<{ a: string; b: string; mine: Lease }>> = {
        "a failed first build": async () => {
          store = await makeStore();
          engine = open();
          let made!: { a: string; b: string; mine: Lease };
          rolledBack(() => {
            const [a, b] = [agent("a"), agent("b")];
            release(claim(a, "path:src/a.ts"));
            made = { a, b, mine: claim(a, "path:lib/") };
          });
          return made;
        },
        "a rollback that has not caught up": async () => {
          const [a, b] = [agent("a"), agent("b")];
          release(claim(a, "path:src/a.ts"));
          const mine = claim(a, "path:lib/");
          rolledBack(() => release(claim(b, "path:other/")));
          return { a, b, mine };
        },
      };
      for (const [name, state] of Object.entries(states)) {
        it(`after ${name}, a change by a recognised agent fails, whatever it declares`, async () => {
          const { a, mine } = await state();
          const building = { ok: false, buildingHistory: true, actor: { status: "recognised" }, blocking: [], fences: [] };
          const none = check(a, ["src/a.ts"]);
          expect(none).toMatchObject(building);
          expect(none).not.toHaveProperty("needsToken"); // which files need one is not known, so none is named
          expect(check(a, ["never/leased.ts"])).toMatchObject(building);
          expect(check(a, ["lib/x.ts"], mine)).toMatchObject(building); // nor is a declared token judged
          // Once it is built, the check is judged as usual.
          expect(store.transaction(() => replayLedger(store))).toBe(true);
          const after = check(a, ["src/a.ts"]);
          expect(after).toMatchObject({ ok: false, needsToken: [{ path: "src/a.ts", reason: "missing" }] });
          expect(after).not.toHaveProperty("buildingHistory");
          expect(check(a, ["never/leased.ts"]).ok).toBe(true);
          expect(check(a, ["lib/x.ts"], mine).ok).toBe(true);
        });

        it(`after ${name}, a change with no recognised agent is judged by the live leases alone`, async () => {
          const { mine } = await state();
          for (const who of [undefined, "ghost"]) {
            const free = check(who, ["src/a.ts"]);
            expect(free).toMatchObject({ ok: true, blocking: [] });
            expect(free).not.toHaveProperty("buildingHistory");
            expect(check(who, ["lib/x.ts"])).toMatchObject({ ok: false, blocking: [{ lease: { id: mine.id } }] });
          }
        });

        it(`after ${name}, another agent's live lease still blocks and is named`, async () => {
          const { b, mine } = await state();
          expect(check(b, ["lib/x.ts"])).toMatchObject({ ok: false, buildingHistory: true, blocking: [{ lease: { id: mine.id } }] });
        });
      }

      it("a new workspace that never issued a token is complete", async () => {
        store = await makeStore();
        engine = open();
        let a!: string;
        rolledBack(() => void (a = agent("a"))); // its rows carry no history, and none is missing
        const r = check(a, ["src/a.ts"]);
        expect(r.ok).toBe(true);
        expect(r).not.toHaveProperty("buildingHistory");
      });

      it("a restore into a workspace that never issued a token leaves it complete", async () => {
        store = await makeStore();
        engine = open();
        restoreWorkspace({ fence: 7, ledgerSeq: 20 });
        const a = agent("a");
        expect(check(a, ["src/a.ts"]).ok).toBe(true);
        const mine = claim(a, "path:src/a.ts");
        expect(mine.fencingToken).toBe(8);
        release(mine);
        expect(check(a, ["src/a.ts"], mine).ok).toBe(true);
      });
    });

    vitestIt("stores nothing in an empty workspace, and records from the first token in one without any", () => run(async () => {
      const fresh = await makeStore();
      expect(replayLedger(fresh)).toBe(false);
      expect(fresh.getMeta(HISTORY_FLOOR)).toBeUndefined();
      fresh.putAgent({ id: "a", name: "a", registeredAt: 1 }); // its ledger rows may be pruned already
      expect(replayLedger(fresh)).toBe(false);
      expect(fresh.getMeta(HISTORY_FLOOR)).toBe(0);
    }));
  });

  it("after a restore that lost rows, a token from before it cannot show what happened since", () => {
    const [a, b] = [agent("a"), agent("b")];
    const mine = claim(a, "path:src/a.ts");
    release(mine);
    const carried = mine.fencingToken + 5; // five grants that the restored state knows nothing of
    restoreWorkspace({ fence: carried, ledgerSeq: store.ledgerBounds()!.maxSeq + 20 });
    expect(check(a, ["src/a.ts"], mine)).toMatchObject({ ok: false, fences: [{ problem: "history_incomplete" }] });
    expect(engine.checkChange({ agentId: a, paths: ["src/a.ts"], fences: [{ key: mine.key, fencingToken: carried }] }).fences[0].problem).toBe("no_record");
    const again = claim(a, "path:src/a.ts");
    expect(again.fencingToken).toBeGreaterThan(carried);
    release(again);
    release(claim(b, "path:lib/"));
    expect(check(a, ["src/a.ts"], again).ok).toBe(true);
  });

  describe("retention", () => {
    /** One watched pull request: its agent, changed files and declared tokens. */
    const watching = (agentId: string, paths: string[], ...declared: Lease[]): WatchedChanges => ({
      fences: declared.map((l) => ({ agentId, fencingToken: l.fencingToken })),
      covers: (who, key) => who === agentId && paths.some((p) => p === key.slice(5) || (key.endsWith("/") && p.startsWith(key.slice(5)))),
    });
    const prune = (watched?: WatchedChanges) => {
      let dropped = false;
      for (let i = 0; i < 500; i++) {
        const r = engine.pruneRetention({ watched });
        dropped ||= r.historyDropped === true;
        const due = engine.nextPruneAt();
        if (due === undefined || (!r.more && due > clock)) return dropped;
        clock = Math.max(clock, due);
      }
      throw new Error("retention never settled");
    };

    it("drops history with the ledger's age limit: a declared token fails, a file with no history needs none", () => {
      const a = agent("a");
      const mine = claim(a, "path:src/a.ts");
      release(mine);
      clock += 40 * DAY;
      prune();
      expect(historyOf()).toMatchObject({ records: new Map(), spans: [] });
      expect(check(a, ["src/a.ts"], mine)).toMatchObject({ ok: false, fences: [{ problem: "no_record" }] });
      expect(check(a, ["src/a.ts"]).ok).toBe(true);
    });

    it("keeps what live leases need", () => {
      const [a, b] = [agent("a"), agent("b")];
      const mine = claim(a, "path:src/a.ts", "exclusive", 7 * DAY);
      for (let i = 0; i < 8; i++) { clock += 5 * DAY; engine.heartbeat(a); }
      release(claim(b, "path:other"));
      prune();
      expect(check(a, ["src/a.ts"], mine).ok).toBe(true);
      expect(check(a, ["src/a.ts"]).ok).toBe(false);
    });

    it("never changes the answer for a watched pull request", () => {
      const [a, b, c] = [agent("a"), agent("b"), agent("c")];
      release(claim(b, "path:src/old.ts")); // before every declared token: not needed
      const good = claim(a, "path:src/a.ts");
      release(good);
      const stale = claim(a, "path:src/b.ts");
      release(stale);
      release(claim(b, "path:src/b.ts"));
      const undeclared = claim(a, "path:src/c.ts", "shared");
      release(undeclared);
      release(claim(c, "path:src/zzz.ts"));
      const files = ["src/a.ts", "src/b.ts", "src/c.ts"];
      const ask = (...l: Lease[]) => { const { checkedAt: _, ...r } = check(a, files, ...l); return r; };
      const sets = [[good], [good, stale], [stale], []];
      for (const set of sets) {
        const before = ask(...set);
        clock += 40 * DAY;
        prune(watching(a, files, ...set));
        expect(ask(...set)).toEqual(before);
      }
    });

    it("a pull request opened after the history went cannot pass on an old token", () => {
      const [a, b] = [agent("a"), agent("b")];
      const mine = claim(a, "path:src/a.ts");
      release(mine);
      clock += 20 * DAY;
      release(claim(b, "path:src/a.ts"));
      clock += 15 * DAY; // only the first is past the limit
      prune();
      expect(check(a, ["src/a.ts"], mine)).toMatchObject({ ok: false, fences: [{ problem: "no_record" }] });
    });

    it("past the fixed limit the oldest go: the tokens that need them fail as history_incomplete, and no file loses its need for one", () => {
      const [a, b] = [agent("a"), agent("b")];
      const mine = claim(a, "path:src/a.ts");
      release(mine);
      const newer = claim(a, "path:src/b.ts");
      release(newer);
      // More later grants by another agent than a watched pull request may keep, on files it does not change.
      store.transaction(() => {
        const seq = store.ledgerBounds()!.maxSeq;
        const base = store.lastFencingToken();
        for (let i = 1; i <= MAX_WATCHED_HISTORY + 10; i++) {
          store.putGrantSpan({ prefix: `gen/${i}`, key: `path:gen/${i}`, agentId: b, lastToken: base + i, lastExclusive: base + i, seq, at: clock });
        }
        store.raiseFencingFloor(base + MAX_WATCHED_HISTORY + 10);
        store.putMeta(HISTORY_TOKEN, base + MAX_WATCHED_HISTORY + 10);
      });
      const files = ["src/a.ts", "src/b.ts"];
      expect(check(a, files, mine, newer).ok).toBe(true);
      clock += 40 * DAY;
      const watched = watching(a, files, mine, newer);
      expect(prune(watched)).toBe(true);
      expect(historyOf().spans.length).toBeLessThanOrEqual(MAX_WATCHED_HISTORY + 1);
      expect(check(a, files, mine, newer)).toMatchObject({ ok: false, fences: [{ problem: "history_incomplete" }, { problem: "history_incomplete" }] });
      expect(check(a, files).needsToken).toHaveLength(2);
      const again = [claim(a, "path:src/a.ts"), claim(a, "path:src/b.ts")];
      expect(check(a, files, ...again).ok).toBe(true);
      expect(prune(watching(a, files, ...again))).toBe(false); // settles
    });

    it("an agent whose own leases were dropped at the limit still needs a token", () => {
      const a = agent("a");
      store.transaction(() => {
        const seq = store.ledgerBounds()!.maxSeq;
        for (let i = 1; i <= MAX_WATCHED_HISTORY + 10; i++) {
          store.putGrantSpan({ prefix: `src/${i}`, key: `path:src/${i}`, agentId: a, lastToken: i, lastExclusive: i, seq, at: clock });
        }
        store.raiseFencingFloor(MAX_WATCHED_HISTORY + 10);
        store.putMeta(HISTORY_TOKEN, MAX_WATCHED_HISTORY + 10);
      });
      const watched: WatchedChanges = { fences: [], covers: (who) => who === a };
      clock += 40 * DAY;
      expect(check(a, ["src/1"]).ok).toBe(false);
      expect(prune(watched)).toBe(true);
      expect(historyOf().spans.length).toBeLessThanOrEqual(MAX_WATCHED_HISTORY + 1);
      expect(check(a, ["src/1"])).toMatchObject({ ok: false, needsToken: [{ path: "src/1", reason: "missing" }] });
      // What stands for them is not dropped in turn, so later runs drop nothing more and no check is repeated for it.
      for (let i = 0; i < 3; i++) {
        clock += 2 * DAY;
        expect(prune(watched)).toBe(false);
      }
      expect(check(a, ["src/1"]).ok).toBe(false);
    });
  });

  // ----- Existing workspaces -----

  /** Rebuilds the history from the ledger alone, its rows first changed by `edit` as an older version would have written them. */
  function fromOldLedger(edit: (e: LedgerEvent) => LedgerEvent | undefined): void {
    const rows = store.readLedger(0, 100_000);
    const real = store;
    // The same store, as before the upgrade: the old rows in place of the new, and no history.
    const old = rows.flatMap((e) => edit(e) ?? []);
    forgetHistory();
    const view = new Proxy(real, {
      get(target, name) {
        if (name === "readLedger") return (since = 0, limit = 500) => old.filter((e) => e.seq! > since).slice(0, limit);
        if (name === "getMeta") return (meta: string) => (meta === HISTORY_FLOOR ? undefined : target.getMeta(meta));
        const v = Reflect.get(target, name) as unknown;
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    expect(real.transaction(() => replayLedger(view))).toBe(true);
  }
  type Rows = { records: Map<number, unknown>; spans: unknown[]; floor: number | undefined };
  const historyOf = (): Rows => ({
    records: new Map(store.listFenceRecords(undefined, 1_000_000).map((x) => [x.token, x])),
    spans: store.listGrantSpans(undefined, 1_000_000),
    floor: store.getMeta(HISTORY_FLOOR),
  });
  function forgetHistory(): void {
    store.deleteFenceRecords(store.listFenceRecords(undefined, 1_000_000).map((r) => r.token));
    store.deleteGrantSpans(store.listGrantSpans(undefined, 1_000_000));
  }
}
