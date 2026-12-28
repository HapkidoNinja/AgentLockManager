import { describe, expect, it as vitestIt } from "vitest";
import { CoordinationEngine } from "../src/core/engine";
import { InputError } from "../src/core/limits";
import type { ProbeCheck, ProbeOutcome, ProbeVerdict } from "../src/core/probes";
import type { Store } from "../src/core/store";

/**
 * Server-side probes in the engine (docs/issues/016), shared by every Store implementation:
 * tests/engine.test.ts runs them over MemoryStore, tests/runtime/sql-store.test.ts over SqlStore.
 * The engine decides from probe outcomes the adapter hands it; calling probes is tested in
 * tests/prober.test.ts and, end to end with a fake probe server, in tests/runtime/probes.test.ts.
 */
export function probeSuite(makeStore: () => Store | Promise<Store>, run: (fn: () => Promise<void>) => Promise<void> = (fn) => fn()): void {
  let clock = 0;
  let ids = 0;
  let n = 0;
  let store: Store;
  let engine: CoordinationEngine;
  const nonce = () => `pn${++n}`;
  const MIN = 60_000;
  const URL_DB = "https://probe.example.com/db?scope=all";
  const URL_PATHS = "https://paths.example.net/check";

  const setup = async () => {
    clock = 2_000_000;
    ids = 0;
    store = await makeStore();
    engine = new CoordinationEngine(store, () => clock, () => `pid${++ids}`, { heartbeatIntervalMs: MIN, staleFactor: 3, defaultTtlMs: 15 * MIN });
    engine.defineResource({ key: "migrations", rank: 10 });
    engine.defineResource({ key: "db:schema", rank: 20 });
    engine.defineResource({ key: "deploy:prod", rank: 30 });
  };
  const it = (name: string, fn: () => void | Promise<void>) => vitestIt(name, () => run(async () => { await setup(); await fn(); }));

  const agent = (name: string) => engine.registerAgent(name).id;
  const grant = (agentId: string, key: string) => {
    const r = engine.claim({ agentId, key, nonce: nonce() });
    if (r.status !== "granted") throw new Error(`expected a grant of ${key}, got ${r.status}`);
    return r.lease;
  };
  const ledger = () => engine.ledger(0, 100_000);
  const outcome = (spec: { prefix: string; url: string }, verdict: ProbeVerdict, extra: Partial<ProbeCheck> = {}): ProbeOutcome => ({
    spec,
    check: { prefix: spec.prefix, host: new URL(spec.url).host, verdict, latencyMs: 42, attempts: 1, ...(verdict === "error" ? {} : { status: 200 }), ...extra },
  });
  const inputError = (fn: () => unknown): InputError => {
    try {
      fn();
    } catch (e) {
      if (e instanceof InputError) return e;
      throw e;
    }
    throw new Error("expected an InputError");
  };

  describe("probe configuration", () => {
    it("defines probes, issues the secret once, and keeps the secret and the URL out of the ledger", () => {
      const first = engine.defineProbe({ prefix: "db:", url: URL_DB });
      expect(first.secret).toMatch(/^almprobe_[A-Za-z0-9_-]{43}$/);
      expect(first.probe).toEqual({ prefix: "db:", url: URL_DB, timeoutMs: 3000, retries: 1, definedAt: clock, host: "probe.example.com" });
      const second = engine.defineProbe({ prefix: "path:src/api/", url: URL_PATHS, timeoutMs: 1000, retries: 0 });
      expect(second.secret).toBeUndefined();
      expect(engine.listProbes().map((p) => [p.prefix, p.host, p.timeoutMs, p.retries])).toEqual([
        ["db:", "probe.example.com", 3000, 1],
        ["path:src/api/", "paths.example.net", 1000, 0],
      ]);
      expect(JSON.stringify(engine.listProbes())).not.toContain(first.secret);

      const rows = ledger().filter((e) => e.event.startsWith("probe_"));
      expect(rows.map((e) => [e.event, e.key, e.detail])).toEqual([
        ["probe_defined", "db:", "host=probe.example.com timeout=3000ms retries=1"],
        ["probe_secret_issued", undefined, undefined],
        ["probe_defined", "path:src/api/", "host=paths.example.net timeout=1000ms retries=0"],
      ]);
      const all = JSON.stringify(ledger());
      expect(all).not.toContain(first.secret);
      expect(all).not.toContain("scope=all");
      expect(all).not.toContain("/check");
    });

    it("replaces the probe for a prefix, and refuses bad input before writing anything", () => {
      engine.defineProbe({ prefix: "db:", url: URL_DB });
      engine.defineProbe({ prefix: "db:", url: URL_PATHS, retries: 2 });
      expect(engine.listProbes().map((p) => [p.prefix, p.url, p.retries])).toEqual([["db:", URL_PATHS, 2]]);

      const before = ledger().length;
      const cases: [Record<string, unknown>, string][] = [
        [{ prefix: "db:", url: "http://probe.example.com/" }, "url"],
        [{ prefix: "db:", url: "https://localhost/probe" }, "url"],
        [{ prefix: "db:", url: "https://10.1.2.3/probe" }, "url"],
        [{ prefix: "db:", url: "https://user:pw@probe.example.com/" }, "url"],
        [{ prefix: "db:", url: 42 }, "url"],
        [{ prefix: "path:../x", url: URL_DB }, "prefix"],
        [{ prefix: "", url: URL_DB }, "key"],
        [{ prefix: "db:", url: URL_DB, timeoutMs: 100 }, "timeoutMs"],
        [{ prefix: "db:", url: URL_DB, timeoutMs: 60_000 }, "timeoutMs"],
        [{ prefix: "db:", url: URL_DB, retries: 3 }, "retries"],
        [{ prefix: "db:", url: URL_DB, retries: 0.5 }, "retries"],
      ];
      for (const [input, field] of cases) expect(inputError(() => engine.defineProbe(input)).field, JSON.stringify(input)).toBe(field);
      expect(ledger().length).toBe(before);
    });

    it("keeps at most 20 probes per workspace, but an existing one can still be replaced", () => {
      for (let i = 0; i < 20; i++) engine.defineProbe({ prefix: `res${String(i).padStart(2, "0")}:`, url: URL_DB });
      expect(inputError(() => engine.defineProbe({ prefix: "one-more:", url: URL_DB })).field).toBe("prefix");
      expect(engine.defineProbe({ prefix: "res05:", url: URL_PATHS }).probe.url).toBe(URL_PATHS);
      expect(engine.listProbes()).toHaveLength(20);
    });

    it("removes a probe whose stored prefix no new probe may have (issue 156)", () => {
      for (const prefix of ["db\u00AD:", "path:src/\u3164/"]) {
        expect(inputError(() => engine.defineProbe({ prefix, url: URL_DB })).field).toBe("key");
        expect(inputError(() => engine.removeProbe(prefix)).field).toBe("key"); // not stored: refused like any other key
        store.putProbe({ prefix, url: URL_DB, timeoutMs: 1_000, retries: 0, definedAt: 0 });
        expect(engine.removeProbe(prefix)).toBe(true);
        expect(ledger().at(-1)).toMatchObject({ event: "probe_removed", key: prefix });
      }
      expect(engine.listProbes()).toEqual([]);
    });

    it("removes a probe by its exact prefix and rotates the secret", () => {
      const { secret } = engine.defineProbe({ prefix: "db:", url: URL_DB });
      expect(engine.removeProbe("db")).toBe(false);
      expect(engine.removeProbe("db:")).toBe(true);
      expect(engine.removeProbe("db:")).toBe(false);
      expect(engine.listProbes()).toEqual([]);
      const rotated = engine.rotateProbeSecret();
      expect(rotated.secret).toMatch(/^almprobe_/);
      expect(rotated.secret).not.toBe(secret);
      expect(store.getProbeSecret()).toBe(rotated.secret);
      expect(ledger().slice(-2).map((e) => [e.event, e.key])).toEqual([["probe_removed", "db:"], ["probe_secret_issued", undefined]]);
      expect(JSON.stringify(ledger())).not.toContain(rotated.secret);
      // With a secret already issued, the next probe does not issue another.
      expect(engine.defineProbe({ prefix: "db:", url: URL_DB }).secret).toBeUndefined();
    });

    it("accepts loopback probe URLs only when allowLocalProbes is set (local development)", () => {
      expect(inputError(() => engine.defineProbe({ prefix: "db:", url: "http://localhost:8788/probe" })).field).toBe("url");
      const local = new CoordinationEngine(store, () => clock, undefined, { allowLocalProbes: true });
      expect(local.defineProbe({ prefix: "db:", url: "http://localhost:8788/probe" }).probe.host).toBe("localhost:8788");
      expect(inputError(() => local.defineProbe({ prefix: "db:", url: "http://192.168.1.5/probe" })).field).toBe("url");
    });
  });

  describe("which probes cover a key", () => {
    it("matches ordinary keys by prefix and path keys by overlap, never across the two", () => {
      engine.defineProbe({ prefix: "db:", url: URL_DB });
      engine.defineProbe({ prefix: "path:src/api/", url: URL_PATHS });
      engine.defineProbe({ prefix: "path:**/*.sql", url: URL_PATHS });
      const covering = (key: string) => engine.probesFor(key).map((p) => p.prefix);
      expect(covering("db:schema")).toEqual(["db:"]);
      expect(covering("migrations")).toEqual([]);
      expect(covering("path:src/api/user.ts")).toEqual(["path:src/api/"]);
      expect(covering("path:src/")).toEqual(["path:**/*.sql", "path:src/api/"]); // a directory lease covers both
      expect(covering("path:src/web/a.ts")).toEqual([]);
      expect(covering("path:db/init.sql")).toEqual(["path:**/*.sql"]);
      expect(covering("path:db:schema")).toEqual([]);
    });
  });

  describe("takeover where a probe is configured", () => {
    const DB = { prefix: "db:", url: URL_DB };
    function stale() {
      const [a, b] = [agent("a"), agent("b")];
      const lease = grant(a, "db:schema");
      engine.defineProbe(DB);
      clock += 4 * MIN;
      return { a, b, lease };
    }

    it("plans the probe only when the takeover would otherwise go ahead, and plans read-only", () => {
      const [a, b, c] = [agent("a"), agent("b"), agent("c")];
      const lease = grant(a, "db:schema");
      const other = grant(c, "migrations");
      const { secret } = engine.defineProbe(DB);
      const rows = ledger().length;
      expect(engine.planTakeover({ agentId: b, leaseId: lease.id, nonce: nonce() })).toBeUndefined(); // heartbeat fresh
      clock += 4 * MIN;
      const plan = engine.planTakeover({ agentId: b, leaseId: lease.id, nonce: nonce() });
      expect(plan).toMatchObject({ lease: { id: lease.id, key: "db:schema" }, probes: [{ prefix: "db:", url: URL_DB }], secret });
      expect(engine.planTakeover({ agentId: b, leaseId: other.id, nonce: nonce() })).toBeUndefined(); // no probe covers migrations
      expect(engine.planTakeover({ agentId: b, leaseId: "nope", nonce: nonce() })).toBeUndefined();
      expect(engine.planTakeover({ agentId: "ghost", leaseId: lease.id, nonce: nonce() })).toBeUndefined();
      const high = grant(b, "deploy:prod");
      expect(engine.planTakeover({ agentId: b, leaseId: lease.id, nonce: nonce() })).toBeUndefined(); // rank violation
      expect(ledger().length).toBe(rows + 1); // only the claim above wrote anything
      engine.release(b, high.id);
      const used = nonce();
      engine.takeover({ agentId: b, leaseId: lease.id, nonce: used }, [outcome(DB, "busy")]);
      expect(engine.planTakeover({ agentId: b, leaseId: lease.id, nonce: used })).toBeUndefined(); // answered before
      expect(() => engine.planTakeover({ agentId: b, leaseId: "", nonce: nonce() })).toThrow(InputError);
    });

    it("grants when the probe says free, records the evidence, and ignores the client's flag", () => {
      const { a, b, lease } = stale();
      const r = engine.takeover({ agentId: b, leaseId: lease.id, nonce: nonce(), probeConfirmedFree: false }, [outcome(DB, "free", { note: "idle" })]);
      if (r.status !== "granted") throw new Error(`expected a takeover, got ${JSON.stringify(r)}`);
      const evidence = {
        source: "server",
        verdict: "free",
        latencyMs: 42,
        checks: [{ prefix: "db:", host: "probe.example.com", verdict: "free", latencyMs: 42, attempts: 1, status: 200, note: "idle" }],
      };
      expect(r.probe).toEqual(evidence);
      expect(r.previousHolder).toBe(a);
      expect(r.lease.fencingToken).toBeGreaterThan(lease.fencingToken);
      expect(ledger().at(-1)).toMatchObject({ event: "takeover", agentId: b, key: "db:schema", detail: `from ${a}`, probe: evidence });
      expect(engine.validateFence("db:schema", lease.fencingToken)).toBe(false);
    });

    it("refuses when the probe says busy, even though the client asserts the resource is free", () => {
      const { a, b, lease } = stale();
      const r = engine.takeover({ agentId: b, leaseId: lease.id, nonce: nonce(), probeConfirmedFree: true }, [outcome(DB, "busy", { note: "deploy running" })]);
      expect(r).toMatchObject({ status: "denied", reason: "probe_busy", probe: { source: "server", verdict: "busy", checks: [{ verdict: "busy", note: "deploy running" }] } });
      expect(ledger().at(-1)).toMatchObject({ event: "takeover_denied", key: "db:schema", leaseId: lease.id, detail: "probe_busy: db:", probe: { verdict: "busy" } });
      expect(engine.holders("db:schema").map((l) => [l.agentId, l.fencingToken])).toEqual([[a, lease.fencingToken]]);
    });

    it("refuses when the probe gives no usable answer", () => {
      const { b, lease } = stale();
      const r = engine.takeover({ agentId: b, leaseId: lease.id, nonce: nonce(), probeConfirmedFree: true }, [outcome(DB, "error", { error: "http_status", status: 503, attempts: 2 })]);
      expect(r).toMatchObject({ status: "denied", reason: "probe_failed", probe: { verdict: "error", checks: [{ error: "http_status", status: 503, attempts: 2 }] } });
      expect(ledger().at(-1)).toMatchObject({ event: "takeover_denied", detail: "probe_failed: db: http_status 503" });
    });

    it("never accepts the client's assertion alone where a probe is configured", () => {
      const { b, lease } = stale();
      const r = engine.takeover({ agentId: b, leaseId: lease.id, nonce: nonce(), probeConfirmedFree: true });
      expect(r).toMatchObject({ status: "denied", reason: "probe_failed", probe: { source: "server", verdict: "error", checks: [{ prefix: "db:", error: "not_probed", attempts: 0 }] } });
    });

    it("needs every covering probe to say free, and counts an outcome for an older URL as not probed", () => {
      const { b, lease } = stale();
      const SCHEMA = { prefix: "db:sch", url: URL_PATHS };
      engine.defineProbe(SCHEMA);
      expect(engine.takeover({ agentId: b, leaseId: lease.id, nonce: nonce() }, [outcome(DB, "free"), outcome(SCHEMA, "busy")])).toMatchObject({ reason: "probe_busy" });
      expect(ledger().at(-1)!.detail).toBe("probe_busy: db:sch");
      // Busy outranks an error: the resource is in use whatever the other probe says.
      expect(engine.takeover({ agentId: b, leaseId: lease.id, nonce: nonce() }, [outcome(DB, "error", { error: "timeout" }), outcome(SCHEMA, "busy")])).toMatchObject({ reason: "probe_busy" });
      // The schema probe moved to a new URL while the old one was being asked.
      engine.defineProbe({ ...SCHEMA, url: "https://moved.example.org/p" });
      const r = engine.takeover({ agentId: b, leaseId: lease.id, nonce: nonce() }, [outcome(DB, "free"), outcome(SCHEMA, "free")]);
      expect(r).toMatchObject({ reason: "probe_failed", probe: { checks: [{ prefix: "db:", verdict: "free" }, { prefix: "db:sch", host: "moved.example.org", error: "not_probed" }] } });
      const ok = engine.takeover({ agentId: b, leaseId: lease.id, nonce: nonce() }, [outcome(DB, "free", { latencyMs: 10 }), outcome({ ...SCHEMA, url: "https://moved.example.org/p" }, "free", { latencyMs: 90 })]);
      expect(ok).toMatchObject({ status: "granted", probe: { verdict: "free", latencyMs: 90 } });
    });

    it("stores the answer under the nonce, so a retry cannot ask again for a better one", () => {
      const { b, lease } = stale();
      const once = { agentId: b, leaseId: lease.id, nonce: nonce() };
      const refused = engine.takeover(once, [outcome(DB, "busy")]);
      expect(engine.takeover(once, [outcome(DB, "free")])).toEqual(refused);
      expect(engine.takeover({ ...once, nonce: nonce() }, [outcome(DB, "free")]).status).toBe("granted");
    });

    it("lets a heartbeat that lands while the probe runs win", () => {
      const { a, b, lease } = stale();
      const req = { agentId: b, leaseId: lease.id, nonce: nonce() };
      expect(engine.planTakeover(req)).toBeDefined();
      engine.heartbeat(a); // the holder was only slow
      expect(engine.takeover(req, [outcome(DB, "free")])).toEqual({ status: "denied", reason: "heartbeat_fresh" });
    });

    it("falls back to the client's assertion, labelled as such, once no probe covers the key", () => {
      const { b, lease } = stale();
      engine.removeProbe("db:");
      const r = engine.takeover({ agentId: b, leaseId: lease.id, nonce: nonce(), probeConfirmedFree: true }, [outcome(DB, "busy")]);
      expect(r).toMatchObject({ status: "granted", probe: { source: "client", confirmed: true } });
    });
  });

  // A path probe matches keys by #37's rules (canonicalPath: NFC always, case-folded when the
  // workspace's pathCase is insensitive), the same parse claims, holders and fence use, so a
  // probe and a lease never disagree about which key they cover.
  describe("probe coverage follows path normalization (issue 037)", () => {
    const NFC = "Caf\u00e9"; // precomposed
    const NFD = "Cafe\u0301"; // e + combining acute
    const variants = {
      nfd: `path:${NFD}/menu.md`, // same name, other Unicode form
      lowerNfc: "path:caf\u00e9/menu.md", // case variant
      upperNfd: "path:CAFE\u0301/menu.md", // case variant in the other form
      other: "path:cafe/menu.md", // another name (no accent)
    };
    const expected = {
      sensitive: { nfd: true, lowerNfc: false, upperNfd: false, other: false },
      insensitive: { nfd: true, lowerNfc: true, upperNfd: true, other: false },
    } as const;

    for (const pathCase of ["sensitive", "insensitive"] as const) {
      it(`${pathCase}: a path probe covers exactly the keys a lease on its prefix covers`, () => {
        engine.setPathCase(pathCase);
        engine.defineProbe({ prefix: `path:${NFC}/`, url: URL_PATHS });
        const lease = grant(agent("a"), `path:${NFC}/`);
        for (const [name, key] of Object.entries(variants) as [keyof typeof variants, string][]) {
          const probed = engine.probesFor(key).map((p) => p.prefix);
          const held = engine.holders(key).map((l) => l.id);
          const fenced = engine.fence(key, lease.fencingToken).valid;
          expect({ name, probed: probed.length === 1, held: held.length === 1, fenced }).toEqual({
            name,
            probed: expected[pathCase][name],
            held: expected[pathCase][name],
            fenced: expected[pathCase][name],
          });
        }
      });

      it(`${pathCase}: a stale lease spelled differently from the probe is taken over only on the probe's answer`, () => {
        engine.setPathCase(pathCase);
        const DIR = { prefix: `path:${NFC}/`, url: URL_PATHS };
        engine.defineProbe(DIR);
        const a = agent("a");
        const c = agent("c");
        const nfdLease = grant(a, variants.nfd);
        // Another holder and file, so it neither re-claims nor ranks against a's lease.
        const caseLease = grant(agent("b"), "path:CAFE\u0301/list.md");
        clock += 4 * MIN; // both heartbeats stale

        // NFD: the same key under both settings, so the probe decides and the client's word is not enough.
        const req = { agentId: c, leaseId: nfdLease.id, nonce: nonce(), probeConfirmedFree: true };
        expect(engine.planTakeover(req)?.probes.map((p) => p.prefix)).toEqual([DIR.prefix]);
        expect(engine.takeover(req, [])).toMatchObject({ status: "denied", reason: "probe_failed", probe: { source: "server", checks: [{ error: "not_probed" }] } });
        const busy = engine.takeover({ ...req, nonce: nonce() }, [outcome(DIR, "busy")]);
        expect(busy).toMatchObject({ status: "denied", reason: "probe_busy" });
        const free = engine.takeover({ ...req, nonce: nonce() }, [outcome(DIR, "free")]);
        expect(free).toMatchObject({ status: "granted", probe: { source: "server", verdict: "free" } });

        // Case variant: covered only in an insensitive workspace. In a sensitive one it is another
        // path, no probe covers it, and the takeover is client-asserted.
        const caseReq = { agentId: agent("d"), leaseId: caseLease.id, nonce: nonce(), probeConfirmedFree: true };
        if (pathCase === "insensitive") {
          expect(engine.planTakeover(caseReq)?.probes.map((p) => p.prefix)).toEqual([DIR.prefix]);
          expect(engine.takeover(caseReq, [outcome(DIR, "busy")])).toMatchObject({ status: "denied", reason: "probe_busy" });
        } else {
          expect(engine.planTakeover(caseReq)).toBeUndefined();
          expect(engine.takeover(caseReq, [])).toMatchObject({ status: "granted", probe: { source: "client", confirmed: true } });
        }
      });
    }

    it("another spelling of a path prefix names the same probe, as for path definitions", () => {
      engine.defineProbe({ prefix: `path:${NFC}/`, url: URL_PATHS });
      // Sensitive: NFD is the same prefix (replaces, keeps the first spelling); a case variant is another.
      engine.defineProbe({ prefix: `path:${NFD}/`, url: URL_DB });
      expect(engine.listProbes().map((p) => [p.prefix, p.url])).toEqual([[`path:${NFC}/`, URL_DB]]);
      engine.defineProbe({ prefix: "path:caf\u00e9/", url: URL_PATHS });
      expect(engine.listProbes()).toHaveLength(2);
      expect(engine.removeProbe("path:caf\u00e9/")).toBe(true);

      // Insensitive: a case variant in either form is the same probe too.
      engine.setPathCase("insensitive");
      engine.defineProbe({ prefix: "path:CAFE\u0301/", url: URL_PATHS });
      expect(engine.listProbes().map((p) => [p.prefix, p.url])).toEqual([[`path:${NFC}/`, URL_PATHS]]);
      expect(engine.removeProbe("path:cafe\u0301/")).toBe(true);
      expect(engine.listProbes()).toEqual([]);
      expect(ledger().filter((e) => e.event === "probe_removed").map((e) => e.key)).toEqual(["path:caf\u00e9/", `path:${NFC}/`]);
    });
  });
}
