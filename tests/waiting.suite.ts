import { describe, expect, it as vitestIt } from "vitest";
import { CoordinationEngine, EXPIRY_RETRY_MS, WAIT_RETRY_MS, type BatchClaimRequest, type ClaimRequest } from "../src/core/engine";
import { InputError } from "../src/core/limits";
import type { Store } from "../src/core/store";
import type { BatchClaimResult, ClaimResult, Lease, LeaseMode, NoticeKind, NoticeMessage, NoticeOutcome, WaitAsk, WaitNotice, WaitReply } from "../src/core/types";
import { DEFAULT_WAITING, WAIT_LIMITS, type WaitStore } from "../src/core/waiting";

/**
 * Waiting agents (docs/issues/143, docs/design.md "Waiting agents"): who is waiting, when a person is told, and that none
 * of it is part of the lock. Run over every Store implementation, like tests/engine.suite.ts.
 */
export function waitingSuite(
  makeStore: () => Store | Promise<Store>,
  run: (fn: () => Promise<void>) => Promise<void> = (fn) => fn(),
): void {
  const SEC = 1_000;
  const MIN = 60 * SEC;
  const HOUR = 60 * MIN;
  const T0 = 1_700_000_000_000;
  const URL_A = "https://hooks.slack.com/services/T000/B000/first-secret-path";
  const URL_B = "https://hooks.slack.com/services/T000/B000/second-secret-path";
  const LAPSE = WAIT_LIMITS.lapseMs;
  const PING = DEFAULT_WAITING.pingAfterMs;
  const FRESH = WAIT_LIMITS.freshMs;
  /** The estimate of a wait whose holder did not say when it will be done (docs/issues/014; more in line.suite.ts). */
  const UNKNOWN = { unknown: "no_finish_time" };

  let clock = 0;
  let ids = 0;
  let n = 0;
  let store: Store;
  let engine: CoordinationEngine;
  let faults: unknown[] = [];
  let a: string, b: string, c: string, d: string;
  const nonce = () => `n${++n}`;
  const newEngine = (s: Store) =>
    new CoordinationEngine(s, () => clock, () => `id${++ids}`, { heartbeatIntervalMs: MIN, staleFactor: 3, defaultTtlMs: 12 * HOUR, onWaitFault: (e) => faults.push(e) });

  const setup = async () => {
    [clock, ids, faults] = [T0, 0, []];
    store = await makeStore();
    engine = newEngine(store);
    engine.defineResource({ key: "db", rank: 10 });
    engine.defineResource({ key: "deploy", rank: 20 });
    engine.defineResource({ key: "docs", rank: 30 });
    [a, b, c, d] = ["a", "b", "c", "d"].map((name) => engine.registerAgent(name).id);
  };
  const it = (name: string, fn: () => void | Promise<void>) =>
    vitestIt(name, () => run(async () => { await setup(); await fn(); }));
  /** As `it`, and nothing in the waiting code may have failed on the way. */
  const itClean = (name: string, fn: () => void | Promise<void>) => it(name, async () => { await fn(); expect(faults).toEqual([]); });

  const claim = (agentId: string, key: string, more: Partial<ClaimRequest> = {}): ClaimResult => {
    const r = engine.claim({ agentId, key, nonce: nonce(), ...more });
    engine.expireStale(); // as the Durable Object does after every commit
    return r;
  };
  const hold = (agentId: string, key: string, more: Partial<ClaimRequest> = {}): Lease => {
    const r = claim(agentId, key, more);
    if (r.status !== "granted") throw new Error(`claim of ${key} by ${agentId}: ${r.status}`);
    return r.lease;
  };
  const release = (l: Lease) => {
    expect(engine.release(l.agentId, l.id)).toBe(true);
    engine.expireStale();
  };
  type Recorded = Exclude<WaitReply, { notRecorded: unknown }>;
  const reply = (agentId: string, key: string, wait: WaitAsk = {}, more: Partial<ClaimRequest> = {}): WaitReply => {
    const r = claim(agentId, key, { wait, ...more });
    if (r.status !== "conflict" || !r.wait) throw new Error(`no wait: ${JSON.stringify(r)}`);
    return r.wait;
  };
  const wait = (agentId: string, key: string, ask: WaitAsk = {}, more: Partial<ClaimRequest> = {}): Recorded => {
    const w = reply(agentId, key, ask, more);
    if ("notRecorded" in w) throw new Error(`not recorded: ${w.notRecorded}`);
    return w;
  };
  const claimAll = (agentId: string, keys: string[], more: Partial<BatchClaimRequest> = {}): BatchClaimResult => {
    const r = engine.claimBatch({ agentId, keys, nonce: nonce(), ...more });
    engine.expireStale();
    return r;
  };
  /** As `wait`, for several keys at once. */
  const waitAll = (agentId: string, keys: string[], ask: WaitAsk = {}, more: Partial<BatchClaimRequest> = {}): Recorded => {
    const r = claimAll(agentId, keys, { wait: ask, ...more });
    if (r.status !== "conflict" || !r.wait || "notRecorded" in r.wait) throw new Error(`no wait: ${JSON.stringify(r)}`);
    return r.wait;
  };
  /** Lets time pass while these agents keep asking, about once a minute. */
  const keepAsking = (ms: number, ...asks: [agentId: string, key: string, ask?: WaitAsk, more?: Partial<ClaimRequest>][]) => {
    for (const end = clock + ms; clock < end; ) {
      clock = Math.min(end, clock + MIN);
      engine.expireStale();
      for (const [agentId, key, ask, more] of asks) reply(agentId, key, ask, more);
    }
  };
  const events = (...names: string[]) => store.readLedger(0, 100_000).filter((e) => names.length === 0 || names.includes(e.event));
  const told = () => events("wait_started", "wait_ended", "notice_opened", "notice_joined", "notice_delivered", "notice_failed", "notice_closed").map((e) => e.event);
  const ends = () => events("wait_ended").map((e) => e.detail!.split(" ")[0]);
  const waits = () => engine.state().waits;
  const address = (url = URL_A) => engine.setNoticeAddress({ kind: "slack", url });
  const OK: NoticeOutcome = { ok: true };
  const fail = (error: "timeout" | "network" | "http_status", more: object = {}): NoticeOutcome => ({ ok: false, error, retry: true, ...more });
  const settle = (m: NoticeMessage, outcome: NoticeOutcome) => engine.settleNotice(m.notice.id, m.notice.kind, outcome);
  const take = (kind: NoticeKind = "ping"): NoticeMessage => {
    const m = engine.takeNotice();
    if (m?.notice.kind !== kind) throw new Error(`expected a ${kind}, got ${JSON.stringify(m)}`);
    return m;
  };
  const deliver = (kind: NoticeKind = "ping") => {
    const m = take(kind);
    expect(settle(m, OK)).toBe("delivered");
    return m.notice;
  };
  /** b waits for what a holds until a person has been told. */
  const pinged = (key = "db") => {
    address();
    const lease = hold(a, key, { purpose: "migrate" });
    wait(b, key);
    keepAsking(PING, [b, key]);
    return { lease, notice: deliver() };
  };

  describe("a wait", () => {
    itClean("is declared by a claim that gets conflict, and listed with what blocks it", () => {
      const lease = hold(a, "db");
      clock += SEC;
      const w = wait(b, "db", {}, { purpose: "add a column" });
      expect(w).toEqual({ id: w.id, since: clock, lapsesAt: clock + LAPSE, place: 1, estimate: UNKNOWN });
      expect(waits()).toEqual([
        {
          id: w.id, agentId: b, key: "db", mode: "exclusive", purpose: "add a column", since: clock, askedAt: clock, lapsesAt: clock + LAPSE,
          blockedBy: [{ leaseId: lease.id, agentId: a, key: "db", mode: "exclusive" }], freshUntil: clock + FRESH, place: 1, estimate: UNKNOWN,
        },
      ]);
      expect(events("wait_started")).toEqual([expect.objectContaining({ agentId: b, key: "db", mode: "exclusive", waitId: w.id, detail: "add a column", ts: clock })]);
      expect(events("wait_started")[0]).not.toHaveProperty("leaseId");
    });

    itClean("is refreshed by asking again, keeps its start, follows the last ask, and writes no row", () => {
      hold(a, "db");
      const first = wait(b, "db", { pingAfterMs: MIN }, { purpose: "one" });
      const rows = events("wait_started", "wait_ended").length;
      clock += 90 * SEC;
      const again = wait(b, "db", {}, { purpose: "two" });
      expect(again).toEqual({ id: first.id, since: first.since, lapsesAt: clock + LAPSE, place: 1, estimate: UNKNOWN });
      expect(waits()).toEqual([expect.objectContaining({ id: first.id, purpose: "two", since: first.since, askedAt: clock })]);
      expect(events("wait_started", "wait_ended")).toHaveLength(rows);
    });

    itClean("is not touched by a replayed nonce, which returns the stored reply", () => {
      hold(a, "db");
      const req = { agentId: b, key: "db", nonce: "same", wait: {} };
      const first = engine.claim(req);
      clock += MIN;
      expect(engine.claim(req)).toEqual(first);
      expect(waits()[0]).toMatchObject({ askedAt: clock - MIN });
      clock += LAPSE;
      engine.expireStale();
      expect(engine.claim(req)).toEqual(first);
      expect(waits()).toEqual([]);
      expect(events("wait_started")).toHaveLength(1);
    });

    itClean("is only created by conflict", () => {
      hold(a, "db");
      engine.defineResource({ key: "readonly", rank: 40, modes: ["shared"] });
      hold(c, "docs", { mode: "shared" });
      hold(d, "docs", { mode: "shared" });
      const results = [
        claim(b, "deploy", { wait: {} }),
        claim(b, "db", { wait: {} }), // holds deploy, which sorts after it
        claim(b, "nothing", { wait: {} }),
        claim(b, "path:../x", { wait: {} }),
        claim(b, "readonly", { wait: {} }),
        claim(c, "docs", { wait: {} }), // an upgrade
        claim("nobody", "db", { wait: {} }),
      ];
      expect(results.map((r) => r.status)).toEqual(["granted", "rank_violation", "unknown_resource", "invalid_key", "mode_not_allowed", "upgrade_conflict", "unknown_agent"]);
      for (const r of results) expect(r).not.toHaveProperty("wait");
      expect(waits()).toEqual([]);
      expect(events("wait_started")).toEqual([]);
    });

    itClean("is not created by an escalation or a takeover", () => {
      const lease = hold(a, "db");
      expect(engine.takeover({ agentId: b, leaseId: lease.id, nonce: nonce() })).toMatchObject({ status: "denied" });
      expect(engine.escalate({ agentId: b, reason: "force-push", nonce: nonce() })).toMatchObject({ status: "pending" });
      expect(waits()).toEqual([]);
    });

    itClean("belongs to an agent, a key and a mode", () => {
      hold(a, "db");
      const ids = [wait(b, "db"), wait(b, "db", {}, { mode: "shared" }), wait(c, "db")].map((w) => w.id);
      expect(new Set(ids).size).toBe(3);
      expect(wait(b, "db", {}, { mode: "shared" }).id).toBe(ids[1]);
      expect(waits().map((w) => [w.agentId, w.mode])).toEqual([[b, "exclusive"], [b, "shared"], [c, "exclusive"]]);
    });

    itClean("is the same under another spelling of a path", () => {
      engine.updateSettings({ pathCase: "insensitive" });
      hold(a, "path:src/");
      const w = wait(b, "path:src/A.ts");
      expect(wait(b, "path:src/a.ts").id).toBe(w.id);
    });

    itClean("is blocked by exactly the leases that the claim's own refusal names, whatever the paths", () => {
      let x = 7;
      const random = (max: number) => (x = (Math.imul(x, 1_103_515_245) + 12_345) >>> 0) % 65_536 % max;
      const word = () => ["a", "b", "ab", "a*", "?", "*", "**"][random(7)];
      const path = () => `path:${Array.from({ length: 1 + random(9) }, () => (random(3) ? "a" : word())).join("/")}${random(3) ? "" : "/"}`;
      const sample = hold(a, "path:sample");
      let compared = 0;
      for (let round = 0; round < 10; round++) {
        // Put in place directly: random claims would mostly break the ranked rule.
        const placed = Array.from({ length: 30 }, (_, i): Lease => ({ ...sample, id: `r${round}-${i}`, agentId: random(4) ? a : c, key: path(), mode: random(3) ? "shared" : "exclusive" }));
        placed.forEach((l) => store.putLease(l));
        for (let i = 0; i < 15; i++) {
          const r = claim(d, path(), { wait: {}, mode: random(2) ? "shared" : "exclusive" });
          if (r.status === "granted") release(r.lease);
          if (r.status !== "conflict" || !r.wait || "notRecorded" in r.wait) continue;
          const id = r.wait.id;
          const names = (l: { agentId: string; key: string; mode: LeaseMode }) => `${l.agentId} ${l.mode} ${l.key}`;
          expect(waits().find((w) => w.id === id)!.blockedBy.map(names).sort()).toEqual(r.holders.map(names).sort());
          compared++;
        }
        placed.forEach((l) => store.deleteLease(l.id));
        clock += LAPSE;
        engine.expireStale();
      }
      expect(compared).toBeGreaterThan(60);
    });

    itClean("goes on, but does not start, while a workspace escalation refuses its claims", () => {
      hold(a, "db");
      wait(b, "db");
      expect(engine.escalate({ agentId: d, reason: "restore", nonce: nonce() })).toMatchObject({ status: "pending" });
      clock += MIN;
      const r = claim(b, "db", { wait: {} });
      expect(r.status).toBe("escalated");
      expect(r).not.toHaveProperty("wait");
      expect(claim(c, "db", { wait: {} }).status).toBe("escalated");
      expect(waits()).toEqual([expect.objectContaining({ agentId: b, askedAt: clock })]);
    });
  });

  // Issue 013, part 2: one wait for the whole set.
  describe("a batch that waits", () => {
    const shown = () => waits().map((w) => [w.agentId, w.key, w.keys]);

    itClean("has one wait for all its keys, which names the one that was refused and every lease in the way", () => {
      const [db, docs] = [hold(a, "db"), hold(c, "docs")];
      clock += SEC;
      const r = claimAll(b, ["path:src/", "docs", "deploy", "db"], { wait: {}, purpose: "release" });
      if (r.status !== "conflict") throw new Error(r.status);
      const order = ["path:src/", "db", "deploy", "docs"]; // paths have rank 0
      expect(r).toEqual({ status: "conflict", holders: [expect.objectContaining({ agentId: a, key: "db" })], failedKey: "db", order, wait: { id: expect.any(String), since: clock, lapsesAt: clock + LAPSE, place: 1, estimate: UNKNOWN } });
      expect(waits()).toEqual([
        {
          id: (r.wait as Recorded).id, agentId: b, key: "db", keys: order, mode: "exclusive", purpose: "release", since: clock, askedAt: clock, lapsesAt: clock + LAPSE,
          blockedBy: [{ leaseId: db.id, agentId: a, key: "db", mode: "exclusive" }, { leaseId: docs.id, agentId: c, key: "docs", mode: "exclusive" }], freshUntil: clock + FRESH, place: 1, estimate: UNKNOWN,
        },
      ]);
      expect(store.leasesForAgent(b)).toEqual([]); // all or none, as before
      expect(events().slice(-2)).toEqual([
        expect.objectContaining({ event: "claim_denied", agentId: b, key: "db", detail: "conflict; batch of 4: nothing granted" }),
        expect.objectContaining({ event: "wait_started", agentId: b, key: "db", mode: "exclusive", waitId: (r.wait as Recorded).id, detail: "release" }),
      ]);
    });

    itClean("of one key, or of one key twice, is the wait of a single claim", () => {
      engine.updateSettings({ pathCase: "insensitive" });
      hold(a, "path:src/");
      const w = waitAll(b, ["path:src/a.ts", "path:src/A.ts"]);
      expect(shown()).toEqual([[b, "path:src/a.ts", undefined]]);
      expect(wait(b, "path:src/a.ts").id).toBe(w.id);
      expect(waitAll(b, ["path:SRC/A.ts"]).id).toBe(w.id);
    });

    itClean("declares nothing without `wait`, and its reply is what it always was", () => {
      hold(a, "db");
      expect(claimAll(b, ["db", "docs"])).toEqual({ status: "conflict", holders: [expect.objectContaining({ agentId: a })], failedKey: "db", order: ["db", "docs"] });
      expect(claimAll(b, ["db", "docs"], { wait: null as any })).not.toHaveProperty("wait");
      expect(waits()).toEqual([]);
    });

    itClean("keeps its wait when it asks for the same keys, in any order and spelling, and follows the last ask", () => {
      engine.updateSettings({ pathCase: "insensitive" });
      const db = hold(a, "db");
      hold(c, "docs");
      const first = waitAll(b, ["path:src/A.ts", "db", "docs"], { pingAfterMs: MIN }, { purpose: "one" });
      const rows = events("wait_started", "wait_ended").length;
      clock += 90 * SEC;
      release(db);
      const again = waitAll(b, ["docs", "path:SRC/a.ts", "db"], {}, { purpose: "two" });
      expect(again).toEqual({ id: first.id, since: first.since, lapsesAt: clock + LAPSE, place: 1, estimate: UNKNOWN });
      expect(waits()).toEqual([expect.objectContaining({ id: first.id, key: "docs", keys: ["path:SRC/a.ts", "db", "docs"], purpose: "two", since: T0, askedAt: clock })]);
      expect(events("wait_started", "wait_ended")).toHaveLength(rows);
    });

    itClean("keeps it for fewer keys, and starts another for a new key or another mode", () => {
      hold(a, "db");
      const all = waitAll(b, ["db", "deploy", "docs"]);
      clock += MIN;
      expect(waitAll(b, ["db", "docs"])).toMatchObject({ id: all.id, since: T0 });
      expect(shown()).toEqual([[b, "db", ["db", "docs"]]]);
      expect(wait(b, "db")).toMatchObject({ id: all.id, since: T0 }); // a single claim, too
      expect(shown()).toEqual([[b, "db", undefined]]);
      const more = waitAll(b, ["db", "deploy"]);
      expect(more).toMatchObject({ since: clock });
      expect(waitAll(b, ["db", "deploy"], {}, { mode: "shared" }).id).not.toBe(more.id);
      expect(new Set(waits().map((w) => w.id)).size).toBe(3);
    });

    itClean("goes on with the oldest wait that has all the keys, whoever has another", () => {
      hold(a, "db");
      waitAll(c, ["db", "deploy", "docs"]);
      clock += SEC;
      const old = waitAll(b, ["db", "deploy"]);
      clock += SEC;
      const young = waitAll(b, ["db", "docs"]);
      expect(wait(b, "db").id).toBe(old.id);
      expect(waitAll(b, ["db", "docs"]).id).toBe(young.id);
      expect(waits()).toHaveLength(3);
    });

    itClean("waits only for what the agent does not hold", () => {
      hold(b, "db", { mode: "shared" });
      hold(a, "docs");
      const w = waitAll(b, ["db", "deploy", "docs"]); // db is an upgrade, which nobody waits for
      expect(shown()).toEqual([[b, "docs", ["deploy", "docs"]]]);
      hold(b, "deploy", { mode: "shared" }); // another mode, so not with this wait's place
      expect(shown()).toEqual([[b, "docs", ["deploy", "docs"]]]); // as it was last asked for
      expect(waitAll(b, ["deploy", "docs"]).id).toBe(w.id);
      expect(shown()).toEqual([[b, "docs", undefined]]);
    });

    itClean("is only created by conflict", () => {
      engine.defineResource({ key: "readonly", rank: 40, modes: ["shared"] });
      hold(a, "db", { mode: "shared" });
      hold(b, "db", { mode: "shared" });
      hold(c, "docs");
      const results = [
        claimAll(b, ["db", "docs"], { wait: {} }), // an upgrade
        claimAll(c, ["db", "deploy"], { wait: {} }), // holds docs, which sorts after them
        claimAll(d, ["docs", "nothing"], { wait: {} }),
        claimAll(d, ["docs", "path:../x"], { wait: {} }),
        claimAll(d, ["readonly"], { wait: {} }),
        claimAll("nobody", ["db", "docs"], { wait: {} }),
        claimAll(d, ["path:src/", "deploy"], { wait: {} }),
      ];
      expect(results.map((r) => r.status)).toEqual(["upgrade_conflict", "rank_violation", "unknown_resource", "invalid_key", "mode_not_allowed", "unknown_agent", "granted"]);
      for (const r of results) expect(r).not.toHaveProperty("wait");
      expect(events("wait_started")).toEqual([]);
    });

    itClean("goes on, but does not start, while a workspace escalation refuses its claims", () => {
      hold(a, "docs");
      const w = waitAll(b, ["db", "deploy", "docs"]);
      expect(engine.escalate({ agentId: d, reason: "restore", nonce: nonce() })).toMatchObject({ status: "pending" });
      clock += MIN;
      const r = claimAll(b, ["db", "docs"], { wait: {} });
      expect(r).toMatchObject({ status: "escalated", failedKey: "db" });
      expect(r).not.toHaveProperty("wait");
      expect(claimAll(c, ["db", "docs"], { wait: {} }).status).toBe("escalated");
      expect(waits()).toEqual([expect.objectContaining({ id: w.id, agentId: b, key: "docs", keys: ["db", "docs"], askedAt: clock })]); // docs is still what is held
      claimAll(b, ["db"], { wait: {} });
      expect(shown()).toEqual([[b, "db", undefined]]);
    });

    itClean("is not touched by a replayed nonce, which returns the stored reply", () => {
      const lease = hold(a, "db");
      const req = { agentId: b, keys: ["db", "docs"], nonce: "same", wait: {} };
      const first = engine.claimBatch(req);
      expect(first).toMatchObject({ status: "conflict", wait: { id: expect.any(String) } });
      clock += MIN;
      release(lease);
      expect(engine.claimBatch(req)).toEqual(first);
      expect(waits()).toEqual([expect.objectContaining({ askedAt: T0 })]);
      expect(events("wait_started")).toHaveLength(1);
    });

    itClean("ends as granted once the agent has all of it, however it came by it", () => {
      const lease = hold(a, "db");
      waitAll(b, ["db", "docs"]);
      clock += 30 * SEC;
      release(lease);
      expect(claimAll(b, ["db", "deploy", "docs"]).status).toBe("granted"); // without `wait`
      expect(events("wait_ended")).toEqual([expect.objectContaining({ agentId: b, key: "db", detail: "granted after 30s" })]);

      const src = hold(a, "path:src/");
      waitAll(c, ["path:lib/x.ts", "path:src/a.ts"]);
      hold(c, "path:lib/");
      expect(waits()).toHaveLength(1);
      clock += 4 * MIN;
      expect(engine.takeover({ agentId: c, leaseId: src.id, probeConfirmedFree: true, nonce: nonce() }).status).toBe("granted");
      expect(waits()).toEqual([]);
      expect(ends()).toEqual(["granted", "granted"]);
    });

    itClean("does not end with a shared lease for an exclusive wait, with a part taken over, or with leases it has given back", () => {
      const file = hold(a, "path:x");
      const lease = hold(a, "docs");
      waitAll(b, ["path:x", "docs"]);
      release(lease);
      const shared = claimAll(b, ["docs"], { mode: "shared" });
      expect(waits()).toHaveLength(1);
      if (shared.status === "granted") shared.leases.forEach(release);
      clock += 4 * MIN;
      const taken = engine.takeover({ agentId: b, leaseId: file.id, probeConfirmedFree: true, nonce: nonce() }); // which has no place in line
      if (taken.status !== "granted") throw new Error(taken.status);
      expect(waits()).toHaveLength(1);
      release(taken.lease);
      expect(waits()).toHaveLength(1);
      expect(claimAll(b, ["path:x", "docs"]).status).toBe("granted");
      expect(waits()).toEqual([]);
      expect(ends()).toEqual(["granted"]);
    });

    itClean("ends when some of its keys are granted with its place, and says how many (docs/issues/013)", () => {
      const lease = hold(a, "docs");
      waitAll(b, ["db", "deploy", "docs"]);
      clock += 30 * SEC;
      release(lease);
      hold(b, "docs");
      expect(waits()).toEqual([]);
      expect(events("wait_ended")).toEqual([expect.objectContaining({ agentId: b, key: "docs", detail: "granted after 30s; 1 of 3 keys" })]);
    });

    itClean("ends whole when it is withdrawn, lapses, or its agent signs off or is revoked", () => {
      hold(a, "db");
      const keys = ["db", "docs"];
      expect(engine.withdrawWait(b, waitAll(b, keys).id)).toEqual({ withdrawn: true });
      waitAll(b, keys);
      clock += LAPSE;
      engine.expireStale();
      waitAll(b, keys);
      engine.signOff(b);
      waitAll(c, keys);
      engine.revokeAgent(c);
      expect(waits()).toEqual([]);
      expect(ends()).toEqual(["withdrawn", "lapsed", "withdrawn", "revoked"]);
    });

    itClean("is blocked by exactly the leases that overlap one of its keys in a conflicting mode, whatever the paths", () => {
      let x = 11;
      const random = (max: number) => (x = (Math.imul(x, 1_103_515_245) + 12_345) >>> 0) % 65_536 % max;
      const word = () => ["a", "b", "ab", "a*", "?", "*", "**"][random(7)];
      const path = () => `path:${Array.from({ length: 1 + random(9) }, () => (random(3) ? "a" : word())).join("/")}${random(3) ? "" : "/"}`;
      const sample = hold(a, "path:sample");
      let [compared, several] = [0, 0];
      for (let round = 0; round < 8; round++) {
        const placed = Array.from({ length: 30 }, (_, i): Lease => ({ ...sample, id: `r${round}-${i}`, agentId: random(4) ? a : c, key: path(), mode: random(3) ? "shared" : "exclusive" }));
        placed.forEach((l) => store.putLease(l));
        for (let i = 0; i < 80; i++) { // most of them cannot be held together, and are refused for that
          const [keys, mode]: [string[], LeaseMode] = [Array.from({ length: 2 + random(3) }, path), random(2) ? "shared" : "exclusive"];
          const r = claimAll(d, keys, { wait: {}, mode });
          if (r.status === "granted") r.leases.forEach(release);
          if (r.status !== "conflict" || !r.wait || "notRecorded" in r.wait) continue;
          const id = r.wait.id;
          const expected = new Set(keys.flatMap((key) => engine.holders(key)).filter((l) => mode === "exclusive" || l.mode === "exclusive").map((l) => l.id));
          const blockedBy = waits().find((w) => w.id === id)!.blockedBy.map((l) => l.leaseId);
          expect(blockedBy.length).toBe(expected.size); // each once
          expect(new Set(blockedBy)).toEqual(expected);
          compared++;
          if (expected.size > r.holders.length) several++;
        }
        placed.forEach((l) => store.deleteLease(l.id));
        clock += LAPSE;
        engine.expireStale();
      }
      expect(compared).toBeGreaterThan(40);
      expect(several).toBeGreaterThan(5); // the reply names the holders of one key, the wait those of all
    });

    itClean("is told to a person once, by the key that was refused and how many more, and called off the same way", () => {
      address();
      const [db, docs] = [hold(a, "db"), hold(c, "docs")];
      const keys = ["db", "deploy", "docs"];
      waitAll(b, keys, {}, { purpose: "release" });
      wait(d, "docs");
      for (let t = 0; t < PING; t += MIN) {
        clock += MIN;
        waitAll(b, keys, {}, { purpose: "release" });
        wait(d, "docs");
      }
      const ping = deliver();
      expect(ping).toMatchObject({ key: "db", holders: [{ agentId: a, key: "db" }, { agentId: c, key: "docs" }] });
      expect(ping.waiters).toEqual([
        { agentId: b, name: "b", key: "db", moreKeys: 2, mode: "exclusive", purpose: "release", since: T0, askedAt: clock, waitedMs: PING },
        { agentId: d, name: "d", key: "docs", mode: "exclusive", since: T0, askedAt: clock, waitedMs: PING },
      ]);
      expect(engine.takeNotice()).toBeUndefined(); // one blockage, though two leases are in the way
      release(db);
      waitAll(b, keys);
      release(docs);
      expect(claimAll(b, keys).status).toBe("granted");
      engine.withdrawWait(d, waits()[0].id);
      expect(deliver("resolved").waiters).toEqual([
        expect.objectContaining({ agentId: b, key: "docs", moreKeys: 2, ended: { at: clock, how: "granted" } }),
        expect.objectContaining({ agentId: d, key: "docs", ended: { at: clock, how: "withdrawn" } }),
      ]);
    });

    itClean("takes the same `wait` as a claim, and nothing happens if it is wrong", () => {
      hold(a, "db");
      const before = events().length;
      for (const bad of [true, "5m", [], { pingAfterMs: 1 }, { since: 1 }, { keys: ["db"] }]) {
        expect(() => engine.claimBatch({ agentId: b, keys: ["db", "docs"], nonce: nonce(), wait: bad as any }), JSON.stringify(bad)).toThrow(InputError);
      }
      expect(events()).toHaveLength(before);
    });
  });

  describe("a grant to a claim that waits", () => {
    itClean("says which of its leases the agent held before", () => {
      const got = (r: ClaimResult | BatchClaimResult) => {
        if (r.status !== "granted") throw new Error(r.status);
        const leases = "lease" in r ? [r.lease] : r.leases;
        return [leases.map((l) => l.key), r.alreadyHeld?.map((id) => leases.find((l) => l.id === id)!.key)];
      };
      expect(got(claim(a, "db", { wait: {} }))).toEqual([["db"], []]);
      expect(got(claim(a, "db", { wait: {} }))).toEqual([["db"], ["db"]]);
      expect(got(claimAll(a, ["docs", "db"], { wait: {} }))).toEqual([["db", "docs"], ["db"]]);
      hold(b, "path:src/a.ts", { mode: "shared" });
      expect(got(claim(c, "path:src/a.ts", { wait: {}, mode: "shared" }))).toEqual([["path:src/a.ts"], []]); // another agent's does not count
      engine.release(c, store.leasesForAgent(c)[0].id);
      expect(got(claim(b, "path:src/a.ts", { wait: {} }))).toEqual([["path:src/a.ts"], ["path:src/a.ts"]]); // an upgrade
      hold(d, "deploy", { ttlMs: MIN });
      clock += MIN;
      expect(got(claim(d, "deploy", { wait: {} }))).toEqual([["deploy"], []]); // the one it had is over
    });

    itClean("says so also after a refusal, and a repeated nonce gets the same answer", () => {
      const lease = hold(a, "docs");
      const mine = hold(b, "db");
      waitAll(b, ["db", "docs"]);
      release(lease);
      const req = { agentId: b, keys: ["db", "docs"], nonce: "n", wait: {} };
      const r = engine.claimBatch(req);
      expect(r).toMatchObject({ status: "granted", alreadyHeld: [mine.id] });
      expect(engine.claimBatch(req)).toEqual(r);
    });

    itClean("has no more in it than before without `wait`", () => {
      hold(a, "db");
      expect(Object.keys(claim(a, "db"))).toEqual(["status", "lease"]);
      expect(Object.keys(claimAll(a, ["db", "docs"]))).toEqual(["status", "leases"]);
    });
  });

  describe("a wait ends once, as", () => {
    itClean("lapsed, seven minutes after the last ask, whatever the heartbeats say", () => {
      hold(a, "db");
      const w = wait(b, "db");
      hold(b, "docs");
      clock += LAPSE - 1;
      engine.heartbeat(b);
      engine.expireStale();
      expect(waits()).toHaveLength(1);
      clock += 1;
      expect(waits()).toEqual([]); // not listed, even before the sweep
      engine.expireStale();
      engine.expireStale();
      expect(events("wait_ended")).toEqual([expect.objectContaining({ agentId: b, key: "db", mode: "exclusive", waitId: w.id, detail: "lapsed after 420s" })]);
    });

    itClean("lapsed, when the agent comes back too late, and a new wait starts", () => {
      hold(a, "db");
      const first = wait(b, "db");
      clock += LAPSE;
      const r = engine.claim({ agentId: b, key: "db", nonce: nonce(), wait: {} }); // before any sweep
      expect(r).toMatchObject({ status: "conflict", wait: { since: clock } });
      expect((r as any).wait.id).not.toBe(first.id);
      expect(events("wait_started", "wait_ended").map((e) => [e.event, e.waitId === first.id])).toEqual([["wait_started", true], ["wait_ended", true], ["wait_started", false]]);
    });

    itClean("granted, when the agent gets it", () => {
      const lease = hold(a, "db");
      wait(b, "db");
      clock += 30 * SEC;
      release(lease);
      expect(waits()).toEqual([expect.objectContaining({ agentId: b, blockedBy: [] })]);
      expect(claim(b, "db")).toMatchObject({ status: "granted" }); // without `wait`
      expect(waits()).toEqual([]);
      expect(events("wait_ended").map((e) => e.detail)).toEqual(["granted after 30s"]);
    });

    itClean("granted, by whichever lease covers it: a batch, a takeover, an escalation, a wider path", () => {
      const one = hold(a, "db");
      wait(b, "db");
      release(one);
      expect(engine.claimBatch({ agentId: b, keys: ["db", "deploy"], nonce: nonce() }).status).toBe("granted");
      expect(ends()).toEqual(["granted"]);

      const two = hold(a, "path:src/");
      wait(c, "path:src/");
      clock += 4 * MIN;
      expect(engine.takeover({ agentId: c, leaseId: two.id, probeConfirmedFree: true, nonce: nonce() }).status).toBe("granted");
      expect(ends()).toEqual(["granted", "granted"]);

      const three = hold(a, "docs");
      wait(d, "docs");
      release(three);
      for (const l of store.allLeases()) release(l);
      expect(engine.escalate({ agentId: d, reason: "restore", nonce: nonce() }).status).toBe("granted");
      expect(ends()).toEqual(["granted", "granted", "granted"]);
    });

    itClean("granted, only by a lease that covers the whole path in a sufficient mode", () => {
      const l = hold(a, "path:src/");
      wait(b, "path:src/a.ts");
      wait(b, "path:src/a.ts", {}, { mode: "shared" });
      wait(b, "path:src/");
      release(l);
      hold(b, "path:src/", { mode: "shared" });
      expect(waits().map((w) => [w.key, w.mode])).toEqual([["path:src/a.ts", "exclusive"], ["path:src/", "exclusive"]]);
      hold(b, "path:src/");
      expect(waits()).toEqual([]);
    });

    itClean("withdrawn, by its own agent, and saying so again is no error", () => {
      hold(a, "db");
      const w = wait(b, "db");
      const other = wait(c, "db");
      expect(engine.withdrawWait(b, other.id)).toEqual({ withdrawn: false });
      expect(engine.withdrawWait(b, "no-such-wait")).toEqual({ withdrawn: false });
      expect(waits()).toHaveLength(2);
      expect(engine.withdrawWait(b, w.id)).toEqual({ withdrawn: true });
      expect(engine.withdrawWait(b, w.id)).toEqual({ withdrawn: false });
      expect(waits().map((x) => x.id)).toEqual([other.id]);
      expect(ends()).toEqual(["withdrawn"]);
      expect(() => engine.withdrawWait(b, 5 as any)).toThrow(InputError);
    });

    itClean("revoked, with its agent or the agent's last token", () => {
      hold(a, "db");
      const hash = (i: number) => String(i).repeat(64);
      const [t1, t2] = [1, 2].map((i) => engine.issueToken({ role: "agent", agentId: b, tokenHash: hash(i) }));
      wait(b, "db");
      wait(c, "db");
      engine.revokeToken(t1.id);
      expect(waits()).toHaveLength(2);
      engine.revokeToken(t2.id, { role: "operator" });
      expect(waits().map((w) => w.agentId)).toEqual([c]);
      engine.revokeAgent(c);
      expect(waits()).toEqual([]);
      expect(ends()).toEqual(["revoked", "revoked"]);
      expect(events("wait_ended")[0].actor).toEqual({ role: "operator" });
    });

    const restore = (noticeAddressId?: string) =>
      engine.applyRestore(
        { fence: store.lastFencingToken(), ledgerSeq: 0, revokedTokens: [], revokedAgents: [], unreadable: 0, ...(noticeAddressId ? { noticeAddressId } : {}) },
        { id: "r1", target: { at: clock }, reason: "drill" }, { role: "operator" },
      );

    itClean("revoked, by a workspace restore, which keeps the address only if it is the one in force", () => {
      const { notice } = pinged();
      const id = store.getNoticeAddress()!.id;
      restore(id);
      expect(waits()).toEqual([]);
      expect(events("wait_ended").map((e) => e.detail)).toEqual([expect.stringMatching(/^revoked after \d+s; workspace restored$/)]);
      expect(engine.noticeAddress()).toMatchObject({ kind: "slack" });
      expect(take("resolved").notice).toMatchObject({ id: notice.id, waiters: [{ agentId: b, ended: { how: "revoked" } }] });
    });

    itClean("revoked, by a restore from before the address was changed or removed: it does not come back", () => {
      for (const now of [undefined, "a-newer-one"]) {
        address();
        hold(a, "db");
        wait(b, "db");
        restore(now);
        expect(engine.noticeAddress()).toBeUndefined();
        expect(store.listNotices()).toEqual([]);
      }
      expect(events("notice_address_removed")).toHaveLength(2);
    });
  });

  describe("input", () => {
    itClean("takes a duration within bounds and nothing else, above all no time", () => {
      hold(a, "db");
      const { minPingAfterMs: min, maxPingAfterMs: max } = WAIT_LIMITS;
      for (const ok of [{}, { pingAfterMs: min }, { pingAfterMs: max }]) expect(claim(b, "db", { wait: ok })).toMatchObject({ wait: { id: expect.any(String) } });
      const before = events().length;
      for (const bad of [true, "5m", 5, [], { pingAfterMs: min - 1 }, { pingAfterMs: max + 1 }, { pingAfterMs: MIN + 0.5 }, { pingAfterMs: "60000" }, { pingAfterMs: null }, { since: 1 }, { pingAt: clock }]) {
        expect(() => engine.claim({ agentId: b, key: "db", nonce: nonce(), wait: bad as any }), JSON.stringify(bad)).toThrow(InputError);
        expect(() => engine.updateSettings({ waiting: Object.keys(bad).length ? bad : { pingAfterMs: 0 } }), JSON.stringify(bad)).toThrow(InputError);
      }
      expect(events()).toHaveLength(before);
    });

    itClean("the workspace setting holds for open waits too, unless the claim said otherwise", () => {
      address();
      hold(a, "db");
      const w = wait(b, "db");
      const own = wait(c, "db", { pingAfterMs: 10 * MIN });
      expect([w.pingAt, own.pingAt]).toEqual([clock + PING, clock + 10 * MIN]);
      expect(engine.settings().waiting).toEqual({ pingAfterMs: PING });
      expect(engine.updateSettings({ waiting: { pingAfterMs: 2 * MIN } })).toEqual({ status: "updated", waiting: { pingAfterMs: 2 * MIN } });
      expect(engine.updateSettings({ waiting: { pingAfterMs: 2 * MIN } })).toEqual({ status: "unchanged", waiting: { pingAfterMs: 2 * MIN } });
      expect(waits().map((x) => x.pingAt)).toEqual([clock + 2 * MIN, clock + 10 * MIN]);
      expect(events("settings_changed").map((e) => e.detail)).toEqual([`waiting: pingAfterMs ${PING} -> ${2 * MIN}`]);
      store.putSetting("waiting", "{\"pingAfterMs\":1}"); // no longer valid
      expect(engine.waitingPolicy()).toEqual(DEFAULT_WAITING);
    });
  });

  describe("bounds", () => {
    const keys = (count: number) => Array.from({ length: count }, (_, i) => `path:f${i}`);

    itClean(`${WAIT_LIMITS.perAgent} waits per agent; past it the claim is answered as usual and says so`, () => {
      hold(a, "path:**");
      for (const k of keys(WAIT_LIMITS.perAgent)) wait(b, k);
      const over = claim(b, "path:one-more", { wait: {} });
      expect(over).toEqual({ status: "conflict", holders: [expect.objectContaining({ agentId: a })], wait: { notRecorded: "agent_limit" } });
      expect(waits()).toHaveLength(WAIT_LIMITS.perAgent);
      expect(wait(b, "path:f0")).toMatchObject({ id: expect.any(String) }); // one it has is still refreshed
      expect(wait(c, "path:one-more")).toMatchObject({ id: expect.any(String) });
      expect(engine.withdrawWait(b, waits()[1].id)).toEqual({ withdrawn: true });
      expect(wait(b, "path:one-more")).toMatchObject({ id: expect.any(String) });
    });

    itClean(`${WAIT_LIMITS.perWorkspace} waits per workspace, and lapsed ones take no room`, () => {
      hold(a, "path:**");
      const agents = Array.from({ length: WAIT_LIMITS.perWorkspace / WAIT_LIMITS.perAgent }, (_, i) => engine.registerAgent(`w${i}`).id);
      const ask = (agentId: string, key: string) => engine.claim({ agentId, key, nonce: nonce(), wait: {} });
      for (const agent of agents) for (const k of keys(WAIT_LIMITS.perAgent)) ask(agent, k);
      expect(waits()).toHaveLength(WAIT_LIMITS.perWorkspace);
      // Everyone can still have one wait for one key, so that nobody is shut out of the line (docs/issues/013).
      expect(claimAll(b, ["path:f0", "path:f1"], { wait: {} })).toMatchObject({ status: "conflict", wait: { notRecorded: "workspace_limit" } });
      expect(ask(b, "path:f0")).toMatchObject({ status: "conflict", wait: { id: expect.any(String) } });
      expect(ask(b, "path:f1")).toMatchObject({ status: "conflict", wait: { notRecorded: "workspace_limit" } });
      expect(ask(c, "path:f1")).toMatchObject({ status: "conflict", wait: { id: expect.any(String) } });
      expect(waits()).toHaveLength(WAIT_LIMITS.perWorkspace + 2);
      clock += LAPSE;
      expect(ask(b, "path:f1")).toMatchObject({ status: "conflict", wait: { id: expect.any(String) } });
      expect(waits()).toHaveLength(1);
    });

    itClean(`${WAIT_LIMITS.keysPerAgent} keys in the waits of one agent, and ${WAIT_LIMITS.keysPerWorkspace} in all; past it the claim is answered as usual and says so`, () => {
      hold(a, "path:**");
      const batch = (agentId: string, from: number, count: number) => {
        const r = engine.claimBatch({ agentId, keys: keys(from + count).slice(from), nonce: nonce(), wait: {} });
        return r.status === "conflict" && r.wait && "notRecorded" in r.wait ? r.wait.notRecorded : r.status;
      };
      expect(batch(b, 0, 100)).toBe("conflict");
      expect(batch(b, 100, 99)).toBe("conflict");
      expect(batch(b, 200, 2)).toBe("agent_limit");
      expect(batch(b, 200, 1)).toBe("conflict"); // exactly full
      expect(reply(b, "path:one-more")).toEqual({ notRecorded: "agent_limit" }); // it has a wait for one key already
      expect(batch(b, 0, 100)).toBe("conflict"); // one it has is still refreshed
      for (let i = 1; i < WAIT_LIMITS.keysPerWorkspace / WAIT_LIMITS.keysPerAgent; i++) {
        const agent = engine.registerAgent(`w${i}`).id;
        for (const from of [0, 100]) expect(batch(agent, from, 100)).toBe("conflict");
      }
      const another = wait(c, "path:one-more"); // the first for one key, for which there is always room
      expect(reply(c, "path:two-more")).toEqual({ notRecorded: "workspace_limit" });
      expect(engine.withdrawWait(c, another.id)).toEqual({ withdrawn: true });
      expect(batch(b, 0, 50)).toBe("conflict"); // fewer keys make room
      expect(batch(c, 0, 51)).toBe("workspace_limit");
      expect(batch(c, 0, 50)).toBe("conflict");
    });

    itClean(`${WAIT_LIMITS.listed} waiters and holders listed in a notice, and the rest counted, in both messages`, () => {
      address();
      const extra = 3;
      const holders = Array.from({ length: WAIT_LIMITS.listed + extra }, (_, i) => engine.registerAgent(`h${i}`).id);
      const leases = holders.map((h) => hold(h, "db", { mode: "shared" }));
      const waiters = Array.from({ length: WAIT_LIMITS.listed + extra }, (_, i) => engine.registerAgent(`w${i}`).id);
      const asks = waiters.map((w): [string, string] => [w, "db"]);
      for (const [w, k] of asks) wait(w, k);
      keepAsking(PING, ...asks);
      const ping = deliver();
      expect([ping.holders.length, ping.moreHolders, ping.waiters.length, ping.moreWaiters]).toEqual([WAIT_LIMITS.listed, extra, WAIT_LIMITS.listed, extra]);
      leases.forEach(release);
      clock += LAPSE;
      const over = deliver("resolved");
      expect([over.holders, over.waiters.length, over.moreWaiters]).toEqual([[], WAIT_LIMITS.listed, extra]);
    });

    itClean(`${WAIT_LIMITS.noticesPerHour} notices in any hour; the next one waits for room`, () => {
      address();
      const count = WAIT_LIMITS.noticesPerHour + 1;
      const asks = Array.from({ length: count }, (_, i): [string, string] => [i % 2 ? b : c, `path:f${i}`]);
      for (const [, k] of asks) hold(engine.registerAgent(`h-${k}`).id, k);
      for (const [w, k] of asks) wait(w, k);
      keepAsking(PING, ...asks);
      const opened = clock;
      for (let i = 0; i < WAIT_LIMITS.noticesPerHour; i++) deliver();
      expect(engine.takeNotice()).toBeUndefined();
      keepAsking(HOUR - MIN, ...asks);
      expect(engine.takeNotice()).toBeUndefined();
      keepAsking(MIN, ...asks);
      expect(clock).toBe(opened + HOUR);
      deliver();
      expect(engine.takeNotice()).toBeUndefined();
    });
  });

  describe("a ping", () => {
    itClean("falls due when a wait is older than its limit, and names everyone, in plain facts", () => {
      address();
      engine.setNoticeAddress({ kind: "slack", url: URL_A, dashboardUrl: "https://alm.example.com/dashboard/main" });
      const lease = hold(a, "path:src/", { purpose: "refactor", ttlMs: HOUR });
      engine.recordContact(a, "heartbeat");
      const w = wait(b, "path:src/a.ts", {}, { purpose: "fix a typo" });
      expect(w.pingAt).toBe(clock + PING);
      keepAsking(PING - 1, [b, "path:src/a.ts", {}, { purpose: "fix a typo" }]);
      expect(engine.takeNotice()).toBeUndefined();
      clock += 1;
      const m = take();
      expect(m).toEqual({
        address: { kind: "slack", url: URL_A },
        attempt: 1,
        notice: {
          id: m.notice.id, kind: "ping", at: clock, key: "path:src/a.ts", openedAt: clock,
          holders: [{ agentId: a, name: "a", key: "path:src/", mode: "exclusive", purpose: "refactor", leaseEndsAt: lease.heartbeatAt + HOUR, reachability: "dark", lastContactAt: T0, silent: true }],
          moreHolders: 0,
          waiters: [{ agentId: b, name: "b", key: "path:src/a.ts", mode: "exclusive", purpose: "fix a typo", since: T0, askedAt: clock - 1, waitedMs: PING }],
          moreWaiters: 0,
          next: { agentId: b, name: "b" },
          estimate: { unknown: "no_finish_time" },
          dashboardUrl: "https://alm.example.com/dashboard/main",
        },
      });
      expect(wait(b, "path:src/a.ts")).not.toHaveProperty("notifiedAt"); // not before it is delivered
      settle(m, OK);
      expect(wait(b, "path:src/a.ts")).toMatchObject({ notifiedAt: clock });
      expect(waits()[0]).toMatchObject({ notifiedAt: clock });
      expect(engine.takeNotice()).toBeUndefined();
      expect(events("notice_opened", "notice_delivered").map((e) => [e.event, e.noticeId, e.detail])).toEqual([
        ["notice_opened", m.notice.id, "waited 300s; leases in the way: 1"], ["notice_delivered", m.notice.id, "ping: attempt 1"],
      ]);
    });

    itClean("follows the claim's own limit", () => {
      address();
      hold(a, "db");
      expect(wait(b, "db", { pingAfterMs: MIN }).pingAt).toBe(clock + MIN);
      keepAsking(MIN, [b, "db", { pingAfterMs: MIN }]);
      take();
    });

    itClean("never falls due without an address, and does as soon as there is one", () => {
      hold(a, "db");
      expect(wait(b, "db")).not.toHaveProperty("pingAt");
      keepAsking(2 * PING, [b, "db"]);
      expect(engine.takeNotice()).toBeUndefined();
      address();
      expect(deliver().waiters[0].waitedMs).toBe(2 * PING);
    });

    itClean("does not fall due for what was just released, or for a wait that is over", () => {
      address();
      const lease = hold(a, "db");
      wait(b, "db");
      keepAsking(PING - 1, [b, "db"]);
      release(lease);
      clock += 1;
      expect(engine.takeNotice()).toBeUndefined();
      hold(b, "db");
      clock += HOUR;
      expect(engine.takeNotice()).toBeUndefined();
      expect(told()).toEqual(["wait_started", "wait_ended"]); // cancelled without a trace of a notice
    });

    itClean("names every shared holder in the way, and waiters with other keys on the same leases", () => {
      address();
      hold(a, "path:src/", { mode: "shared" });
      hold(b, "path:src/a.ts", { mode: "shared" });
      wait(c, "path:src/a.ts");
      wait(d, "path:src/b.ts");
      keepAsking(PING, [c, "path:src/a.ts"], [d, "path:src/b.ts"]);
      const ping = deliver();
      expect(ping.holders.map((h) => [h.agentId, h.key, h.mode])).toEqual([[a, "path:src/", "shared"], [b, "path:src/a.ts", "shared"]]);
      expect(ping.waiters.map((w) => [w.agentId, w.key])).toEqual([[c, "path:src/a.ts"], [d, "path:src/b.ts"]]);
      expect(engine.takeNotice()).toBeUndefined();
      expect(events("notice_joined").map((e) => e.agentId)).toEqual([d]);
    });

    itClean("is sent once per blockage: a later wait joins the open notice and knows a person was told", () => {
      const { notice } = pinged();
      const at = clock;
      clock += 30 * SEC;
      wait(c, "db");
      expect(waits()[1]).not.toHaveProperty("notifiedAt"); // not before its own limit
      keepAsking(PING, [b, "db"], [c, "db"]);
      expect(engine.takeNotice()).toBeUndefined();
      expect(waits()[1]).toMatchObject({ agentId: c, notifiedAt: at });
      expect(events("notice_joined")).toEqual([expect.objectContaining({ agentId: c, noticeId: notice.id })]);
      keepAsking(3 * HOUR, [b, "db"], [c, "db"]); // and no reminders
      expect(engine.takeNotice()).toBeUndefined();
    });

    itClean("is not repeated when the resource passes to another holder", () => {
      const { lease, notice } = pinged();
      engine.updateSettings({ waitQueue: "off" }); // or it would be kept for b
      release(lease);
      hold(d, "db");
      keepAsking(PING, [b, "db"]);
      wait(c, "db");
      keepAsking(PING, [b, "db"], [c, "db"]); // c waits only on the new holder, and still joins
      expect(engine.takeNotice()).toBeUndefined();
      expect(events("notice_opened")).toHaveLength(1);
      expect(events("notice_joined")).toEqual([expect.objectContaining({ agentId: c, noticeId: notice.id })]);
    });

    itClean("says how each holder is reachable", () => {
      address();
      hold(a, "db", { mode: "shared" });
      hold(c, "db", { mode: "shared" });
      hold(d, "db", { mode: "shared" });
      engine.recordContact(a, "claim");
      wait(b, "db");
      keepAsking(PING - 100 * SEC, [b, "db"]);
      engine.recordContact(c, "heartbeat");
      keepAsking(100 * SEC, [b, "db"]);
      expect(take().notice.holders.map((h) => [h.agentId, h.reachability, h.silent])).toEqual([[a, "dark", true], [c, "quiet", false], [d, "unseen", false]]);
    });
  });

  /** docs/design.md "The queue": no lease is in the way of these, but an older wait is. */
  describe("a ping for an agent that is only behind other waits", () => {
    const DAY = 24 * HOUR;
    const all = (agentId: string, keys: string[], ask: WaitAsk = {}) => () => void waitAll(agentId, keys, ask);
    const one = (agentId: string, key: string, ask: WaitAsk = {}) => () => void wait(agentId, key, ask);
    /** Lets time pass while these keep asking, each minute. Returns what is sent meanwhile, delivered at once. */
    const go = (ms: number, ...asks: (() => void)[]): WaitNotice[] => {
      const sent: WaitNotice[] = [];
      for (const end = clock + ms; clock < end; ) {
        clock = Math.min(end, clock + MIN);
        engine.expireStale();
        for (const again of asks) again();
        for (let m = engine.takeNotice(); m; m = engine.takeNotice()) {
          expect(settle(m, OK)).toBe("delivered");
          sent.push(m.notice);
        }
      }
      return sent;
    };

    itClean("names the lease that those ahead of it wait for, at its own limit, and once", () => {
      address();
      const lease = hold(a, "db", { purpose: "migrate" });
      const first = all(b, ["db", "docs"], { pingAfterMs: DAY });
      const second = one(c, "docs", { pingAfterMs: 5 * MIN });
      first();
      expect(go(11 * MIN, first)).toEqual([]);
      const r = claim(c, "docs", { wait: { pingAfterMs: 5 * MIN } });
      expect(r).toMatchObject({ status: "conflict", holders: [], ahead: [{ agentId: b, key: "docs" }] });
      expect(go(4 * MIN, first, second)).toEqual([]);
      const [ping, ...more] = go(MIN, first, second);
      expect(more).toEqual([]);
      expect(ping).toMatchObject({ kind: "ping", key: "docs", moreHolders: 0, moreWaiters: 0 });
      expect(ping.holders).toEqual([expect.objectContaining({ agentId: a, key: "db", purpose: "migrate" })]);
      expect(ping.waiters).toEqual([
        expect.objectContaining({ agentId: b, key: "db", moreKeys: 1, waitedMs: 16 * MIN }),
        expect.objectContaining({ agentId: c, key: "docs", waitedMs: 5 * MIN, keptFor: { agentId: b, name: "b", key: "docs", waitedMs: 16 * MIN } }),
      ]);
      expect(ping.waiters[0]).not.toHaveProperty("keptFor");
      expect(events("notice_opened")).toEqual([expect.objectContaining({ agentId: c, key: "docs", detail: `waited 300s; leases in the way: 1; behind the wait of ${b}` })]);
      // A third one joins it at its limit, and nobody is told again.
      const third = one(d, "docs", { pingAfterMs: MIN });
      third();
      expect(go(3 * MIN, first, second, third)).toEqual([]);
      expect(events("notice_joined").map((e) => e.agentId)).toEqual([b, d]);
      expect(waits().map((x) => x.notifiedAt)).toEqual([ping.at, ping.at, ping.at]);
      release(lease);
      expect(claimAll(b, ["db", "docs"]).status).toBe("granted");
      expect(go(4 * MIN, second, third)).toEqual([]);
    });

    itClean("joins the notice that those ahead of it have opened", () => {
      address();
      hold(a, "db");
      const [first, second] = [all(b, ["db", "docs"]), one(c, "docs")];
      first();
      expect(go(11 * MIN, first).map((x) => x.waiters.map((q) => q.agentId))).toEqual([[b]]);
      second();
      expect(go(10 * MIN, first, second)).toEqual([]);
      expect(events("notice_joined").map((e) => e.agentId)).toEqual([c]);
      expect(events("notice_opened")).toHaveLength(1);
    });

    itClean("follows the line as far as it goes", () => {
      address();
      hold(a, "db");
      const [first, second, third] = [all(b, ["db", "deploy"], { pingAfterMs: DAY }), all(c, ["deploy", "docs"], { pingAfterMs: DAY }), one(d, "docs")];
      first();
      go(11 * MIN, first);
      second();
      go(11 * MIN, first, second);
      third();
      const [ping, ...more] = go(6 * MIN, first, second, third);
      expect(more).toEqual([]);
      expect(ping.holders.map((h) => [h.agentId, h.key])).toEqual([[a, "db"]]);
      expect(ping.waiters.map((x) => [x.agentId, x.keptFor?.agentId, x.keptFor?.key])).toEqual([[b, undefined, undefined], [c, b, "deploy"], [d, c, "docs"]]);
    });

    itClean("names the leases of all that are ahead of it, and each once", () => {
      address();
      const [e, f] = ["e", "f"].map((name) => engine.registerAgent(name).id);
      hold(a, "deploy");
      hold(b, "db");
      const [first, second, third] = [all(c, ["deploy", "docs"], { pingAfterMs: DAY }), all(d, ["db", "path:x"], { pingAfterMs: DAY }), all(e, ["path:x", "docs"])];
      first();
      second();
      go(11 * MIN, first, second);
      third();
      one(f, "docs", { pingAfterMs: DAY })(); // behind c and e, and so behind the same leases
      const [ping, ...more] = go(5 * MIN, first, second, third, one(f, "docs", { pingAfterMs: DAY }));
      expect(more).toEqual([]);
      expect(ping.holders.map((h) => [h.agentId, h.key])).toEqual([[a, "deploy"], [b, "db"]]);
      expect(ping.waiters.map((x) => [x.agentId, x.keptFor?.agentId, x.keptFor?.key])).toEqual([[c, undefined, undefined], [d, undefined, undefined], [e, c, "docs"], [f, c, "docs"]]);
    });

    itClean("is not sent if there was one about any of the leases that it waits for through others", () => {
      address();
      const [e, f] = ["e", "f"].map((name) => engine.registerAgent(name).id);
      hold(a, "db");
      hold(b, "deploy");
      const late = { pingAfterMs: DAY };
      const reads = (agentId: string) => () => void waitAll(agentId, ["path:x", "docs"], late, { mode: "shared" });
      const asks = [all(c, ["db", "docs"], late), all(d, ["deploy", "docs"])];
      for (const ask of asks) ask();
      expect(go(11 * MIN, ...asks).map((m) => m.holders.map((h) => h.key))).toEqual([["deploy"]]);
      asks.push(reads(d), reads(e)); // d is only behind c, because the other wait ahead is its own; e is behind both
      for (const ask of asks) ask();
      expect(go(11 * MIN, ...asks)).toEqual([]);
      const last = one(f, "path:x");
      last();
      expect(go(6 * MIN, ...asks, last)).toEqual([]);
      expect(events("notice_joined").map((x) => x.agentId)).toEqual([f]);
    });

    itClean("tells a reader who is behind a writer", () => {
      address();
      hold(a, "db");
      hold(d, "docs", { mode: "shared" }); // not in the reader's way, but in the writer's
      const writer = all(b, ["db", "docs"], { pingAfterMs: DAY });
      const reader = () => void wait(c, "docs", {}, { mode: "shared" });
      writer();
      reader();
      const [ping] = go(5 * MIN, writer, reader);
      expect(ping.holders.map((h) => [h.agentId, h.key])).toEqual([[a, "db"], [d, "docs"]]);
      expect(ping.waiters.map((x) => [x.agentId, x.keptFor?.agentId])).toEqual([[b, undefined], [c, b]]);
    });

    itClean("says which of its keys is kept, if that is not the one it was refused for", () => {
      address();
      const lease = hold(a, "db");
      hold(d, "deploy");
      const [first, second] = [all(b, ["deploy", "docs"], { pingAfterMs: DAY }), all(c, ["db", "docs"])];
      first();
      go(11 * MIN, first);
      second();
      go(4 * MIN, first, second);
      release(lease);
      clock += MIN;
      expect(deliver().waiters.at(-1)).toMatchObject({ agentId: c, key: "db", moreKeys: 1, keptFor: { agentId: b, key: "docs" } });
    });

    itClean("is one for a whole line, also when nobody holds anything", () => {
      address();
      const lease = hold(a, "db");
      const asks = [one(b, "db", { pingAfterMs: DAY }), all(c, ["db", "docs"], { pingAfterMs: DAY })];
      for (const ask of asks) ask();
      go(11 * MIN, ...asks);
      asks.push(one(d, "docs"));
      asks[2]();
      go(4 * MIN, ...asks);
      release(lease);
      clock += MIN;
      const { holders, waiters } = deliver();
      expect(holders).toEqual([]);
      expect(waiters.map((x) => [x.agentId, x.keptFor?.agentId])).toEqual([[c, b], [d, c]]); // it is b's turn
    });

    itClean("says that nobody holds anything, and for whom it is kept, if that is all that is in the way", () => {
      address();
      const lease = hold(a, "db");
      const [late, slow] = [{ pingAfterMs: DAY }, { pingAfterMs: 5 * MIN }];
      wait(b, "db", late);
      clock += MIN;
      wait(c, "db", slow);
      wait(d, "db", slow);
      go(4 * MIN, one(b, "db", late), one(c, "db", slow), one(d, "db", slow));
      release(lease); // b has asked just before, and could have it now
      expect(claim(c, "db", { wait: slow })).toMatchObject({ holders: [], ahead: [{ agentId: b, next: true }] });
      clock += MIN;
      expect(engine.nextWaitAt()).toBe(clock); // the alarm wakes for it
      const { holders, waiters } = deliver();
      expect(holders).toEqual([]);
      const keptFor = { agentId: b, name: "b", key: "db", waitedMs: 6 * MIN };
      expect(waiters).toEqual([expect.objectContaining({ agentId: c, key: "db", keptFor }), expect.objectContaining({ agentId: d, key: "db", keptFor })]); // one message for both
      expect(events("notice_opened")[0].detail).toBe(`waited 300s; leases in the way: 0; behind the wait of ${b}`);
      expect(engine.takeNotice()).toBeUndefined();
      expect(hold(b, "db").agentId).toBe(b);
      expect(go(3 * MIN, one(c, "db", slow), one(d, "db", slow))).toEqual([]); // the same blockage, and they have been told of it
    });

    itClean("is tried again for as long as they are ahead", () => {
      address();
      hold(a, "db");
      const asks = [all(b, ["db", "docs"], { pingAfterMs: DAY }), one(c, "docs")];
      const refused = () => settle(take(), fail("http_status", { status: 500 }));
      asks[0]();
      go(11 * MIN, asks[0]);
      asks[1]();
      go(4 * MIN, ...asks);
      clock += MIN;
      expect(refused()).toBe("retry");
      expect(engine.takeNotice()).toBeUndefined();
      clock += MIN;
      for (const ask of asks) ask();
      expect(refused()).toBe("retry"); // no lease is in c's way, but b still goes first
      expect(engine.withdrawWait(b, waits()[0].id)).toEqual({ withdrawn: true });
      clock += 90 * SEC;
      expect(engine.takeNotice()).toBeUndefined(); // c only has to ask now
      expect(claim(c, "docs").status).toBe("granted");
    });

    itClean("does not keep a person from being told of what they are behind later", () => {
      address();
      const lease = hold(a, "path:src/a.ts");
      hold(b, "db");
      const asks = [all(c, ["path:src/b.ts", "db"], { pingAfterMs: DAY }), one(d, "path:src/")];
      asks[0]();
      clock += SEC;
      asks[1]();
      const [ping] = go(5 * MIN, ...asks);
      expect(ping.waiters.map((x) => x.agentId)).toEqual([d]); // a is in nobody else's way
      go(6 * MIN, ...asks);
      release(lease);
      expect(claim(d, "path:src/", { wait: {} })).toMatchObject({ holders: [], ahead: [{ agentId: c }] }); // now b is what it waits for
      const e = engine.registerAgent("e").id;
      const other = one(e, "db", { pingAfterMs: MIN });
      other();
      const [second, ...more] = go(3 * MIN, ...asks, other);
      expect(more).toEqual([]);
      expect(second.holders.map((h) => [h.agentId, h.key])).toEqual([[b, "db"]]);
      expect(second.waiters.map((x) => x.agentId)).toEqual([c, e]);
    });

    itClean("is not sent once those ahead are gone, or have been quiet for two minutes", () => {
      address();
      const lease = hold(a, "db");
      wait(b, "db", { pingAfterMs: DAY });
      wait(c, "db", { pingAfterMs: 3 * MIN });
      go(2 * MIN, one(c, "db", { pingAfterMs: 3 * MIN }));
      release(lease);
      clock += MIN;
      expect(engine.takeNotice()).toBeUndefined(); // b last asked three minutes ago: c only has to ask
      expect(claim(c, "db").status).toBe("granted");
    });

    itClean("leaves what was in the way of a wait that joined in cooldown, also if that ends at once", () => {
      address();
      hold(a, "db");
      hold(b, "docs");
      const [first, second] = [one(c, "db"), all(d, ["db", "docs"])];
      first();
      expect(go(5 * MIN, first)).toHaveLength(1);
      second();
      go(4 * MIN, first, second);
      clock += MIN;
      engine.expireStale(); // d joins
      expect(events("notice_joined").map((x) => x.agentId)).toEqual([d]);
      for (const w of waits()) engine.withdrawWait(w.agentId, w.id);
      expect(go(MIN).map((m) => m.kind)).toEqual(["resolved"]);
      const last = one(engine.registerAgent("e").id, "docs");
      last();
      expect(go(28 * MIN, last)).toEqual([]);
      expect(go(2 * MIN, last).map((m) => m.kind)).toEqual(["ping"]);
    });

    itClean("opens no other for the same wait ahead during the cooldown, as for a lease", () => {
      address();
      const never = one(b, "db", { pingAfterMs: DAY });
      const opened: number[] = [];
      let lease = hold(a, "db");
      never();
      for (let round = 0; round < 24; round++) { // b asks just before each release and never takes its turn
        const other = one(round % 2 ? c : d, "db", { pingAfterMs: 90 * SEC });
        other();
        expect(go(MIN, never, other)).toEqual([]);
        release(lease);
        opened.push(...go(MIN, other).map((x) => x.at));
        clock += MIN;
        lease = hold(round % 2 ? c : d, "db"); // b has been quiet for two minutes
        for (let m = engine.takeNotice(); m; m = engine.takeNotice()) settle(m, OK);
      }
      expect(waits().map((x) => x.agentId)).toEqual([b]);
      for (const [i, at] of opened.entries()) if (i > 0) expect(at - opened[i - 1]).toBeGreaterThanOrEqual(WAIT_LIMITS.cooldownMs);
      expect(opened).toHaveLength(3); // in 72 minutes
    });

    itClean("is not sent while the queue is off, because then nobody is behind another", () => {
      address();
      hold(a, "db");
      const [first, second] = [all(b, ["db", "docs"], { pingAfterMs: DAY }), one(c, "docs", { pingAfterMs: MIN })];
      first();
      go(11 * MIN, first);
      second();
      engine.updateSettings({ waitQueue: "off" });
      clock += MIN;
      expect(engine.takeNotice()).toBeUndefined();
      expect(waits()).toHaveLength(2);
      engine.updateSettings({ waitQueue: "on" });
      expect(deliver().waiters.map((x) => x.agentId)).toEqual([b, c]);
    });
  });

  describe("an agent that asks less often", () => {
    /**
     * b asks for what a holds at these times, up to an hour from the start. In between, the alarm wakes when it is planned
     * and sends what is due. Without `alarm`, that is only looked at right after an ask. Times are in minutes.
     */
    const blocked = (asks: number[], { alarm = true, until = 60 } = {}) => {
      address();
      hold(a, "db");
      const sent: [NoticeKind, number][] = [];
      const wakes: number[] = [];
      const send = () => {
        for (let m = engine.takeNotice(); m; m = engine.takeNotice()) {
          sent.push([m.notice.kind, (clock - T0) / MIN]);
          settle(m, OK);
        }
      };
      for (const next of [...asks.filter((t) => t <= until), Infinity]) {
        const end = T0 + Math.min(next, until) * MIN;
        for (let at = engine.nextWaitAt(); alarm && at !== undefined && at < end; at = engine.nextWaitAt()) {
          clock = Math.max(clock, at);
          wakes.push((clock - T0) / MIN);
          if (wakes.length > 200) throw new Error(`the alarm spins: ${wakes.slice(-3)}`);
          engine.expireStale();
          send();
        }
        clock = end;
        if (next === Infinity) break;
        wait(b, "db");
        if (!alarm) send();
      }
      return { sent, wakes };
    };
    const every = (minutes: number) => Array.from({ length: Math.floor(60 / minutes) + 1 }, (_, i) => i * minutes);

    // At its limit if it asked less than 2 minutes before, and otherwise when it next asks.
    for (const [minutes, at, atAsk] of [[1, 5, 5], [2, 5, 6], [3, 6, 6], [4, 5, 8], [6, 6, 6]]) {
      itClean(`every ${minutes} min, blocked for an hour, is reported once, after ${at} min`, () => {
        expect(blocked(every(minutes)).sent).toEqual([["ping", at]]);
        expect(events("wait_started")).toHaveLength(1);
        expect(events("wait_ended")).toEqual([]);
      });
      itClean(`every ${minutes} min, is reported once at its first ask from 5 min on, if only asks lead to a look`, () => {
        expect(atAsk).toBe(Math.ceil(5 / minutes) * minutes);
        expect(blocked(every(minutes), { alarm: false }).sent).toEqual([["ping", atAsk]]);
      });
    }

    itClean("and crashed 2 minutes or more before its limit is not reported, and lapses", () => {
      expect(blocked([0, 1, 2, 3])).toEqual({ sent: [], wakes: [10] }); // woken once, to lapse it
      expect(events("wait_ended").map((e) => [e.ts, e.detail])).toEqual([[T0 + 10 * MIN, "lapsed after 600s"]]);
      expect(events("notice_opened")).toEqual([]);
    });

    itClean("and crashed just before its limit is reported, and then that it stopped asking", () => {
      expect(blocked([0, 1, 2, 3, 3.5]).sent).toEqual([["ping", 5], ["resolved", 10.5]]);
      expect(ends()).toEqual(["lapsed"]);
    });

    itClean("and stops for 7 minutes starts again from nothing", () => {
      expect(blocked([0, 7, 14, 21])).toMatchObject({ sent: [] });
      expect(events("wait_started")).toHaveLength(4);
      expect(ends()).toEqual(["lapsed", "lapsed", "lapsed", "lapsed"]);
    });

    itClean("does not have the alarm wake for an overdue ping, until it asks again", () => {
      address();
      hold(a, "db");
      const w = wait(b, "db");
      const lapse = { action: "set", at: w.lapsesAt };
      expect(w.pingAt).toBeLessThan(w.lapsesAt);
      for (const t of [0, 2 * MIN, PING - 1, PING, PING + 1, LAPSE - 1]) {
        clock = T0 + t;
        engine.expireStale();
        expect(engine.takeNotice()).toBeUndefined();
        expect([engine.planAlarm(null), engine.planAlarm(undefined)]).toEqual([lapse, lapse]); // after a request, and in the handler
      }
      wait(b, "db");
      expect(engine.planAlarm(null)).toEqual({ action: "set", at: clock });
      expect(engine.planAlarm(undefined)).toEqual({ action: "set", at: clock + EXPIRY_RETRY_MS });
      clock += WAIT_LIMITS.freshMs; // nobody sent it, so it is left alone again
      expect(engine.planAlarm(undefined)).toEqual({ action: "set", at: T0 + 2 * LAPSE - 1 });
      wait(b, "db");
      expect(deliver().waiters).toEqual([expect.objectContaining({ since: T0, askedAt: clock })]);
    });

    itClean("does not have the alarm wake for the end of a cooldown either", () => {
      pinged();
      engine.withdrawWait(b, waits()[0].id);
      deliver("resolved");
      const cooled = clock + WAIT_LIMITS.cooldownMs;
      for (const before of [30, 24, 18, 12, 6, 3, 2]) {
        clock = cooled - before * MIN;
        const w = wait(c, "db");
        expect(w.since).toBe(cooled - 30 * MIN);
        expect(engine.nextWaitAt()).toBe(w.lapsesAt);
      }
      clock = cooled - MIN;
      wait(c, "db");
      expect(engine.nextWaitAt()).toBe(cooled); // asked for within 2 minutes of it
      clock = cooled;
      deliver();
    });

    itClean("is still named with others: only the wait that opens a notice must be fresh", () => {
      address();
      hold(a, "db");
      wait(b, "db");
      clock += MIN;
      wait(c, "db");
      clock = T0 + PING;
      expect(engine.takeNotice()).toBeUndefined(); // b is past its limit, but not fresh
      wait(c, "db");
      expect(engine.takeNotice()).toBeUndefined(); // c is fresh, but not past its limit
      clock += MIN;
      expect(deliver().waiters.map((w) => [w.agentId, w.askedAt - T0])).toEqual([[b, 0], [c, PING]]);
    });
  });

  describe("a resolved message", () => {
    itClean("falls due when the last wait has ended, and says how each did", () => {
      const { lease, notice } = pinged();
      wait(c, "db");
      wait(d, "db");
      keepAsking(PING, [b, "db"], [c, "db"], [d, "db"]);
      engine.withdrawWait(c, waits().find((w) => w.agentId === c)!.id);
      release(lease);
      hold(b, "db");
      expect(engine.takeNotice()).toBeUndefined(); // d still waits
      clock += LAPSE;
      const over = deliver("resolved");
      expect(over).toEqual({
        id: notice.id, kind: "resolved", at: clock, key: "db", openedAt: notice.openedAt, holders: [], moreHolders: 0, moreWaiters: 0,
        waiters: [
          { agentId: c, name: "c", key: "db", mode: "exclusive", since: T0 + PING, askedAt: clock - LAPSE, waitedMs: PING, ended: { at: clock - LAPSE, how: "withdrawn" } },
          { agentId: b, name: "b", key: "db", mode: "exclusive", since: T0, askedAt: clock - LAPSE, waitedMs: 2 * PING, ended: { at: clock - LAPSE, how: "granted" } },
          { agentId: d, name: "d", key: "db", mode: "exclusive", since: T0 + PING, askedAt: clock - LAPSE, waitedMs: PING + LAPSE, ended: { at: clock, how: "lapsed" } },
        ],
      });
      expect(engine.takeNotice()).toBeUndefined();
      expect(told()).toEqual([
        "wait_started", "notice_opened", "notice_delivered", "wait_started", "wait_started", "notice_joined", "notice_joined",
        "wait_ended", "wait_ended", "wait_ended", "notice_closed", "notice_delivered",
      ]);
      expect(events("wait_ended").every((e) => e.noticeId === notice.id)).toBe(true);
    });

    const over = (outcome: NoticeOutcome | undefined) => {
      address();
      const lease = hold(a, "db");
      wait(b, "db");
      keepAsking(PING, [b, "db"]);
      const m = take();
      if (outcome) settle(m, outcome);
      release(lease);
      hold(b, "db");
      return m;
    };

    itClean("is sent if the ping may have arrived: its answer was lost", () => {
      for (const error of ["timeout", "network"] as const) {
        const m = over(fail(error));
        expect(deliver("resolved").id).toBe(m.notice.id);
        for (const l of store.allLeases()) release(l);
      }
      expect(events("notice_delivered").map((e) => e.detail)).toEqual(["resolved: attempt 1", "resolved: attempt 1"]);
    });

    itClean("is not sent if the ping surely did not arrive, and the ping is not tried again", () => {
      over(fail("http_status", { status: 503 }));
      clock += HOUR;
      expect(engine.takeNotice()).toBeUndefined();
      expect(events("notice_closed", "notice_failed").map((e) => e.detail)).toEqual(["open for 0s; ping not delivered", "ping: not sent again, the wait is over"]);
    });

    itClean("waits for a ping still on its way, then follows its outcome", () => {
      const m = over(undefined);
      expect(engine.takeNotice()).toBeUndefined();
      expect(settle(m, OK)).toBe("delivered");
      deliver("resolved");
      release(store.allLeases()[0]);

      const lost = over(undefined);
      expect(settle(lost, fail("http_status", { status: 500 }))).toBe("gave_up");
      expect(engine.takeNotice()).toBeUndefined();
      release(store.allLeases()[0]);

      const silent = over(undefined); // the sender crashed: no outcome ever comes
      expect(engine.nextWaitAt()).toBe(clock + WAIT_LIMITS.retryDelaysMs[0]);
      clock = engine.nextWaitAt()!;
      const resolved = take("resolved");
      expect(resolved.notice.id).toBe(silent.notice.id);
      // An outcome this late is noted, and starts nothing over.
      expect(settle(silent, OK)).toBe("delivered");
      expect(settle(resolved, OK)).toBe("delivered");
      expect(settle(silent, OK)).toBe("dropped");
      expect(engine.takeNotice()).toBeUndefined();
      release(store.allLeases()[0]);

      const later = over(undefined); // and one that comes when it is all over is not even noted
      clock = engine.nextWaitAt()!;
      deliver("resolved");
      const rows = events().length;
      expect(settle(later, OK)).toBe("dropped");
      expect(events()).toHaveLength(rows);
    });
  });

  describe("after a notice", () => {
    itClean("the same lease causes no new one for 30 minutes, and then does", () => {
      const { notice } = pinged();
      engine.withdrawWait(b, waits()[0].id);
      deliver("resolved");
      const closed = clock;
      wait(c, "db");
      keepAsking(WAIT_LIMITS.cooldownMs - MIN, [c, "db"]);
      expect(engine.takeNotice()).toBeUndefined();
      expect(engine.nextWaitAt()).toBeLessThanOrEqual(clock + LAPSE);
      keepAsking(MIN, [c, "db"]);
      expect(clock).toBe(closed + WAIT_LIMITS.cooldownMs);
      expect(deliver().id).not.toBe(notice.id);
    });

    itClean("another lease on the same resource is a new blockage", () => {
      const { lease } = pinged();
      release(lease);
      hold(b, "db");
      deliver("resolved");
      wait(c, "db");
      keepAsking(PING, [c, "db"]);
      expect(deliver().holders.map((h) => h.agentId)).toEqual([b]);
    });

    itClean("that nobody can have seen there is no cooldown", () => {
      address();
      hold(a, "db");
      wait(b, "db");
      keepAsking(PING, [b, "db"]);
      settle(take(), fail("http_status", { status: 404, retry: false }));
      engine.withdrawWait(b, waits()[0].id);
      wait(c, "db");
      keepAsking(PING, [c, "db"]);
      deliver();
    });

    itClean("its record outlives it only as long as a limit needs it, and holds no text", () => {
      const { lease } = pinged();
      release(lease);
      hold(b, "db");
      deliver("resolved");
      engine.expireStale();
      expect(store.listNotices()).toEqual([expect.objectContaining({ done: true, ended: [], leases: [] })]);
      clock += HOUR;
      engine.expireStale();
      expect(store.listNotices()).toEqual([]);
    });
  });

  describe("sending", () => {
    /** Two hours of waking when the engine says so, while b keeps asking. When each attempt was made, relative to the first. */
    const attempts = (outcome: NoticeOutcome | undefined): number[] => {
      const at: number[] = [];
      for (const end = clock + 2 * HOUR; clock < end; ) {
        const m = engine.takeNotice();
        if (m) {
          at.push(clock);
          expect(m.attempt).toBe(at.length);
          if (outcome) settle(m, outcome);
        }
        const next = engine.nextWaitAt()!;
        expect(next).toBeGreaterThan(clock); // nothing is left overdue
        clock = Math.min(next, clock + MIN);
        engine.expireStale();
        reply(b, "db");
      }
      return at.map((t) => t - at[0]);
    };
    const due = () => {
      address();
      hold(a, "db");
      wait(b, "db");
      keepAsking(PING, [b, "db"]);
    };
    const schedule = WAIT_LIMITS.retryDelaysMs.reduce<number[]>((all, ms) => [...all, all[all.length - 1] + ms], [0]);

    itClean("is retried as the tenant webhook is, then given up, and not started again while the notice is open", () => {
      due();
      expect(attempts(fail("http_status", { status: 500 }))).toEqual(schedule);
      expect(events("notice_failed").map((e) => e.detail)).toEqual([`ping: http_status 500 after ${schedule.length} attempt(s)`]);
      expect(engine.noticeAddress()).toMatchObject({ undelivered: 1, lastFailure: { error: "http_status", status: 500 } });
    });

    itClean("is given up when it is too old, however few the attempts", () => {
      due();
      const start = clock;
      const made = attempts(fail("http_status", { status: 429, retryAfterMs: WAIT_LIMITS.maxRetryAfterMs }));
      expect(made).toEqual([0, 30 * MIN]);
      expect(events("notice_failed").map((e) => [e.ts, e.detail])).toEqual([[start + WAIT_LIMITS.maxAgeMs, "ping: expired after 2 attempt(s)"]]);
    });

    itClean("an attempt with no outcome is made again, up to the same limit", () => {
      due();
      expect(attempts(undefined)).toEqual(schedule);
      expect(events("notice_failed").map((e) => e.detail)).toEqual([`ping: expired after ${schedule.length} attempt(s)`]);
      engine.withdrawWait(b, waits()[0].id);
      take("resolved"); // it may have arrived
    });

    itClean("the outcome says what happens next", () => {
      due();
      const m = take();
      expect(engine.takeNotice()).toBeUndefined(); // it is on its way
      expect(settle(m, fail("http_status", { status: 503 }))).toBe("retry");
      expect(settle(m, OK)).toBe("dropped"); // nobody waits for it now
      expect(engine.settleNotice("no-such-notice", "ping", OK)).toBe("dropped");
      expect(engine.settleNotice(m.notice.id, "resolved", OK)).toBe("dropped");
      clock += WAIT_LIMITS.retryDelaysMs[0];
      const again = take();
      expect([again.notice.id, again.attempt]).toEqual([m.notice.id, 2]);
      expect(settle(again, fail("http_status", { status: 404, retry: false }))).toBe("gave_up");
      expect(engine.noticeAddress()).toMatchObject({ undelivered: 1, lastFailure: { at: clock, error: "http_status", status: 404 } });
      expect(events("notice_failed").map((e) => e.detail)).toEqual(["ping: http_status 404 after 2 attempt(s)"]);
    });

    itClean("a pause that the address asks for holds back every message, up to a limit", () => {
      due();
      hold(a, "docs");
      wait(c, "docs", { pingAfterMs: MIN });
      settle(take(), fail("http_status", { status: 429, retryAfterMs: 10 * HOUR }));
      const until = clock + WAIT_LIMITS.maxRetryAfterMs;
      keepAsking(WAIT_LIMITS.maxRetryAfterMs - 1, [b, "db"], [c, "docs", { pingAfterMs: MIN }]);
      expect(engine.takeNotice()).toBeUndefined();
      clock += 1;
      expect(clock).toBe(until);
      expect([take().notice.key, take().notice.key]).toEqual(["docs", "db"]); // a first message before a retry
    });

    itClean("a retry reports things as they are by then", () => {
      engine.updateSettings({ waitQueue: "off" }); // so that d can have it before b
      due();
      settle(take(), fail("http_status", { status: 500 }));
      release(store.allLeases()[0]);
      hold(d, "db", { purpose: "mine now" });
      clock += WAIT_LIMITS.retryDelaysMs[0];
      expect(take().notice).toMatchObject({ holders: [{ agentId: d, purpose: "mine now" }], waiters: [{ agentId: b }] });
    });
  });

  describe("the address", () => {
    itClean("is shown and logged without its URL", () => {
      expect(engine.noticeAddress()).toBeUndefined();
      const info = engine.setNoticeAddress({ kind: "slack", url: URL_A, dashboardUrl: "https://alm.example.com/dashboard/x" }, { role: "operator" });
      expect(info).toEqual({ kind: "slack", host: "hooks.slack.com", dashboardUrl: "https://alm.example.com/dashboard/x", setAt: clock, undelivered: 0 });
      expect(engine.noticeAddress()).toEqual(info);
      hold(a, "db");
      wait(b, "db");
      keepAsking(PING, [b, "db"]);
      settle(take(), fail("http_status", { status: 500 }));
      engine.removeNoticeAddress({ role: "operator" });
      expect(events("notice_address_set", "notice_address_removed").map((e) => [e.event, e.detail, e.actor])).toEqual([
        ["notice_address_set", "kind=slack host=hooks.slack.com", { role: "operator" }],
        ["notice_address_removed", "kind=slack host=hooks.slack.com", { role: "operator" }],
      ]);
      const shown = JSON.stringify([events(), engine.state(), engine.settings(), info]);
      expect(shown).not.toContain("secret-path");
      expect(shown).not.toContain("/services/");
    });

    itClean("must be a kind that exists and a public https URL", () => {
      const bad: [object, string][] = [
        [{ url: URL_A }, "kind"], [{ kind: "email", url: URL_A }, "kind"], [{ kind: "slack" }, "url"], [{ kind: "slack", url: "http://hooks.slack.com/x" }, "url"], [{ kind: "slack", url: "https://hooks.example.com/services/x" }, "url"],
        [{ kind: "slack", url: "https://10.0.0.1/x" }, "url"], [{ kind: "slack", url: "https://localhost/x" }, "url"], [{ kind: "slack", url: URL_A, dashboardUrl: "javascript:alert(1)" }, "dashboardUrl"],
      ];
      for (const [input, field] of bad) expect(() => engine.setNoticeAddress(input), JSON.stringify(input)).toThrow(expect.objectContaining({ field }));
      expect(engine.noticeAddress()).toBeUndefined();
      expect(events("notice_address_set")).toEqual([]);
    });

    itClean("changing it drops what was meant for the old one, and the new one hears of what is still open", () => {
      const { notice } = pinged();
      expect(address(URL_A).setAt).toBe(T0); // the same again changes nothing
      expect(events("notice_address_set")).toHaveLength(1);
      wait(c, "docs-none", {}, { key: "db" });
      address(URL_B);
      expect(events("notice_closed").map((e) => [e.noticeId, e.detail])).toEqual([[notice.id, "dropped: the address was changed"]]);
      const m = take();
      expect(m.address.url).toBe(URL_B);
      expect(m.notice.id).not.toBe(notice.id);
      expect(m.notice.waiters.map((w) => w.agentId)).toEqual([b, c]);
    });

    itClean("removing it stops everything but the waits, also a message on its way", () => {
      address();
      hold(a, "db");
      wait(b, "db");
      keepAsking(PING, [b, "db"]);
      const m = take();
      expect(engine.removeNoticeAddress()).toBe(true);
      expect(engine.removeNoticeAddress()).toBe(false);
      expect(settle(m, OK)).toBe("dropped");
      expect(engine.takeNotice()).toBeUndefined();
      expect(waits()).toEqual([expect.objectContaining({ agentId: b })]);
      expect(waits()[0]).not.toHaveProperty("pingAt");
      expect(store.listNotices()).toEqual([]);
    });
  });

  describe("the alarm", () => {
    /** No agent has been in contact, and the lease lasts, so only waits are left to plan for. In the handler `current` is undefined. */
    const plan = (...current: [(number | null | undefined)?]) => engine.planAlarm(current.length ? current[0] : null);
    const leaseEnds = () => T0 + 12 * HOUR;

    itClean("is not set for waits in a workspace that has none", () => {
      expect(engine.nextWaitAt()).toBeUndefined();
      expect(plan()).toEqual({ action: "keep" });
      address();
      expect(engine.nextWaitAt()).toBeUndefined();
      expect(plan()).toEqual({ action: "keep" });
    });

    itClean("wakes for the next lapse, the next ping and the next retry, whichever is first", () => {
      address();
      hold(a, "db");
      expect(plan()).toEqual({ action: "set", at: leaseEnds() });
      wait(b, "db", { pingAfterMs: MIN });
      expect(plan()).toEqual({ action: "set", at: T0 + MIN });
      expect(plan(T0 + 30 * SEC)).toEqual({ action: "keep" });
      clock += MIN;
      reply(b, "db", { pingAfterMs: MIN });
      settle(take(), fail("http_status", { status: 500 }));
      expect(plan()).toEqual({ action: "set", at: clock + WAIT_LIMITS.retryDelaysMs[0] });
      clock += WAIT_LIMITS.retryDelaysMs[0];
      deliver();
      expect(plan()).toEqual({ action: "set", at: T0 + MIN + LAPSE });
      engine.withdrawWait(b, waits()[0].id);
      expect(plan()).toEqual({ action: "set", at: clock });
      deliver("resolved");
      expect(plan()).toEqual({ action: "set", at: leaseEnds() }); // the cooldown and the hourly limit wake nobody
    });

    itClean("does not spin on a message that nobody takes", () => {
      address();
      hold(a, "db");
      wait(b, "db");
      keepAsking(PING, [b, "db"]);
      expect(plan(null)).toEqual({ action: "set", at: clock });
      expect(plan(undefined)).toEqual({ action: "set", at: clock + EXPIRY_RETRY_MS }); // in the alarm handler
    });

    itClean("without an address wakes only for the lapse", () => {
      hold(a, "db");
      wait(b, "db", { pingAfterMs: MIN });
      expect(plan()).toEqual({ action: "set", at: T0 + LAPSE });
    });
  });

  describe("never part of the lock while the queue is off", () => {
    /** The same random operations, decided by an engine whose agents declare waits and by one whose agents do not. */
    itClean("the same operations give the same grants, refusals and fencing tokens with and without waits", async () => {
      for (const seed of [1, 2, 3]) {
        const [plain, waiting] = [await replay(seed, false), await replay(seed, true)];
        expect(waiting.decisions).toEqual(plain.decisions);
        expect(waiting.rows).toEqual(plain.rows);
        expect(waiting.leases).toEqual(plain.leases);
        expect(plain.waited).toBe(0);
        expect(waiting.waited).toBeGreaterThan(20); // it did exercise them
      }
    });

    async function replay(seed: number, declare: boolean) {
      let x = seed * 2_654_435_761;
      const random = (max: number) => {
        x = (Math.imul(x ^ (x >>> 15), 2_246_822_507) + 0x9e3779b9) >>> 0;
        return x % max;
      };
      const pick = <T>(from: readonly T[]): T => from[random(from.length)];
      await setupOther();
      const KEYS = ["db", "deploy", "docs", "path:src/", "path:src/a.ts", "path:src/*.ts", "path:docs/x.md"];
      const agents = [a, b, c, d];
      const decisions: unknown[] = [];
      const firstLedger = events().length;
      // Lease ids are random in the service, so they are compared by the order in which they appear.
      const seen = new Map<string, string>();
      const known = (id: string) => seen.get(id) ?? (seen.set(id, `lease${seen.size}`), seen.get(id)!);
      const shape = (v: unknown): unknown => JSON.parse(JSON.stringify(v, (k, val) => (k === "wait" || k === "alreadyHeld" ? undefined : k === "id" || k === "leaseId" ? known(String(val)) : val)));
      for (let i = 0; i < 250; i++) {
        clock += random(40) * SEC;
        const agentId = pick(agents);
        const mode: LeaseMode = pick(["exclusive", "exclusive", "shared"] as const);
        const mine = store.leasesForAgent(agentId);
        const all = store.allLeases().sort((p, q) => p.fencingToken - q.fencingToken);
        const op = random(12);
        // Every random number is drawn in both runs, so they stay in step.
        const [key, other, ttlMs, limit, victim] = [pick(KEYS), pick(KEYS), pick([MIN, 5 * MIN, HOUR]), pick([30 * SEC, MIN, 5 * MIN]), random(1000)];
        const common = { agentId, mode, ttlMs, nonce: `r${seed}-${i}` };
        if (op < 6) decisions.push(shape(engine.claim({ ...common, key, ...(declare ? { wait: { pingAfterMs: limit } } : {}) })));
        else if (op === 6) decisions.push(shape(engine.claimBatch({ ...common, keys: [key, other], ...(declare ? { wait: { pingAfterMs: limit } } : {}) })));
        else if (op < 9 && mine.length > 0) decisions.push(engine.release(agentId, mine[victim % mine.length].id));
        else if (op === 9 && all.length > 0) decisions.push(shape(engine.takeover({ agentId, leaseId: all[victim % all.length].id, probeConfirmedFree: true, nonce: common.nonce })));
        else if (op === 10) decisions.push(engine.heartbeat(agentId).length);
        else if (victim % 4 === 0) decisions.push(shape(engine.escalate({ agentId, reason: "test", ttlMs: MIN, nonce: common.nonce })));
        decisions.push(shape(engine.expireStale().expired));
        if (declare) {
          for (let m = engine.takeNotice(); m; m = engine.takeNotice()) settle(m, pick2(i) ? OK : fail("http_status", { status: 500 }));
          const open = waits()[0];
          if (open && i % 9 === 0) engine.withdrawWait(open.agentId, open.id);
        }
      }
      const rows = events().slice(firstLedger);
      const own = rows.filter((e) => !/^(wait|notice)_/.test(e.event));
      return {
        decisions,
        rows: own.map(({ seq: _seq, ...e }) => shape(e)),
        leases: shape(store.allLeases().sort((p, q) => p.fencingToken - q.fencingToken)),
        waited: rows.length - own.length,
      };
    }
    const pick2 = (i: number) => i % 3 !== 0;
    /** The same starting point for each run. The first run's agents are told apart by name, not id. */
    async function setupOther() {
      for (const l of store.allLeases()) store.deleteLease(l.id);
      store = fresh(await makeStore());
      clock = T0;
      ids = 0;
      engine = newEngine(store);
      engine.updateSettings({ waitQueue: "off" }); // what it does while it is on: tests/queue.suite.ts
      engine.defineResource({ key: "db", rank: 10 });
      engine.defineResource({ key: "deploy", rank: 20 });
      engine.defineResource({ key: "docs", rank: 30 });
      [a, b, c, d] = ["a", "b", "c", "d"].map((name) => engine.registerAgent(name).id);
      address();
    }
    /** Empties a store that shares its storage with the last one (SqlStore over one Durable Object). */
    function fresh(s: Store): Store {
      for (const w of s.listWaits()) s.deleteWait(w.id);
      for (const x of s.listNotices()) s.deleteNotice(x.id);
      s.deleteNoticeAddress();
      s.deleteNoncesBefore(Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER);
      // Tokens go on where they were, so each run counts from its own start.
      const base = s.lastFencingToken();
      const next = s.nextFencingToken.bind(s);
      s.nextFencingToken = () => next() - base;
      return s;
    }
  });

  describe("a fault in the waiting code", () => {
    const CALLS: (keyof WaitStore)[] = ["getWait", "waitsForAgent", "listWaits", "putWait", "deleteWait", "getNotice", "listNotices", "putNotice", "deleteNotice", "getNoticeAddress", "putNoticeAddress", "deleteNoticeAddress"];
    /** From now on every call to these throws, after doing its work, so that what it wrote must be undone. */
    const breakStore = (calls = CALLS) => {
      const originals = calls.map((name) => [name, (store as any)[name]] as const);
      for (const [name, real] of originals) {
        (store as any)[name] = (...args: unknown[]) => {
          real.apply(store, args);
          throw new Error(`broken ${name}`);
        };
      }
      return () => { for (const [name, real] of originals) (store as any)[name] = real; };
    };

    it("changes no claim, release, expiry, revocation or restore, and says that the wait was not recorded", () => {
      const { lease } = pinged();
      const short = hold(a, "docs", { ttlMs: MIN });
      const recorded = store.listWaits();
      breakStore();
      expect(claim(c, "db", { wait: {} })).toEqual({ status: "conflict", holders: [expect.objectContaining({ agentId: a, key: "db" })], wait: { notRecorded: "error" } });
      expect(claim(c, "db")).not.toHaveProperty("wait");
      expect(engine.claimBatch({ agentId: c, keys: ["db", "deploy"], nonce: "batch", wait: {} })).toEqual({ status: "conflict", holders: [expect.objectContaining({ agentId: a, key: "db" })], failedKey: "db", order: ["db", "deploy"], wait: { notRecorded: "error" } });
      expect(events("claim_denied").at(-1)).toMatchObject({ agentId: c, key: "db", detail: "conflict; batch of 2: nothing granted" });
      clock += MIN;
      expect(engine.expireStale().expired.map((l) => l.id)).toEqual([short.id]);
      expect(engine.release(a, lease.id)).toBe(true);
      const got = hold(b, "db");
      expect(got.fencingToken).toBeGreaterThan(lease.fencingToken);
      expect(engine.claimBatch({ agentId: c, keys: ["deploy", "docs"], nonce: nonce() }).status).toBe("granted");
      expect(engine.state()).toMatchObject({ waits: [], leases: expect.arrayContaining([expect.objectContaining({ id: got.id })]) });
      expect(engine.takeNotice()).toBeUndefined();
      expect(engine.settleNotice("x", "ping", OK)).toBe("retry");
      expect(engine.revokeAgent(b)?.released.map((l) => l.id)).toEqual([got.id]);
      expect(engine.applyRestore({ fence: 0, ledgerSeq: 0, revokedTokens: [], revokedAgents: [], unreadable: 0 }, { id: "r", target: { at: clock }, reason: "x" }, { role: "operator" })).toMatchObject({ leasesEnded: 2 });
      expect(faults.length).toBeGreaterThan(5);
      expect(recorded).toHaveLength(1);
    });

    it("undoes only what the waiting code did: the grant stands, whole, and half a wait is never left", () => {
      const lease = hold(a, "db");
      const w = wait(b, "db");
      release(lease);
      const mend = breakStore(["deleteWait"]);
      const got = hold(b, "db");
      mend();
      expect(store.getLease(got.id)).toMatchObject({ agentId: b });
      expect(events("claim_granted").at(-1)).toMatchObject({ leaseId: got.id });
      expect(events("wait_ended")).toEqual([]);
      expect(waits().map((x) => x.id)).toEqual([w.id]); // it is still there, and lapses
      clock += LAPSE;
      engine.expireStale();
      expect(ends()).toEqual(["lapsed"]);
      expect(faults).toHaveLength(1);
    });

    it("undoes only what the waiting code did in a batch: every lease stands, and a wait that was not noted leaves no row", () => {
      const lease = hold(a, "db");
      const keys = ["db", "deploy"];
      let mend = breakStore(["putWait"]);
      expect(claimAll(b, keys, { wait: {} })).toMatchObject({ status: "conflict", wait: { notRecorded: "error" } });
      mend();
      expect([waits(), events("wait_started")]).toEqual([[], []]);
      const w = waitAll(b, keys);
      release(lease);
      mend = breakStore(["deleteWait"]);
      const r = engine.claimBatch({ agentId: b, keys, nonce: "n" });
      mend();
      expect(r.status === "granted" && r.leases.map((l) => l.key)).toEqual(keys);
      expect(store.leasesForAgent(b).map((l) => l.key).sort()).toEqual(keys);
      expect(events("claim_granted").slice(-2).map((e) => e.key)).toEqual(keys);
      expect(engine.claimBatch({ agentId: b, keys, nonce: "n" })).toEqual(r);
      expect(waits().map((x) => x.id)).toEqual([w.id]);
      expect(faults).toHaveLength(2);
    });

    it("leaves the leases' alarm as it is, and is not tried again at once", () => {
      hold(a, "db", { ttlMs: LAPSE });
      wait(b, "db");
      const mend = breakStore();
      expect(engine.planAlarm(null)).toEqual({ action: "set", at: T0 + WAIT_RETRY_MS });
      clock += LAPSE;
      engine.expireStale();
      expect(store.allLeases()).toEqual([]);
      expect(engine.planAlarm(undefined)).toEqual({ action: "set", at: clock + WAIT_RETRY_MS });
      mend();
      expect(engine.planAlarm(undefined)).toEqual({ action: "set", at: clock + WAIT_RETRY_MS }); // overdue, but it just failed
      engine.expireStale();
      expect(ends()).toEqual(["lapsed"]);
      expect(engine.planAlarm(undefined)).toEqual({ action: "delete" });
    });
  });

  describe("every change", () => {
    itClean("commits with its ledger row or not at all", () => {
      address();
      hold(a, "db");
      wait(b, "db");
      const real = store.appendLedger;
      const snapshot = () => JSON.stringify([store.listWaits(), store.listNotices(), store.getNoticeAddress(), events()]);
      const before = snapshot();
      store.appendLedger = function (this: Store, e) {
        if (/^(wait|notice)_/.test(e.event)) throw new Error("no ledger");
        return real.call(store, e);
      };
      expect(() => engine.withdrawWait(b, waits()[0].id)).toThrow("no ledger");
      expect(() => engine.removeNoticeAddress()).toThrow("no ledger");
      expect(() => address(URL_B)).toThrow("no ledger");
      expect(snapshot()).toBe(before);
      store.appendLedger = real;
    });
  });
}
