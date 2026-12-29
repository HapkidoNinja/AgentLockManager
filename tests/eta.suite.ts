import { describe, expect, it as vitestIt } from "vitest";
import { CoordinationEngine } from "../src/core/engine";
import { InputError, LIMITS } from "../src/core/limits";
import type { Store } from "../src/core/store";
import type { BatchClaimResult, ClaimResult, EscalationResult, EtaAsk, Lease } from "../src/core/types";

/**
 * Finish times (docs/issues/014, docs/design.md "Finish times"): a holder says how much longer it needs, the service stamps
 * the time, waiters see it, and no rule reads it. Run over every Store implementation, like tests/engine.suite.ts.
 */
export function etaSuite(
  makeStore: () => Store | Promise<Store>,
  run: (fn: () => Promise<void>) => Promise<void> = (fn) => fn(),
): void {
  const MIN = 60_000;
  const T0 = 1_700_000_000_000;
  let clock = T0;
  let ids = 0;
  let n = 0;
  let store: Store;
  let engine: CoordinationEngine;
  let a: string, b: string, c: string;
  const nonce = () => `n${++n}`;

  const setup = async () => {
    [clock, ids, n] = [T0, 0, 0];
    store = await makeStore();
    engine = new CoordinationEngine(store, () => clock, () => `id${++ids}`, { heartbeatIntervalMs: MIN, staleFactor: 3, defaultTtlMs: 60 * MIN });
    for (const [i, key] of ["db", "deploy", "docs"].entries()) engine.defineResource({ key, rank: i });
    [a, b, c] = ["a", "b", "c"].map((name) => engine.registerAgent(name).id);
  };
  const it = (name: string, fn: () => void | Promise<void>) => vitestIt(name, () => run(async () => { await setup(); await fn(); }));

  type More = EtaAsk & { mode?: "exclusive" | "shared"; ttlMs?: number };
  const claim = (agentId: string, key: string, more: More = {}) => engine.claim({ agentId, key, nonce: nonce(), ...more });
  const hold = (agentId: string, key: string, more: More = {}): Lease => {
    const r = claim(agentId, key, more);
    if (r.status !== "granted") throw new Error(`claim of ${key}: ${r.status}`);
    return r.lease;
  };
  const stored = (key: string) => engine.holders(key).map((l) => l.etaAt);
  const escalate = (agentId: string, more: EtaAsk = {}) => engine.escalate({ agentId, reason: "drop old tables", nonce: nonce(), ...more });

  describe("the holder gives a duration", () => {
    it("and the service stamps the time, on a claim, a batch, a heartbeat and an escalation", () => {
      expect(hold(a, "db", { etaMs: 25 * MIN }).etaAt).toBe(T0 + 25 * MIN);
      clock += MIN;
      const batch = engine.claimBatch({ agentId: a, keys: ["docs", "deploy"], etaMs: 10 * MIN, nonce: nonce() });
      expect(batch.status === "granted" && batch.leases.map((l) => l.etaAt)).toEqual([T0 + 11 * MIN, T0 + 11 * MIN]);
      clock += MIN;
      expect(engine.heartbeat(a, { etaMs: 5 * MIN }).map((l) => l.etaAt)).toEqual([T0 + 7 * MIN, T0 + 7 * MIN, T0 + 7 * MIN]);
      for (const l of engine.state().leases) engine.release(a, l.id);
      const r = escalate(b, { etaMs: 2 * MIN });
      expect(r.status === "granted" && r.lease.etaAt).toBe(T0 + 4 * MIN);
    });

    it("counted from the grant, and a repeated nonce gives the time of then", () => {
      const first = hold(a, "db");
      const ask = { agentId: b, key: "db", etaMs: 10 * MIN };
      expect(engine.claim({ ...ask, nonce: "one" }).status).toBe("conflict");
      clock += 3 * MIN;
      engine.release(a, first.id);
      const granted = engine.claim({ ...ask, nonce: "two" }) as Extract<ClaimResult, { status: "granted" }>;
      expect(granted.lease.etaAt).toBe(T0 + 13 * MIN);
      clock += MIN;
      expect(engine.claim({ ...ask, nonce: "two" })).toEqual(granted);
      expect(stored("db")).toEqual([T0 + 13 * MIN]);
    });

    it("which stands until it gives another: a heartbeat or a new claim of the key without one changes nothing", () => {
      hold(a, "db", { etaMs: 20 * MIN });
      clock += 5 * MIN;
      engine.heartbeat(a);
      expect(stored("db")).toEqual([T0 + 20 * MIN]);
      expect(hold(a, "db").etaAt).toBe(T0 + 20 * MIN);
      expect(engine.claimBatch({ agentId: a, keys: ["db", "deploy"], nonce: nonce() })).toMatchObject({ status: "granted", leases: [{ key: "db", etaAt: T0 + 20 * MIN }, { key: "deploy" }] });
      expect(stored("deploy")).toEqual([undefined]);
      expect(hold(a, "deploy", { etaMs: MIN }).etaAt).toBe(T0 + 6 * MIN);
      expect(stored("db")).toEqual([T0 + 20 * MIN]);
    });

    it("which is the holder's own: a takeover and a new lease on the key start without one", () => {
      const old = hold(a, "db", { etaMs: 20 * MIN });
      clock += 4 * MIN;
      const taken = engine.takeover({ agentId: b, leaseId: old.id, probeConfirmedFree: true, nonce: nonce() });
      expect(taken.status === "granted" && taken.lease.etaAt).toBeUndefined();
      expect(stored("db")).toEqual([undefined]);
      engine.release(b, engine.holders("db")[0].id);
      expect(hold(a, "db").etaAt).toBeUndefined();
    });

    it("which an escalation gives again each time it asks, and keeps when it is granted without one", () => {
      const l = hold(a, "db");
      expect(escalate(b, { etaMs: 5 * MIN })).toMatchObject({ status: "pending", lease: { etaAt: T0 + 5 * MIN } });
      clock += MIN;
      expect(escalate(b, { etaMs: 5 * MIN })).toMatchObject({ status: "pending", lease: { etaAt: T0 + 6 * MIN } });
      expect(engine.state().escalation!.etaAt).toBe(T0 + 6 * MIN);
      engine.release(a, l.id);
      clock += MIN;
      expect(escalate(b)).toMatchObject({ status: "granted", lease: { etaAt: T0 + 6 * MIN } });
    });
  });

  const BAD_MS = [0, -MIN, LIMITS.minEtaMs - 1, LIMITS.maxEtaMs + 1, 1500.5, Number.NaN, Infinity, T0 + MIN, "60000", {}, true];
  const BAD_AT = [T0 + MIN, 0, -1, Number.NaN, 1e300, "soon", {}];

  it("a claim and an escalation refuse a time from the caller, and a duration that is none, and then nothing has happened", () => {
    const mine = { ...hold(a, "db", { etaMs: 20 * MIN }) };
    const rows = engine.ledger(0, 1000).length;
    const field = (fn: () => unknown) => { try { fn(); } catch (e) { if (e instanceof InputError) return e.field; throw e; } return undefined; };
    const everywhere = (ask: Record<string, unknown>) => [
      () => claim(b, "deploy", ask as EtaAsk),
      () => engine.claimBatch({ agentId: b, keys: ["deploy"], nonce: nonce(), ...(ask as EtaAsk) }),
      () => escalate(b, ask as EtaAsk),
    ].map(field);
    for (const etaAt of BAD_AT) expect(everywhere({ etaAt }), String(etaAt)).toEqual(Array(3).fill("etaAt"));
    expect(everywhere({ etaMs: MIN, etaAt: clock + MIN })).toEqual(Array(3).fill("etaAt"));
    for (const etaMs of BAD_MS) expect(everywhere({ etaMs }), String(etaMs)).toEqual(Array(3).fill("etaMs"));
    expect(engine.ledger(0, 1000)).toHaveLength(rows);
    expect(engine.state().leases).toEqual([mine]);
    // Null is the same as leaving it out, as for the other options.
    expect(engine.heartbeat(a, { etaMs: null, etaAt: null } as never).map((l) => l.etaAt)).toEqual([T0 + 20 * MIN]);
    for (const etaMs of [LIMITS.minEtaMs, LIMITS.maxEtaMs]) expect(engine.heartbeat(a, { etaMs })[0].etaAt).toBe(clock + etaMs);
  });

  describe("a heartbeat with an estimate that cannot be used", () => {
    const asks: [Record<string, unknown>, string][] = [
      ...BAD_AT.map((etaAt): [Record<string, unknown>, string] => [{ etaAt }, "etaAt"]),
      ...BAD_MS.map((etaMs): [Record<string, unknown>, string] => [{ etaMs }, "etaMs"]),
      [{ etaMs: MIN, etaAt: T0 + MIN }, "etaAt"],
    ];

    it("refreshes every lease all the same, keeps the old estimate, and says in the reply what it ignored and why", () => {
      // Copies: MemoryStore hands out the object it stores.
      const [db, deploy] = [{ ...hold(a, "db", { etaMs: 20 * MIN }) }, { ...hold(a, "deploy") }];
      for (const [ask, field] of asks) {
        clock += MIN;
        const reply = engine.heartbeat(a, ask as EtaAsk);
        const etaIgnored = { field, message: expect.stringMatching(/etaMs.*how (much longer|many more milliseconds) you expect to need/) };
        expect(reply, JSON.stringify(ask)).toEqual([{ ...db, heartbeatAt: clock, etaIgnored }, { ...deploy, heartbeatAt: clock, etaIgnored }]);
        // In that reply only: never stored, nor in the next one.
        expect(engine.state().leases).toEqual([{ ...db, heartbeatAt: clock }, { ...deploy, heartbeatAt: clock }]);
        for (const l of engine.heartbeat(a)) expect(l).not.toHaveProperty("etaIgnored");
      }
      for (const l of engine.heartbeat(a, { etaMs: MIN })) expect(l).not.toHaveProperty("etaIgnored");
    });

    it("so the lease outlives its TTL under an agent that never gets it right", () => {
      const { id } = hold(a, "db", { ttlMs: 5 * MIN });
      for (const [ask] of asks) {
        clock += 4 * MIN;
        engine.heartbeat(a, ask as EtaAsk);
        expect(engine.expireStale().expired).toEqual([]);
      }
      expect(claim(b, "db")).toMatchObject({ status: "conflict", holders: [{ agentId: a }] });
      expect(engine.state().leases.map((l) => l.id)).toEqual([id]);
    });

    it("writes the same ledger row as any heartbeat, and says nothing to an agent without leases", () => {
      hold(a, "db");
      const last = () => { const { seq, ...row } = engine.ledger(0, 1000).at(-1)!; return row; };
      engine.heartbeat(a);
      const plain = last();
      engine.heartbeat(a, { etaMs: -1 });
      expect(last()).toEqual(plain);
      expect(engine.heartbeat(b, { etaMs: -1 })).toEqual([]);
      expect(last()).toEqual(plain);
    });
  });

  describe("who is refused reads", () => {
    const holders = (r: ClaimResult | BatchClaimResult | EscalationResult) => ("holders" in r ? r.holders : "waitingOn" in r ? r.waitingOn : []);

    it("how long each holder has had its lease and how much longer it expects to need, negative once it is overdue", () => {
      hold(a, "db", { etaMs: 10 * MIN });
      hold(c, "deploy");
      clock += 4 * MIN;
      const known = { agentId: a, key: "db", mode: "exclusive", heartbeatAt: T0, etaAt: T0 + 10 * MIN, heldMs: 4 * MIN, etaInMs: 6 * MIN };
      expect(holders(claim(b, "db"))).toEqual([known]);
      expect(holders(engine.claimBatch({ agentId: b, keys: ["docs", "db"], nonce: nonce() }))).toEqual([known]);
      const pending = holders(escalate(b));
      expect(pending).toEqual([known, { agentId: c, key: "deploy", mode: "exclusive", heartbeatAt: T0, etaAt: undefined, heldMs: 4 * MIN }]);
      expect(pending[1]).not.toHaveProperty("etaInMs");
      clock += 6 * MIN;
      expect(holders(escalate(b))[0]).toMatchObject({ etaInMs: 0 });
      clock += 5 * MIN;
      expect(holders(escalate(b))[0]).toMatchObject({ heldMs: 15 * MIN, etaInMs: -5 * MIN });
    });

    it("the age of the last grant: claiming the key again starts it over, a heartbeat does not", () => {
      hold(a, "db");
      clock += 2 * MIN;
      engine.heartbeat(a);
      expect(holders(claim(b, "db"))).toMatchObject([{ heldMs: 2 * MIN }]);
      hold(a, "db");
      clock += MIN;
      expect(holders(claim(b, "db"))).toMatchObject([{ heldMs: MIN }]);
    });

    it("the same when it cannot upgrade", () => {
      hold(a, "db", { mode: "shared", etaMs: 3 * MIN });
      hold(b, "db", { mode: "shared" });
      clock += MIN;
      expect(claim(b, "db")).toMatchObject({ status: "upgrade_conflict", holders: [{ agentId: a, heldMs: MIN, etaInMs: 2 * MIN }] });
    });

    it("the time in the state, with the service's own time to compare it with", () => {
      hold(a, "db", { etaMs: 10 * MIN });
      clock += 15 * MIN;
      expect(engine.state()).toMatchObject({ serverTime: T0 + 15 * MIN, leases: [{ key: "db", etaAt: T0 + 10 * MIN }] });
    });
  });

  it("tells a person what the holder expects, in the message about a wait", () => {
    engine.setNoticeAddress({ kind: "slack", url: "https://hooks.slack.com/services/T000/B000/x" });
    hold(a, "db", { etaMs: 3 * MIN });
    engine.claim({ agentId: b, key: "db", nonce: nonce(), wait: { pingAfterMs: MIN } });
    clock += MIN;
    engine.expireStale();
    expect(engine.takeNotice()?.notice.holders).toMatchObject([{ agentId: a, etaAt: T0 + 3 * MIN }]);
  });

  vitestIt("decides nothing: the same operations have the same outcome with estimates, right or wrong, and without", async () => {
    let seed = 7;
    const rnd = (k: number) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return (seed >> 8) % k; };
    const script = Array.from({ length: 400 }, () => ({ op: rnd(9), who: rnd(3), key: rnd(3), shared: rnd(3) === 0, eta: (1 + rnd(90)) * MIN, pass: rnd(5) * MIN }));
    /** Each run in a store of its own. */
    const play = async (estimates: boolean) => {
      let result: ReturnType<typeof replay> | undefined;
      await run(async () => { await setup(); result = replay(estimates); });
      return result!;
    };
    const replay = (estimates: boolean) => {
      const out: unknown[] = [];
      for (const { op, who, key, shared, eta, pass } of script) {
        const [agentId, name] = [[a, b, c][who], ["db", "deploy", "docs"][key]];
        const more = { mode: shared ? ("shared" as const) : ("exclusive" as const), ttlMs: 15 * MIN, ...(estimates ? { etaMs: eta } : {}) };
        const mine = engine.state().leases.filter((l) => l.agentId === agentId);
        clock += pass;
        out.push(engine.expireStale().expired.map((l) => l.id));
        if (op < 4) out.push(claim(agentId, name, more));
        else if (op === 4) out.push(engine.claimBatch({ agentId, keys: ["docs", name], nonce: nonce(), ...more }));
        else if (op === 5) out.push(engine.heartbeat(agentId, estimates ? { etaMs: eta } : {}));
        else if (op === 6 && mine.length) out.push(engine.release(agentId, mine[0].id));
        else if (op === 7 && engine.holders(name).length) out.push(engine.takeover({ agentId, leaseId: engine.holders(name)[0].id, probeConfirmedFree: true, nonce: nonce() }));
        else if (op === 8) out.push(escalate(agentId, estimates ? { etaMs: eta } : {}));
      }
      return { out, ledger: engine.ledger(0, 5000), alarm: engine.planAlarm(null) };
    };
    const without = (v: unknown) => JSON.parse(JSON.stringify(v, (k, x) => (k === "etaAt" || k === "etaInMs" ? undefined : x)));
    const [plain, estimated] = [await play(false), await play(true)];
    expect(without(estimated)).toEqual(without(plain));
    const text = JSON.stringify(estimated.out);
    for (const seen of ['"granted"', '"conflict"', '"etaInMs":-', '"previousHolder"', '"pending"', '"escalated"', '"rank_violation"']) expect(text, seen).toContain(seen);
    expect(JSON.stringify(plain.out)).not.toContain('"etaInMs"');
  });
}
