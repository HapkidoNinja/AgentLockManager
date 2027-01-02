import { env, runInDurableObject } from "cloudflare:test";
import { expect, it } from "vitest";
import { highestLedgerSeq, LEDGER_SEQ_JUMP } from "../../src/do/restore";

// What the Workers runtime lets a Durable Object read of SQLite's own count (M1 of issue 173). A restore end to end, with
// approvals, is in restore.test.ts. Only staging shows what the real platform does: docs/runbooks/restore.md.
it("the runtime gives SQLite's own count of the ledger, also after every row is deleted", async () => {
  await runInDurableObject(env.COORDINATOR.get(env.COORDINATOR.idFromName("approvals-sequence")), (instance, state) => {
    const { sql } = state.storage;
    const engine = (instance as any).engine;
    for (let i = 0; i < 5; i++) engine.defineResource({ key: `k${i}`, rank: 1 });
    const highest = Number(sql.exec("SELECT MAX(seq) AS v FROM ledger").one().v);
    expect(highest).toBeGreaterThanOrEqual(5);
    sql.exec("DELETE FROM ledger");
    expect(Number(sql.exec("SELECT seq FROM sqlite_sequence WHERE name = 'ledger'").one().seq)).toBe(highest);
    expect(highestLedgerSeq(sql)).toBe(highest);
    expect(highest).toBeLessThan(LEDGER_SEQ_JUMP);
  });
});
