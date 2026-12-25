import type pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, it } from "vitest";
import { check, grant, outcome, until, World } from "./harness";
import { random } from "./random";

// G3c: 200 generations race for one key over 8 connections. Speed does not decide whether they meet: each round, the test
// holds the key's row until PostgreSQL reports all 8 sessions waiting for it, and only then lets go. The 8 generations of a
// round are all newer than the mark (an older one would be refused without waiting), and arrive in random order.

const CONNECTIONS = 8;
const ROUNDS = 25;

let w: World;
let clients: pg.Client[];
beforeAll(async () => {
  w = await World.create();
  clients = await Promise.all(Array.from({ length: CONNECTIONS }, (_, i) => w.server.connect(i % 2 ? "agent_b" : "agent_a")));
});
afterAll(() => w?.destroy());
beforeEach(async () => {
  await w.reset();
  await w.admin.query("ALTER TABLE entries DISABLE TRIGGER alm_guard; DELETE FROM entries; ALTER TABLE entries ENABLE ALWAYS TRIGGER alm_guard");
});

async function race(seed: number) {
  const { shuffle } = random(seed);
  const results: { generation: number; result: string }[] = [];
  let waited = 0;
  const barrier = await w.server.connect();
  for (let round = 0; round < ROUNDS; round++) {
    const generations = shuffle(Array.from({ length: CONNECTIONS }, (_, i) => round * CONNECTIONS + i + 1));
    await barrier.query("BEGIN");
    await barrier.query("SELECT FROM alm.marks WHERE key = 'backfill' FOR UPDATE");
    const racing = clients.map(async (c, i) => {
      const generation = generations[i];
      const result = await outcome(async () => {
        await c.query("BEGIN");
        await c.query("SELECT alm.enter($1)", [grant(i % 2 ? "b" : "a", generation)]);
        await c.query("INSERT INTO entries (generation) VALUES ($1)", [generation]);
        return (await c.query("COMMIT")).command;
      });
      if (result !== "COMMIT") await c.query("ROLLBACK");
      results.push({ generation, result });
    });
    let waiting = 0;
    await until("all sessions wait for the row", async () => {
      waiting = (await w.admin.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE usename LIKE 'agent_%' AND wait_event_type = 'Lock'")).rows[0].n;
      return waiting === CONNECTIONS;
    });
    waited += waiting;
    await barrier.query("COMMIT");
    await Promise.all(racing);
  }
  await barrier.end();
  // `seq` is assigned while the key's row is held, so it is the order in which the transactions happened.
  const order = (await w.admin.query("SELECT generation::int AS g FROM entries ORDER BY seq")).rows.map((r) => r.g as number);
  const committed = results.filter((r) => r.result === "COMMIT").map((r) => r.generation);
  return {
    waited,
    attempts: results.length,
    outOfOrder: order.filter((g, i) => i > 0 && g < order[i - 1]).length,
    sameAsCommitted: JSON.stringify([...order].sort((x, y) => x - y)) === JSON.stringify(committed.sort((x, y) => x - y)),
    otherRefusals: [...new Set(results.map((r) => r.result))].filter((r) => r !== "COMMIT" && r !== "superseded"),
    newestCommitted: order.at(-1),
    refusedSome: committed.length < results.length,
  };
}

describe("G3c the race", () => {
  const good = { waited: 200, attempts: 200, outOfOrder: 0, sameAsCommitted: true, otherRefusals: [], newestCommitted: 200, refusedSome: true };
  for (const seed of [1, 2, 3, 4, 5]) {
    it(`never commits out of generation order (seed ${seed})`, async () => {
      check("G3c", `200 generations, 8 connections, all 8 waiting at once in each of ${ROUNDS} rounds, seed ${seed}`, await race(seed), good);
    });
  }

  it("CONTROL: the same race catches a check that is not atomic with the raise", async () => {
    const source: string = (await w.admin.query("SELECT pg_get_functiondef('alm.enter(text)'::regprocedure) AS d")).rows[0].d;
    const broken = source
      .replace("PERFORM alm.trusted_now(); -- refuse before waiting for a lock", "IF (SELECT generation FROM alm.marks WHERE key = g->>'key') > gen THEN PERFORM alm.refuse('superseded'); END IF;")
      .replace("AND generation <= gen RETURNING", "RETURNING");
    await w.admin.query(broken);
    try {
      const { outOfOrder } = await race(1);
      check("G3c", "CONTROL: read the mark, then raise it. The race must catch this", { changed: broken !== source, caught: outOfOrder > 0 }, { changed: true, caught: true });
    } finally {
      await w.admin.query(source);
    }
  });
});
