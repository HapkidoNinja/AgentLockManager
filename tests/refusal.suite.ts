import { describe, expect, it as vitestIt } from "vitest";
import { CoordinationEngine } from "../src/core/engine";
import { InputError } from "../src/core/limits";
import { REFUSAL_LIMITS } from "../src/core/refusals";
import type { Store } from "../src/core/store";
import { HISTORY_TOKEN, replayLedger } from "../src/core/token-history";
import { ESCALATION_KEY, type Lease, type LeaseMode, type RefusedWrite, type TokenFinding } from "../src/core/types";

/**
 * Reports of refused writes (docs/issues/130): what ALM makes of them, and that they change nothing else.
 * Run over every Store implementation, like tests/engine.suite.ts.
 */
export function refusalSuite(
  makeStore: () => Store | Promise<Store>,
  run: (fn: () => Promise<void>) => Promise<void> = (fn) => fn(),
): void {
  const MIN = 60_000;
  const DAY = 24 * 60 * MIN;
  let clock = 0;
  let ids = 0;
  let n = 0;
  let store: Store;
  let engine: CoordinationEngine;
  /** A resource that an admin marked as trusted, an agent that is not, and two writers. */
  let db: string, plain: string, a: string, b: string;
  const nonce = () => `n${++n}`;

  const setup = async () => {
    clock = 100 * DAY;
    ids = 0;
    store = await makeStore();
    engine = new CoordinationEngine(store, () => clock, () => `id${++ids}`, { heartbeatIntervalMs: MIN, staleFactor: 3, defaultTtlMs: 15 * MIN });
    engine.defineResource({ key: "migrations", rank: 10 });
    engine.defineResource({ key: "deploys", rank: 20 });
    db = engine.registerAgent("db", { resource: "trusted" }).id;
    plain = engine.registerAgent("plain").id;
    [a, b] = [engine.registerAgent("a").id, engine.registerAgent("b").id];
  };
  const it = (name: string, fn: () => void | Promise<void>) => vitestIt(name, () => run(async () => { await setup(); await fn(); }));

  function claim(agentId: string, key: string, mode?: LeaseMode, ttlMs?: number): Lease {
    const r = engine.claim({ agentId, key, mode, ttlMs, nonce: nonce() });
    if (r.status !== "granted") throw new Error(`claim of ${key} by ${agentId}: ${r.status}`);
    return r.lease;
  }
  function takeover(agentId: string, lease: Lease): Lease {
    const r = engine.takeover({ agentId, leaseId: lease.id, probeConfirmedFree: true, nonce: nonce() });
    if (r.status !== "granted") throw new Error(`takeover: ${JSON.stringify(r)}`);
    return r.lease;
  }
  /** Sends a report. Without a nonce it gets a new one. */
  const send = (reporter: string, fields: Record<string, unknown>) => engine.reportRefusedWrite(reporter, { key: "migrations", fencingToken: null, reason: "other", nonce: nonce(), ...fields });
  const stale = (reporter: string, lease: Lease, key = lease.key) => send(reporter, { key, fencingToken: lease.fencingToken, reason: "stale_token" });
  const newest = () => engine.refusedWrites().reports[0];

  /** Everything ALM decides with, and everything it counts. */
  const everything = () => ({
    leases: store.allLeases(),
    lastToken: store.lastFencingToken(),
    ledger: store.readLedger(0, 10_000),
    history: store.listFenceRecords(undefined, 1000),
    contacts: store.listContacts(),
    metrics: engine.metrics(),
    state: engine.state(),
    fences: Array.from({ length: store.lastFencingToken() + 2 }, (_, t) => engine.fence("migrations", t)),
    checks: [a, b, undefined].map((agentId) => engine.checkChange({ agentId, paths: ["src/a.ts"], fences: [] })),
    alarm: engine.planAlarm(null),
    prune: engine.nextPruneAt(),
  });

  describe("what a report holds", () => {
    it("after a takeover: who attempted it, on what, with which lease, and which lease was current", () => {
      const old = claim(a, "migrations");
      clock += 4 * MIN;
      const now = takeover(b, old);
      clock += 5;
      const { receipt, report } = stale(db, old);
      expect(report).toEqual({
        seq: 1, id: receipt.id, reportedAt: clock, key: "migrations", enforcementPoint: db, fencingToken: old.fencingToken, reason: "stale_token",
        finding: "superseded", confidence: "verified", leaseId: old.id, attemptedBy: { agentId: a, source: "alm" }, currentLeaseId: now.id,
      } satisfies RefusedWrite);
      expect(engine.refusedWrites()).toEqual({ reports: [report] });
    });

    it("answers the reporter without the current lease, or whose the token was", () => {
      const old = claim(a, "migrations");
      clock += 4 * MIN;
      const now = takeover(b, old);
      const { receipt } = stale(db, old);
      expect(Object.keys(receipt).sort()).toEqual(["confidence", "finding", "id", "reportedAt"]);
      for (const secret of [now.id, old.id, a, b]) expect(JSON.stringify(receipt)).not.toContain(`"${secret}"`);
    });

    it("names the live lease with the newest token on the key as current, as a fence check does", () => {
      expect(send(db, { key: "path:src/a.ts" }).report).not.toHaveProperty("currentLeaseId");
      claim(a, "path:src/", "shared");
      const newer = claim(b, "path:src/a.ts", "shared");
      expect(send(db, { key: "path:src/a.ts" }).report?.currentLeaseId).toBe(newer.id);
      expect(send(db, { key: "path:docs/" }).report).not.toHaveProperty("currentLeaseId");
      clock += 16 * MIN; // lapsed, and nothing has swept them
      expect(send(db, { key: "path:src/a.ts" }).report).not.toHaveProperty("currentLeaseId");
    });

    it("an active escalation is the current lease of every key", () => {
      const r = engine.escalate({ agentId: a, reason: "drop tables", nonce: nonce() });
      if (r.status !== "granted") throw new Error(r.status);
      expect(send(db, {}).report?.currentLeaseId).toBe(r.lease.id);
      expect(send(db, { fencingToken: r.lease.fencingToken }).receipt.finding).toBe("valid");
    });

    it("uses the agent the reporter names only where ALM cannot tell, and says so", () => {
      const lease = claim(a, "migrations");
      expect(send(db, { fencingToken: lease.fencingToken, attemptedBy: b }).report?.attemptedBy).toEqual({ agentId: a, source: "alm" });
      expect(send(db, { fencingToken: 999, attemptedBy: b }).report?.attemptedBy).toEqual({ agentId: b, source: "reporter" });
      expect(send(db, { reason: "missing_token", attemptedBy: b }).report?.attemptedBy).toEqual({ agentId: b, source: "reporter" });
      expect(send(db, { reason: "missing_token" }).report).not.toHaveProperty("attemptedBy");
    });

    it("keeps what ALM found on arrival, whatever happens later", () => {
      const lease = claim(a, "migrations");
      const { report } = stale(db, lease);
      expect(report?.finding).toBe("valid");
      engine.release(a, lease.id);
      store.deleteFenceRecords([lease.fencingToken]);
      expect(newest()).toEqual(report);
    });
  });

  describe("confidence", () => {
    // Every way in which ALM's records can show that a token is not valid for the key. Each returns the token's lease.
    const notValid: [TokenFinding, () => { lease: Lease; key?: string }][] = [
      ["superseded", () => { const lease = claim(a, "migrations"); clock += 4 * MIN; takeover(b, lease); return { lease }; }],
      ["expired", () => { const lease = claim(a, "migrations"); clock += 16 * MIN; return { lease }; }],
      ["released", () => { const lease = claim(a, "migrations"); engine.release(a, lease.id); return { lease }; }],
      ["revoked", () => { const lease = claim(a, "migrations"); engine.revokeAgent(a); return { lease }; }],
      ["restored", () => {
        const lease = claim(a, "migrations");
        engine.applyRestore({ fence: lease.fencingToken, ledgerSeq: 100, revokedTokens: [], revokedAgents: [], unreadable: 0 }, { id: "r", target: { at: clock }, reason: "test" }, { role: "operator" });
        return { lease };
      }],
      ["unrecorded", () => { const lease = claim(a, "migrations"); store.deleteLease(lease.id); return { lease }; }],
      ["not_covering", () => ({ lease: claim(a, "path:src/a.ts"), key: "path:src/" })],
      ["other_key", () => ({ lease: claim(a, "deploys"), key: "migrations" })],
    ];
    for (const [finding, make] of notValid) {
      it(`a token that is ${finding}: verified from a trusted resource, unverified from any other agent`, () => {
        const { lease, key } = make();
        for (const [reporter, confidence] of [[db, "verified"], [plain, "unverified"]] as const) {
          const { receipt, report } = stale(reporter, lease, key);
          expect(receipt).toMatchObject({ finding, confidence });
          expect(receipt).not.toHaveProperty("contradicted");
          expect(report).toMatchObject({ leaseId: lease.id, attemptedBy: { agentId: a, source: "alm" } });
        }
      });
    }

    it("an expired lease that was swept, and a token replaced by a re-claim, read the same", () => {
      const lapsed = claim(a, "migrations");
      clock += 16 * MIN;
      engine.expireStale();
      expect(stale(db, lapsed).receipt).toMatchObject({ finding: "expired", confidence: "verified" });
      const first = claim(a, "migrations");
      const second = claim(a, "migrations");
      expect(second.fencingToken).toBeGreaterThan(first.fencingToken);
      expect(stale(db, first).receipt).toMatchObject({ finding: "superseded", confidence: "verified" });
    });

    it("an ended token of another key is about the other key", () => {
      const lease = claim(a, "path:docs/");
      engine.release(a, lease.id);
      expect(stale(db, lease, "path:src/").receipt.finding).toBe("other_key");
      expect(stale(db, lease, "migrations").receipt.finding).toBe("other_key");
      expect(stale(db, lease, "path:docs/x.md").receipt.finding).toBe("released");
    });

    it("a trusted report of a token that is valid is shown as contradicted, not verified", () => {
      const lease = claim(a, "path:src/");
      expect(stale(db, lease, "path:src/a.ts").receipt).toMatchObject({ finding: "valid", confidence: "trusted_unconfirmed", contradicted: true });
      expect(newest()).toMatchObject({ contradicted: true, currentLeaseId: lease.id });
      // `other` may be about something else than the token, so there is nothing to contradict.
      expect(send(db, { key: "path:src/a.ts", fencingToken: lease.fencingToken }).receipt).toEqual({ id: expect.any(String), reportedAt: clock, finding: "valid", confidence: "trusted_unconfirmed" });
      expect(stale(plain, lease, "path:src/a.ts").receipt).toEqual({ id: expect.any(String), reportedAt: clock, finding: "valid", confidence: "unverified" });
    });

    it("a token ALM has no record of, or none at all, is never verified", () => {
      claim(a, "migrations");
      for (const [reporter, confidence] of [[db, "trusted_unconfirmed"], [plain, "unverified"]] as const) {
        expect(send(reporter, { fencingToken: 999, reason: "stale_token" }).receipt).toMatchObject({ finding: "no_record", confidence });
        expect(newest()).not.toHaveProperty("leaseId");
        expect(send(reporter, { reason: "missing_token" }).receipt).toMatchObject({ finding: "none_presented", confidence });
        expect(newest().fencingToken).toBeNull();
      }
    });

    it("while the token history is not complete, says that and never that there is no record, and verifies nothing", () => {
      const old = claim(a, "migrations");
      engine.release(a, old.id);
      const live = claim(b, "migrations");
      // As in a workspace whose history could not be built: the real token `old` has no record.
      const [record, known] = [store.getFenceRecord(old.fencingToken)!, store.getMeta(HISTORY_TOKEN)!];
      store.deleteFenceRecords([old.fencingToken]);
      store.putMeta(HISTORY_TOKEN, 0);
      expect(engine.tokenHistory(old.fencingToken).status).toBe("no_record");
      for (const [reporter, confidence] of [[db, "trusted_unconfirmed"], [plain, "unverified"]] as const) {
        for (const fencingToken of [old.fencingToken, live.fencingToken, 999]) {
          const { receipt, report } = send(reporter, { fencingToken, reason: "stale_token", attemptedBy: a });
          expect(receipt).toEqual({ id: expect.any(String), reportedAt: clock, finding: "history_incomplete", confidence });
          expect(report).toMatchObject({ attemptedBy: { agentId: a, source: "reporter" }, currentLeaseId: live.id });
          expect(report).not.toHaveProperty("leaseId");
        }
        expect(send(reporter, { reason: "missing_token" }).receipt.finding).toBe("none_presented");
      }
      // Once it is complete, a new report is judged with it. The earlier ones stay as they were.
      store.putFenceRecord(record);
      store.putMeta(HISTORY_TOKEN, known);
      expect(replayLedger(store)).toBe(false);
      expect(stale(db, old).receipt).toMatchObject({ finding: "released", confidence: "verified" });
      expect(engine.refusedWrites().reports.filter((r) => r.finding === "history_incomplete")).toHaveLength(6);
    });

    it("trusts exactly the mark an admin sets, as it is when the report arrives", () => {
      const lease = claim(a, "migrations");
      engine.release(a, lease.id);
      for (const meta of [{ resource: "yes" }, { resource: "Trusted" }, { gate: "ci" }, { Resource: "trusted" }] as Record<string, string>[]) {
        expect(stale(engine.registerAgent("x", meta).id, lease).receipt.confidence).toBe("unverified");
      }
      expect(stale(a, lease).receipt.confidence).toBe("unverified"); // its own token
    });
  });

  describe("nonces", () => {
    it("records a repeated report once and gives the first answer, whatever has changed since", () => {
      const lease = claim(a, "migrations");
      const report = { key: "migrations", fencingToken: lease.fencingToken, reason: "stale_token", nonce: "same" };
      const first = engine.reportRefusedWrite(db, report);
      engine.release(a, lease.id);
      clock += MIN;
      expect(engine.reportRefusedWrite(db, report)).toEqual({ receipt: first.receipt }); // no `report`: nothing new to show
      expect(engine.reportRefusedWrite(db, { ...report, key: "deploys", fencingToken: null, reason: "other" })).toEqual({ receipt: first.receipt });
      expect(engine.refusedWrites().reports).toEqual([first.report]);
      // Another reporter's nonces are its own.
      expect(engine.reportRefusedWrite(plain, report).report).toBeDefined();
    });

    it("never answers a claim, nor a claim's nonce a report", () => {
      engine.reportRefusedWrite(a, { key: "migrations", fencingToken: null, reason: "other", nonce: "shared" });
      expect(engine.claim({ agentId: a, key: "migrations", nonce: "shared" }).status).toBe("granted");
      engine.claim({ agentId: b, key: "deploys", nonce: "taken" });
      expect(engine.reportRefusedWrite(b, { key: "deploys", fencingToken: null, reason: "other", nonce: "taken" }).receipt.finding).toBe("none_presented");
    });
  });

  describe("input", () => {
    it("refuses a field it does not know, stores nothing and does not repeat it", () => {
      for (const field of ["content", "diff", "detail", "note", "message", "ts", "reportedAt", "time", "id", "confidence", "finding", "contradicted", "currentLeaseId", "leaseId", "enforcementPoint", "Key"]) {
        let error: unknown;
        try { send(db, { [field]: "planted text" }); } catch (e) { error = e; }
        expect(error, field).toBeInstanceOf(InputError);
        expect(error).toMatchObject({ code: "invalid_input", field: "body" });
        expect((error as Error).message).not.toContain("planted text");
      }
      expect(() => engine.reportRefusedWrite(db, JSON.parse('{"key":"migrations","fencingToken":null,"reason":"other","nonce":"p","__proto__":"x"}'))).toThrow(InputError);
      expect(engine.refusedWrites().reports).toEqual([]);
    });

    it("refuses a value that is missing, of the wrong kind or does not fit the others", () => {
      const wrong: [string, Record<string, unknown>][] = [
        ["key", { key: undefined }], ["key", { key: "" }], ["key", { key: 5 }], ["key", { key: "a\nb" }], ["key", { key: "x".repeat(1025) }],
        ["key", { key: "path:../x" }], ["key", { key: "not a defined resource" }], ["key", { key: ESCALATION_KEY }],
        ["fencingToken", { fencingToken: undefined }], ["fencingToken", { fencingToken: "1" }], ["fencingToken", { fencingToken: 1.5 }], ["fencingToken", { fencingToken: -1 }], ["fencingToken", { fencingToken: 2 ** 60 }],
        ["reason", { reason: undefined }], ["reason", { reason: "because" }], ["reason", { reason: ["other"] }],
        ["reason", { reason: "missing_token", fencingToken: 1 }], ["reason", { reason: "stale_token" }], ["reason", { reason: "expired_lease" }],
        ["nonce", { nonce: undefined }], ["nonce", { nonce: "" }], ["nonce", { nonce: 7 }], ["nonce", { nonce: "two words" }], ["nonce", { nonce: "x".repeat(65) }],
        ["attemptedBy", { attemptedBy: 5 }], ["attemptedBy", { attemptedBy: "" }], ["attemptedBy", { attemptedBy: "nobody we know" }],
      ];
      for (const [field, fields] of wrong) {
        let error: unknown;
        try { send(db, fields); } catch (e) { error = e; }
        expect(error, JSON.stringify(fields)).toBeInstanceOf(InputError);
        expect((error as InputError).field, JSON.stringify(fields)).toBe(field);
      }
      expect(() => send("nobody", {})).toThrow(/Unknown or revoked agent/);
      engine.revokeAgent(plain);
      expect(() => send(plain, {})).toThrow(/Unknown or revoked agent/);
      expect(engine.refusedWrites().reports).toEqual([]);
      // Each reason is accepted where it fits, and a revoked agent may still have been the one that tried.
      const token = claim(a, "migrations").fencingToken;
      for (const reason of ["expired_lease", "stale_token", "conflicting_exclusive_lease", "other"]) expect(send(db, { reason, fencingToken: token, attemptedBy: plain }).report?.reason).toBe(reason);
      for (const reason of ["missing_token", "conflicting_exclusive_lease", "other"]) expect(send(db, { reason }).report?.reason).toBe(reason);
    });
  });

  describe("limits", () => {
    /** Stored directly, `count` of them, all as old as the clock says. */
    const fill = (reporter: string, count: number) =>
      store.transaction(() => {
        for (let i = 0; i < count; i++) {
          store.addRefusal({ id: `f${++ids}`, reportedAt: clock, key: "migrations", enforcementPoint: reporter, fencingToken: null, reason: "other", finding: "none_presented", confidence: reporter === db ? "trusted_unconfirmed" : "unverified" }, nonce());
        }
      });
    const all = () => store.listRefusals(-Infinity, 100_000);
    const from = (reporter: string) => all().filter((r) => r.enforcementPoint === reporter);

    it("keeps the newest reports of each kind, so agents cannot push out a trusted resource's, nor ledger rows", () => {
      const ledger = store.readLedger(0, 10_000);
      fill(db, REFUSAL_LIMITS.keepTrusted);
      fill(plain, REFUSAL_LIMITS.keepOthers);
      const [firstTrusted, firstPlain] = [from(db).at(-1)!, from(plain).at(-1)!];
      for (let i = 0; i < 3; i++) send(plain, {});
      expect(from(plain)).toHaveLength(REFUSAL_LIMITS.keepOthers);
      expect(from(plain).at(-1)!.seq).toBe(firstPlain.seq + 3);
      expect(from(db)).toHaveLength(REFUSAL_LIMITS.keepTrusted);
      expect(from(db).at(-1)!.seq).toBe(firstTrusted.seq);
      send(db, {});
      expect(from(db)).toHaveLength(REFUSAL_LIMITS.keepTrusted);
      expect(from(db).at(-1)!.seq).toBe(firstTrusted.seq + 1);
      expect(from(plain)).toHaveLength(REFUSAL_LIMITS.keepOthers);
      expect(store.readLedger(0, 10_000)).toEqual(ledger);
    });

    it("shows a report for 30 days and then deletes it, at most once a day, and plans nothing when none is left", () => {
      expect(engine.nextRefusalPruneAt()).toBeUndefined();
      const start = clock + 5 * MIN;
      clock = start;
      const old = send(db, {}).report!;
      clock += 60 * MIN;
      const later = send(db, {}).report!;
      clock = start + REFUSAL_LIMITS.maxAgeMs - 1;
      expect(engine.refusedWrites().reports).toEqual([later, old]);
      expect(engine.pruneRefusedWrites()).toBe(0);
      clock += 1;
      expect(engine.refusedWrites().reports).toEqual([later]); // not shown any more, though it is still stored
      expect(all()).toHaveLength(2);
      // Both go with one wake-up, at the end of that day.
      const due = engine.nextRefusalPruneAt()!;
      expect(due).toBe(100 * DAY + REFUSAL_LIMITS.maxAgeMs + DAY);
      expect(engine.pruneRefusedWrites()).toBe(0);
      clock = due;
      expect(engine.pruneRefusedWrites()).toBe(2);
      expect(all()).toEqual([]);
      expect(engine.nextRefusalPruneAt()).toBeUndefined();
    });

    it("a new report deletes the ones that are too old, and its nonce may then be used again", () => {
      const report = { key: "migrations", fencingToken: null, reason: "other", nonce: "again" };
      const first = engine.reportRefusedWrite(db, report);
      clock += REFUSAL_LIMITS.maxAgeMs;
      const second = engine.reportRefusedWrite(db, report);
      expect(second.receipt.id).not.toBe(first.receipt.id);
      expect(all()).toEqual([second.report]);
    });

    it("reads a page at a time, newest first", () => {
      fill(plain, 5);
      const seqs = (opts: Parameters<typeof engine.refusedWrites>[0]) => { const p = engine.refusedWrites(opts); return [p.reports.map((r) => r.seq), p.nextBefore]; };
      expect(seqs({})).toEqual([[5, 4, 3, 2, 1], undefined]);
      expect(seqs({ limit: "2" })).toEqual([[5, 4], 4]);
      expect(seqs({ limit: 2, before: "4" })).toEqual([[3, 2], 2]);
      expect(seqs({ limit: 2, before: 2 })).toEqual([[1], undefined]);
      for (const bad of [{ limit: "0" }, { limit: "501" }, { limit: "x" }, { before: "-1" }, { before: "1.5" }]) expect(() => engine.refusedWrites(bad)).toThrow(InputError);
    });
  });

  describe("a report changes nothing else", () => {
    it("leases, tokens, the ledger, token history, merge checks, contacts and metrics are the same before and after", () => {
      claim(b, "path:src/a.ts", "exclusive", 5 * MIN);
      const old = claim(a, "migrations");
      clock += 4 * MIN;
      takeover(b, old);
      engine.recordContact(a, "claim");
      engine.updateSettings({ reachability: { quietAfterMs: MIN, darkAfterMs: 2 * MIN } }, { role: "operator" });
      clock += 6 * MIN; // the path lease has lapsed, and `a` is due to be recorded dark
      engine.markDarkAgents();
      const before = everything();
      expect(before.leases).toHaveLength(2); // the lapsed one is still stored
      for (const reporter of [db, plain, a]) {
        engine.recordContact(reporter, "report_refusal"); // as the adapter does for every request
        for (const key of ["migrations", "path:src/a.ts", "deploys"]) {
          for (const fencingToken of [null, old.fencingToken, old.fencingToken + 1, old.fencingToken + 2, 999]) send(reporter, { key, fencingToken });
        }
        expect(() => send(reporter, { content: "x" })).toThrow();
      }
      expect(engine.refusedWrites().reports).toHaveLength(45);
      expect(everything()).toEqual(before);
    });

    it("a lease past its TTL reads as expired, and stays for the sweep", () => {
      const lease = claim(a, "migrations");
      clock += 16 * MIN;
      const rows = store.readLedger(0, 1000).length;
      expect(stale(db, lease).receipt.finding).toBe("expired");
      expect(store.getLease(lease.id)).toBeDefined();
      expect(store.readLedger(0, 1000)).toHaveLength(rows);
      engine.expireStale();
      expect(store.getLease(lease.id)).toBeUndefined();
      expect(store.readLedger(0, 1000)).toHaveLength(rows + 1);
    });

    it("a report that fails part of the way leaves nothing", () => {
      const cap = store.capRefusals;
      store.capRefusals = () => { throw new Error("disk"); };
      expect(() => send(db, {})).toThrow("disk");
      store.capRefusals = cap;
      expect(store.listRefusals(-Infinity, 10)).toEqual([]);
    });
  });
}
