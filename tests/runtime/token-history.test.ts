import { env, evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import { CoordinationEngine } from "../../src/core/engine";
import { HISTORY_FLOOR, REPLAY_ROWS } from "../../src/core/token-history";
import type { LedgerEvent } from "../../src/core/types";
import { SqlStore } from "../../src/do/sql-store";

// The token history of a workspace from before docs/issues/129, built when its Durable Object opens, in the Workers runtime.

const HOUR = 3_600_000;
let counter = 0;

/**
 * An object with `pairs` leases granted and released in its ledger, one lease held, and no history, as an older version
 * leaves it. `rolledBack`: the held lease is in its history, and the older version came after.
 */
async function oldWorkspace(pairs: number, rolledBack = false) {
  const stub = env.COORDINATOR.get(env.COORDINATOR.idFromName(`history-${++counter}`));
  const inObject = <R>(fn: (instance: any, state: DurableObjectState) => R | Promise<R>) => runInDurableObject(stub, fn);
  const agents = await inObject((instance) => ["a", "b"].map((name) => instance.engine.registerAgent(name).id as string));
  const held = await inObject((instance) => {
    const engine = instance.engine as CoordinationEngine;
    const r = engine.claim({ agentId: agents[0], key: "path:held/", nonce: "held", ttlMs: HOUR });
    if (r.status !== "granted") throw new Error(r.status);
    return r.lease;
  });
  await inObject((_i, state) => {
    const sql = state.storage.sql;
    state.storage.transactionSync(() => {
      const at = Date.now();
      for (let n = 1; n <= pairs; n++) {
        const token = held.fencingToken + n;
        // Directories of 50 files, 5,000 files in all, so keys are claimed again and again, as in real use.
        const row = { agentId: agents[n % 2], key: `path:src/dir${n % 100}/file${n % 5000}.ts`, mode: "exclusive", leaseId: crypto.randomUUID(), fencingToken: token };
        for (const event of ["claim_granted", "release"]) sql.exec("INSERT INTO ledger (ts, event, body) VALUES (?, ?, ?)", at, event, JSON.stringify(row));
      }
      sql.exec("UPDATE counters SET value = ? WHERE name = 'fence'", held.fencingToken + pairs);
      if (!rolledBack) forget(sql);
    });
  });
  return { stub, inObject, agents, held };
}

function forget(sql: SqlStorage): void {
  sql.exec("DELETE FROM token_history");
  sql.exec("DELETE FROM lease_spans");
  sql.exec("DELETE FROM counters WHERE name LIKE 'history%'");
}

/** From here on every build fails part of the way, until the trigger is dropped. */
const failBuilds = (state: DurableObjectState, token: number) =>
  void state.storage.sql.exec(`CREATE TRIGGER stop BEFORE INSERT ON token_history WHEN NEW.token = ${token} BEGIN SELECT RAISE(ABORT, 'stopped'); END`);

const count = (state: DurableObjectState, table: string) => Number(state.storage.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`).one().n);

describe("token history of an existing workspace (docs/issues/129)", () => {
  it("is built when the object opens, from as many ledger rows as it reads at most", async () => {
    const pairs = REPLAY_ROWS / 2;
    const { stub, inObject, held } = await oldWorkspace(pairs);
    // An object that opens without this to do, for comparison. The clock inside does not move during synchronous work, so both are timed from outside.
    const time = async (open: () => Promise<unknown>) => {
      const started = performance.now();
      await open();
      return performance.now() - started;
    };
    await evictDurableObject(stub);
    const building = await time(() => inObject(() => undefined));
    await evictDurableObject(stub);
    const plain = await time(() => inObject(() => undefined));
    console.info(`history of ${REPLAY_ROWS} ledger rows: opened in ${Math.round(building)} ms, ${Math.round(plain)} ms without it`);
    // About 2 s on a desktop machine. The bound only catches a change of scale, on any machine.
    expect(building - plain).toBeLessThan(20_000);
    const built = await inObject((instance, state) => ({
      records: count(state, "token_history"),
      spans: count(state, "lease_spans"),
      last: instance.engine.tokenHistory(held.fencingToken + pairs).status,
      held: instance.engine.tokenHistory(held.fencingToken),
    }));
    // The held lease's grant is older than the rows it reads, so its record comes from the lease itself.
    expect(built).toMatchObject({ records: pairs + 1, last: "released", held: { status: "live", key: "path:held/", leaseId: held.id } });
    expect(built.spans).toBe(5_001);
  }, 120_000);

  it("catches up when it opens after a rollback, from as many rows", async () => {
    const pairs = REPLAY_ROWS / 2;
    const { stub, inObject, held } = await oldWorkspace(pairs, true);
    await evictDurableObject(stub);
    const started = performance.now();
    await inObject(() => undefined);
    const took = performance.now() - started;
    console.info(`history after a rollback, ${REPLAY_ROWS} ledger rows: opened in ${Math.round(took)} ms`);
    expect(took).toBeLessThan(20_000);
    const seen = await inObject((instance, state) => ({
      records: count(state, "token_history"),
      floor: new SqlStore(state.storage).getMeta(HISTORY_FLOOR),
      last: instance.engine.tokenHistory(held.fencingToken + pairs).status,
      held: instance.engine.tokenHistory(held.fencingToken).status,
    }));
    expect(seen).toEqual({ records: pairs + 1, floor: 0, last: "released", held: "live" });
  }, 120_000);

  it("runs again after an interruption, which leaves nothing behind", async () => {
    const { stub, inObject, held } = await oldWorkspace(500);
    // The build fails part of the way, as if the object had been stopped in it.
    await inObject((_i, state) => failBuilds(state, held.fencingToken + 300));
    await evictDurableObject(stub);
    const half = await inObject((instance, state) => {
      const engine = instance.engine as CoordinationEngine;
      const seen = { records: count(state, "token_history"), spans: count(state, "lease_spans"), floor: new SqlStore(state.storage).getMeta(HISTORY_FLOOR), token: engine.tokenHistory(held.fencingToken).status };
      // Leases work meanwhile, and a change by a recognised agent fails.
      expect(engine.release(held.agentId, held.id)).toBe(true);
      expect(engine.checkChange({ agentId: held.agentId, paths: ["held/x"], fences: [{ key: held.key, fencingToken: held.fencingToken }] })).toMatchObject({ ok: false, buildingHistory: true });
      state.storage.sql.exec("DROP TRIGGER stop");
      return seen;
    });
    expect(half).toEqual({ records: 0, spans: 0, floor: undefined, token: "no_record" });
    await evictDurableObject(stub);
    const after = await inObject((instance, state) => ({ records: count(state, "token_history"), token: instance.engine.tokenHistory(held.fencingToken).status }));
    expect(after).toEqual({ records: 501, token: "released" }); // with the release that happened in between
  });

  it("makes every watched pull request due once, so its check is judged with the history", async () => {
    const { stub, inObject } = await oldWorkspace(5);
    const mark = () => inObject((_i, state) => state.storage.sql.exec("SELECT mark, due_at FROM github_pulls").toArray() as { mark: number; due_at: number | null }[]);
    await inObject((instance, state) => {
      instance.github.track({ ref: { workspace: "w", repoId: 1, repo: "o/r", installationId: 2, number: 3 } });
      state.storage.sql.exec("UPDATE github_pulls SET due_at = NULL, mark = 1");
      forget(state.storage.sql);
    });
    await evictDurableObject(stub);
    expect(await mark()).toEqual([{ mark: 2, due_at: expect.any(Number) }]);
    await inObject((_i, state) => void state.storage.sql.exec("UPDATE github_pulls SET due_at = NULL"));
    await evictDurableObject(stub);
    expect(await mark()).toEqual([{ mark: 2, due_at: null }]);
  });

  it("is built by the alarm's retry after a failure, without a reopen, and every watched pull request is then checked again", async () => {
    const { stub, inObject, agents, held } = await oldWorkspace(20);
    const RETRY = 5 * 60_000;
    await inObject((instance, state) => {
      instance.github.track({ ref: { workspace: "w", repoId: 1, repo: "o/r", installationId: 2, number: 3 } });
      state.storage.sql.exec("UPDATE github_pulls SET due_at = NULL, mark = 1");
      failBuilds(state, held.fencingToken + 10);
      return state.storage.deleteAlarm();
    });
    await evictDurableObject(stub);
    const look = () =>
      inObject(async (instance, state) => ({
        attempts: instance.attempts as number | undefined, // set below on this instance only, so a reopen would lose it
        alarmIn: ((await state.storage.getAlarm()) ?? Infinity) - Date.now(),
        building: instance.engine.checkChange({ agentId: agents[0], paths: ["src/dir1/file1.ts"] }).buildingHistory as true | undefined,
        records: count(state, "token_history"),
        leases: count(state, "leases"),
        mark: Number(state.storage.sql.exec("SELECT mark FROM github_pulls").one().mark),
      }));
    // The failed build at the open arms the alarm itself: nothing else happens in this workspace.
    await inObject((instance) => {
      instance.attempts = 0;
      const build = instance.buildTokenHistory.bind(instance);
      instance.buildTokenHistory = () => { instance.attempts++; build(); };
    });
    // It is due at once, for the pull request that the failure made due (mark 2).
    const opened = await look();
    expect(opened).toMatchObject({ attempts: 0, building: true, records: 0, leases: 1, mark: 2 });
    expect(opened.alarmIn).toBeLessThanOrEqual(RETRY);

    // An alarm for something else does not bring the next attempt forward.
    await runDurableObjectAlarm(stub);
    const early = await look();
    expect(early).toMatchObject({ attempts: 0, building: true });
    expect(early.alarmIn).toBeGreaterThan(RETRY - 60_000);
    expect(early.alarmIn).toBeLessThanOrEqual(RETRY);

    // A retry that fails stops neither the expiry sweep nor the re-arm, and the next one waits as long again.
    await inObject((instance) => {
      instance.engine.now = () => Date.now() + 2 * HOUR; // the held lease has lapsed
      instance.historyRetryAt = Date.now();
    });
    await runDurableObjectAlarm(stub);
    const failed = await look();
    expect(failed).toMatchObject({ attempts: 1, building: true, records: 0, leases: 0, mark: 2 });
    expect(failed.alarmIn).toBeGreaterThan(RETRY - 60_000);
    expect(failed.alarmIn).toBeLessThanOrEqual(RETRY);

    await inObject((instance, state) => {
      state.storage.sql.exec("DROP TRIGGER stop");
      instance.historyRetryAt = Date.now();
    });
    await runDurableObjectAlarm(stub);
    const built = await look();
    expect(built).toMatchObject({ attempts: 2, records: 21, mark: 3 });
    expect(built.building).toBeUndefined();

    // Then the workspace settles: no more attempts, and no wake-up for them.
    await inObject((instance) => void (instance.historyRetryAt = Date.now()));
    await runDurableObjectAlarm(stub);
    const settled = await look();
    expect(settled).toMatchObject({ attempts: 2, mark: 3 });
    expect(settled.alarmIn).toBeGreaterThan(HOUR);
  });

  describe("a pull request with a pass already posted", () => {
    const RETRY = 5 * 60_000;
    /** An object whose build fails from its next open on, with one watched pull request that has its pass and nothing due. */
    async function passedThenFailing() {
      const w = await oldWorkspace(20);
      const pull = () =>
        w.inObject((_i, state) => {
          const r = state.storage.sql.exec("SELECT watch, mark FROM github_pulls").one() as { watch: string; mark: number };
          return { mark: r.mark, madeDue: count(state, "made_due"), posted: JSON.parse(r.watch).posted.conclusion };
        });
      const isDue = () => w.inObject((_i, state) => state.storage.sql.exec("SELECT due_at FROM github_pulls").one().due_at !== null);
      const settle = () => w.inObject((_i, state) => void state.storage.sql.exec("UPDATE github_pulls SET due_at = NULL"));
      const alarmIn = () => w.inObject(async (_i, state) => ((await state.storage.getAlarm()) ?? Infinity) - Date.now());
      const retry = async () => {
        await w.inObject((instance) => void (instance.historyRetryAt = Date.now()));
        await runDurableObjectAlarm(w.stub);
      };
      await w.inObject((instance, state) => {
        instance.github.track({ ref: { workspace: "w", repoId: 1, repo: "o/r", installationId: 2, number: 3 } });
        const posted = JSON.stringify({ sha: "a".repeat(40), digest: "d", checkRunId: 9, conclusion: "success" });
        state.storage.sql.exec("UPDATE github_pulls SET due_at = NULL, mark = 1, watch = json_set(watch, '$.posted', json(?))", posted);
        // A due check has the alarm fire at once, and that clears due_at (no GitHub App here). So each time it becomes due is counted.
        state.storage.sql.exec("CREATE TABLE made_due (mark INTEGER)");
        state.storage.sql.exec("CREATE TRIGGER count_due AFTER UPDATE ON github_pulls WHEN OLD.due_at IS NULL AND NEW.due_at IS NOT NULL BEGIN INSERT INTO made_due VALUES (NEW.mark); END");
        failBuilds(state, w.held.fencingToken + 10);
        return state.storage.deleteAlarm();
      });
      return { ...w, pull, isDue, settle, alarmIn, retry };
    }

    it("is checked again when the build fails, once for each run of failures", async () => {
      const { stub, inObject, held, pull, isDue, settle, retry } = await passedThenFailing();
      expect(await pull()).toEqual({ mark: 1, madeDue: 0, posted: "success" });
      await evictDurableObject(stub);
      expect(await pull()).toEqual({ mark: 2, madeDue: 1, posted: "success" });
      await vi.waitFor(async () => expect(await isDue()).toBe(false), 5_000); // the alarm took it now, not with the next attempt

      // Neither the alarm's retries nor a reopen in the same run of failures makes it due once more.
      await settle();
      await retry();
      expect(await pull()).toMatchObject({ mark: 2, madeDue: 1 });
      await evictDurableObject(stub);
      expect(await pull()).toMatchObject({ mark: 2, madeDue: 1 });

      // The build that succeeds ends the run of failures, so a later one counts again.
      await inObject((_i, state) => void state.storage.sql.exec("DROP TRIGGER stop"));
      await retry();
      expect(await pull()).toMatchObject({ mark: 3, madeDue: 2 });
      await settle();
      await inObject((_i, state) => {
        forget(state.storage.sql);
        failBuilds(state, held.fencingToken + 10);
      });
      await evictDurableObject(stub);
      expect(await pull()).toMatchObject({ mark: 4, madeDue: 3 });
    });

    it("a fault in making it due stops neither the open nor the alarm, and the next failed attempt makes up for it", async () => {
      const { stub, inObject, held, pull, alarmIn, retry } = await passedThenFailing();
      await inObject((_i, state) => void state.storage.sql.exec("CREATE TRIGGER no_recheck BEFORE UPDATE ON github_pulls BEGIN SELECT RAISE(ABORT, 'no recheck'); END"));
      await evictDurableObject(stub);
      expect(await pull()).toMatchObject({ mark: 1, madeDue: 0 }); // it opened
      expect(await alarmIn()).toBeLessThanOrEqual(RETRY);
      expect(await inObject((instance) => instance.engine.release(held.agentId, held.id))).toBe(true);
      await retry();
      expect(await pull()).toMatchObject({ mark: 1, madeDue: 0 });
      expect(await alarmIn()).toBeLessThanOrEqual(RETRY);
      expect(await alarmIn()).toBeGreaterThan(RETRY - 60_000);

      await inObject((_i, state) => void state.storage.sql.exec("DROP TRIGGER no_recheck"));
      await retry();
      expect(await pull()).toMatchObject({ mark: 2, madeDue: 1 });
    });
  });

  it("answers a check without scanning the ledger or the history", async () => {
    const { inObject, stub, held } = await oldWorkspace(20_000);
    await evictDurableObject(stub);
    const read = await inObject((_i, state) => {
      const store = new SqlStore(state.storage);
      let rows = 0;
      const sql = state.storage.sql;
      const counting = { exec: (q: string, ...b: unknown[]) => { const c = sql.exec(q, ...(b as SqlStorageValue[])); const all = c.toArray(); rows += c.rowsRead; return { toArray: () => all, one: () => all[0] }; } };
      (store as unknown as { storage: unknown }).storage = { sql: counting, transactionSync: (f: () => unknown) => f() };
      const engine = new CoordinationEngine(store);
      const r = engine.checkChange({ agentId: held.agentId, paths: ["src/dir1/file1.ts", "held/x", "README.md"], fences: [{ key: held.key, fencingToken: held.fencingToken }] });
      expect(r.fences[0].valid).toBe(true);
      return rows;
    });
    expect(read).toBeLessThan(200);
  });
});
