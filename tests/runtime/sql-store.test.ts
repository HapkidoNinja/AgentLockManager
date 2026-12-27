import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { CoordinationEngine } from "../../src/core/engine";
import { SqlStore } from "../../src/do/sql-store";
import { actorSuite } from "../actor.suite";
import { batchClaimSuite } from "../batch-claim.suite";
import { changeCheckSuite } from "../change-check.suite";
import { engineSuite } from "../engine.suite";
import { escalationSuite } from "../escalation.suite";
import { fenceSuite } from "../fence.suite";
import { grantsSuite } from "../grants.suite";
import { ledgerModeSuite } from "../ledger-mode.suite";
import { pathNormalizationSuite } from "../path-normalization.suite";
import { probeSuite } from "../probe.suite";
import { reachabilitySuite } from "../reachability.suite";
import { refusalSuite } from "../refusal.suite";
import { retentionSuite } from "../retention.suite";
import { tokenHistorySuite } from "../token-history.suite";
import { waitingSuite } from "../waiting.suite";

let counter = 0;

/** Runs fn inside a fresh Coordinator, so with fresh SQLite storage. SqlStore only works in there. */
function inFreshStorage<T>(fn: (storage: DurableObjectStorage) => Promise<T> | T): Promise<T> {
  const stub = env.COORDINATOR.get(env.COORDINATOR.idFromName(`sql-store-${++counter}`));
  return runInDurableObject(stub, (_instance, state) => fn(state.storage));
}

let current: DurableObjectStorage;
describe("engine over SqlStore", () =>
  engineSuite(
    () => new SqlStore(current),
    (fn) => inFreshStorage((storage) => { current = storage; return fn(); }),
  ));

describe("overlap queries over SqlStore", () =>
  changeCheckSuite(
    () => new SqlStore(current),
    (fn) => inFreshStorage((storage) => { current = storage; return fn(); }),
  ));

describe("path normalization over SqlStore", () =>
  pathNormalizationSuite(
    () => new SqlStore(current),
    (fn) => inFreshStorage((storage) => { current = storage; return fn(); }),
  ));

describe("fence validation over SqlStore", () =>
  fenceSuite(
    () => new SqlStore(current),
    (fn) => inFreshStorage((storage) => { current = storage; return fn(); }),
  ));

describe("probes over SqlStore", () =>
  probeSuite(
    () => new SqlStore(current),
    (fn) => inFreshStorage((storage) => { current = storage; return fn(); }),
  ));

describe("signed grants over SqlStore", () =>
  grantsSuite(
    () => new SqlStore(current),
    (fn) => inFreshStorage((storage) => { current = storage; return fn(); }),
  ));

describe("refused writes over SqlStore", () =>
  refusalSuite(
    () => new SqlStore(current),
    (fn) => inFreshStorage((storage) => { current = storage; return fn(); }),
  ));

describe("waiting agents over SqlStore", () =>
  waitingSuite(
    () => new SqlStore(current),
    (fn) => inFreshStorage((storage) => { current = storage; return fn(); }),
  ));

describe("retention over SqlStore", () =>
  retentionSuite(
    () => new SqlStore(current),
    (fn) => inFreshStorage((storage) => { current = storage; return fn(); }),
  ));

describe("ledger actor over SqlStore", () =>
  actorSuite(
    () => new SqlStore(current),
    (fn) => inFreshStorage((storage) => { current = storage; return fn(); }),
  ));

describe("escalation over SqlStore", () =>
  escalationSuite(
    () => new SqlStore(current),
    (fn) => inFreshStorage((storage) => { current = storage; return fn(); }),
  ));

describe("reachability over SqlStore", () =>
  reachabilitySuite(
    () => new SqlStore(current),
    (fn) => inFreshStorage((storage) => { current = storage; return fn(); }),
  ));

describe("lease mode in the ledger over SqlStore", () =>
  ledgerModeSuite(
    () => new SqlStore(current),
    (fn) => inFreshStorage((storage) => { current = storage; return fn(); }),
  ));

describe("batch claims over SqlStore", () =>
  batchClaimSuite(
    () => new SqlStore(current),
    (fn) => inFreshStorage((storage) => { current = storage; return fn(); }),
  ));

describe("token history over SqlStore", () =>
  tokenHistorySuite(
    () => new SqlStore(current),
    (fn) => inFreshStorage((storage) => { current = storage; return fn(); }),
  ));

describe("SqlStore", () => {
  it("rolls back lease and ledger rows when transactionSync throws", () => inFreshStorage((storage) => {
    const store = new SqlStore(storage);
    expect(() =>
      store.transaction(() => {
        store.putLease({
          id: "x", key: "k", agentId: "a", mode: "exclusive", rank: 1,
          fencingToken: 1, grantedAt: 1, heartbeatAt: 1, ttlMs: 1000,
        });
        store.appendLedger({ ts: 1, event: "claim_granted" });
        throw new Error("boom");
      }),
    ).toThrow("boom");
    expect(store.allLeases()).toHaveLength(0);
    expect(store.readLedger()).toHaveLength(0);
  }));

  it("persists across store instances over the same storage", () => inFreshStorage((storage) => {
    const first = new CoordinationEngine(new SqlStore(storage));
    first.defineResource({ key: "r", rank: 1 });
    const second = new CoordinationEngine(new SqlStore(storage));
    expect(second.state().resources.map((r) => r.key)).toEqual(["r"]);
  }));
});

describe("token expiry over SqlStore", () => {
  it("round-trips expiresAt and still reads tokens stored without it", () =>
    inFreshStorage((storage) => {
      const store = new SqlStore(storage);
      store.putToken({ id: "old", hash: "a".repeat(64), role: "admin", createdAt: 1 });
      store.putToken({ id: "new", hash: "b".repeat(64), role: "admin", createdAt: 1, expiresAt: 99 });
      expect(store.getToken("old")!.expiresAt).toBeUndefined();
      expect(store.getTokenByHash("b".repeat(64))!.expiresAt).toBe(99);
      const engine = new CoordinationEngine(store, () => 100, () => crypto.randomUUID());
      expect(() => engine.authenticate({ kind: "token", hash: "b".repeat(64) })).toThrow("Invalid or revoked token.");
      expect(engine.authenticate({ kind: "token", hash: "a".repeat(64) }).role).toBe("admin");
    }));
});
