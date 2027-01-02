import { randomBytes } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, it } from "vitest";
import { blockedBy, check, enter, grant, LIFE, MARGIN, outcome, pidOf, S, T0, World, write } from "./harness";

// G1 authenticity, G2 expiry, G3 supersession, G4 identity and G5 bypass (docs/guarantees.md).

let w: World;
let a: pg.Client;
let b: pg.Client;
beforeAll(async () => {
  w = await World.create();
  a = await w.server.connect("agent_a");
  b = await w.server.connect("agent_b");
});
afterAll(() => w?.destroy());
beforeEach(() => w.reset());

describe("G1 authenticity", () => {
  it("accepts a real grant, so the refusals below mean something", async () => {
    check("G1", "A real grant writes", [await write(a, grant("a", 1), "a1"), await w.value(), await w.mark()], ["committed", "a1", 1]);
  });

  it("refuses a real grant with a higher generation put into it, and the mark stays", async () => {
    const [v, kid, payload, signature] = grant("a", 1).split(".");
    const altered = Buffer.from(Buffer.from(payload, "hex").toString().replace('"generation":1,', `"generation":${Number.MAX_SAFE_INTEGER},`)).toString("hex");
    check("G1a", "Generation altered to the largest integer", [altered !== payload, await write(a, [v, kid, altered, signature].join("."), "x"), await w.mark(), await w.value()], [true, "bad_signature", 0, "start"]);
    check("G1a", "The rightful holder can still write afterwards", await write(a, grant("a", 1), "a1"), "committed");
  });

  it("refuses a grant for another workspace, resource or key", async () => {
    check("G1b", "Another workspace", await write(a, grant("a", 1, { workspace: "other" }), "x"), "wrong_workspace");
    check("G1b", "Another resource", await write(a, grant("a", 1, { resource: "db2" }), "x"), "wrong_resource");
    check("G1b", "A key this resource does not have", await write(a, grant("a", 1, { key: "nothing" }), "x"), "unknown_key");
    await w.admin.query("INSERT INTO alm.marks (key) VALUES ('second') ON CONFLICT DO NOTHING");
    check("G1b", "A valid grant for another key of the same resource", await write(a, grant("a", 1, { key: "second" }), "x"), "no_grant");
  });

  it("refuses anything that is not a grant, and the mark stays", async () => {
    const real = grant("a", 1);
    const cases: Record<string, string> = { integer: "9007199254740991", empty: "", truncated: real.slice(0, -1), "no signature": real.split(".").slice(0, 3).join("."), "odd hex": real.replace(/\.([0-9a-f]+)\.([0-9a-f]+)$/, ".$10.$2"), "trailing newline": `${real}\n`, huge: `alm1.k1.${"00".repeat(5000)}.${"0".repeat(64)}` };
    for (const [name, token] of Object.entries(cases)) check("G1c", `Not a grant: ${name}`, await write(a, token, "x"), "malformed_grant");
    check("G1c", "Null", await outcome(async () => (await a.query("SELECT alm.enter(NULL)")).rowCount), "malformed_grant");
    check("G1c", "A signature made with another secret", await write(a, grant("a", 1, { secret: randomBytes(32) }), "x"), "bad_signature");
    check("G1c", "The mark after all of them", [await w.mark(), await w.value()], [0, "start"]);
  });

  it("knows its signing keys: unknown, two during a rotation, and removed", async () => {
    const next = randomBytes(32);
    const old = grant("a", 1);
    const fresh = grant("a", 1, { kid: "k2", secret: next });
    check("G1d", "A key id it does not know", await write(a, fresh, "x"), "unknown_key_id");
    await w.admin.query("INSERT INTO alm.signing_keys VALUES ('k2', $1)", [next]);
    check("G1d", "Old and new key during a rotation", [await write(a, old, "old"), await write(a, fresh, "new")], ["committed", "committed"]);
    check("G1d", "One key's signature under the other's id", await write(a, old.replace(".k1.", ".k2."), "x"), "bad_signature");
    await w.admin.query("DELETE FROM alm.signing_keys WHERE kid = 'k2'");
    check("G1d", "The removed key", await write(a, fresh, "x"), "unknown_key_id");
  });
});

describe("G2 expiry", () => {
  it("accepts until the margin before expiry, and refuses from then on", async () => {
    const g = grant("a", 1);
    const last = T0 + LIFE - MARGIN;
    await w.pass(last - 1, T0);
    check("G2a", "One millisecond before the margin", await write(a, g, "in"), "committed");
    await w.pass(last, last - 1);
    check("G2a", "At the margin", await write(a, g, "x"), "expired");
    await w.pass(T0 + LIFE + 1, last);
    check("G2a", "After expiry", [await write(a, g, "x"), await w.value()], ["expired", "in"]);
  });

  it("refuses a write in a transaction that entered in time", async () => {
    await a.query("BEGIN");
    await a.query("SELECT alm.enter($1)", [grant("a", 1)]);
    await a.query("UPDATE accounts SET v = 'early' WHERE id = 1");
    await w.pass(T0 + LIFE, T0);
    const late = await outcome(async () => a.query("UPDATE accounts SET v = 'late' WHERE id = 1").then(() => "written"));
    await a.query("ROLLBACK");
    check("G2b", "The grant expires between enter and a write", [late, await w.value()], ["expired", "start"]);
  });

  it("accepts a renewed grant: the same generation with a later expiry", async () => {
    await write(a, grant("a", 1), "first");
    await w.pass(T0 + LIFE, T0);
    const renewed = grant("a", 1, { issued: T0 + LIFE });
    check("G2c", "The old grant, then the renewed one", [await write(a, grant("a", 1), "x"), await write(a, renewed, "renewed"), await w.mark()], ["expired", "committed", 1]);
  });

  it("does not save an open transaction by a renewal once the first grant has expired", async () => {
    await a.query("BEGIN");
    await a.query("SELECT alm.enter($1)", [grant("a", 1, { life: 40_000 })]);
    await a.query("SELECT alm.enter($1)", [grant("a", 1)]);
    await w.pass(T0 + 45_000, T0);
    const late = [await outcome(async () => (await a.query("UPDATE accounts SET v = 'late' WHERE id = 1")).command), await outcome(async () => (await a.query("COMMIT")).command)];
    check("G2c", "Renewed inside the transaction, and the first grant has expired: a write, the commit, and what was kept", [late, await w.value()], [["UPDATE", "expired"], "start"]);
  });

  it("may keep a write that commits after expiry, but nobody newer has entered", async () => {
    await a.query("BEGIN");
    await a.query("SELECT alm.enter($1)", [grant("a", 1)]);
    await a.query("UPDATE accounts SET v = 'late commit' WHERE id = 1");
    await a.query("SET CONSTRAINTS ALL IMMEDIATE"); // runs the check at commit now, while it still passes
    await w.pass(T0 + LIFE + 1, T0);
    const holder = await pidOf(a);
    const waiter = await pidOf(b);
    const newer = enter(b, grant("b", 2, { issued: T0 + LIFE }));
    await blockedBy(w, waiter, holder);
    const markWhileOpen = await w.mark();
    const committed = await outcome(async () => (await a.query("COMMIT")).command);
    check("G2e", "ADVERSARY: check forced early, grant expires, then commit. The newer owner waits, and enters after", [markWhileOpen, committed, await w.value(), await newer], [0, "COMMIT", "late commit", "entered 2"]);
  });

  it("refuses the honest client's late commit, and the adversary's next write", async () => {
    await a.query("BEGIN");
    await a.query("SELECT alm.enter($1)", [grant("a", 1)]);
    await a.query("UPDATE accounts SET v = 'x' WHERE id = 1");
    await w.pass(T0 + LIFE, T0);
    check("G2e", "Without the trick, the late commit", [await outcome(async () => (await a.query("COMMIT")).command), await w.value()], ["expired", "start"]);
    await a.query("ROLLBACK");

    await w.reset();
    await a.query("BEGIN");
    await a.query("SELECT alm.enter($1)", [grant("a", 1)]);
    await a.query("UPDATE accounts SET v = 'x' WHERE id = 1; SET CONSTRAINTS ALL IMMEDIATE");
    await w.pass(T0 + LIFE, T0);
    const again = await outcome(async () => a.query("UPDATE accounts SET v = 'y' WHERE id = 1").then(() => "written"));
    await a.query("ROLLBACK");
    check("G2f", "ADVERSARY: with the trick, another write after expiry", [again, await w.value()], ["expired", "start"]);
  });

  it("refuses a grant that lives too long, however well signed", async () => {
    check("G2h", "The longest life, and one millisecond more", [await write(a, grant("a", 1), "in"), await write(a, grant("a", 1, { life: LIFE + 1 }), "x")], ["committed", "lifetime_too_long"]);
  });

  it("refuses the grant between two transactions once it has expired", async () => {
    const g = grant("a", 1);
    const first = [await write(a, g, "1"), await write(a, g, "2"), await write(a, g, "3")];
    await w.pass(T0 + LIFE, T0);
    check("G2k", "Three transactions, expiry, a fourth", [...first, await write(a, g, "4"), await w.value()], ["committed", "committed", "committed", "expired", "3"]);
  });

  it("refuses isolation levels that would read an old time mark", async () => {
    for (const level of ["REPEATABLE READ", "SERIALIZABLE"]) {
      await a.query(`BEGIN ISOLATION LEVEL ${level}`);
      check("G2l", `Enter under ${level}`, await enter(a, grant("a", 1)), "isolation_not_allowed");
      await a.query("ROLLBACK");
    }
  });

  it("refuses when ALM's clock is further ahead than the skew limit", async () => {
    check("G2d", "Issued S ahead of the resource's clock", await enter(a, grant("a", 1, { issued: T0 + S })), "entered 1");
    check("G2d", "Issued S + 1 ms ahead", await enter(a, grant("a", 1, { issued: T0 + S + 1 })), "clock_behind_alm");
    await w.pass(T0 + LIFE, T0);
    check("G2d", "Clock 5 minutes ahead of ALM's: refused early, not late", await enter(a, grant("a", 1)), "expired");
  });
});

describe("G3 supersession", () => {
  it("fences nobody until the newer owner has entered, and everybody older afterwards", async () => {
    const old = grant("a", 1);
    const before = await write(a, old, "a before");
    check("G3b", "Generation 2 exists but has not entered", before, "committed");
    check("G3b", "The newer owner enters without writing", await enter(b, grant("b", 2)), "entered 2");
    check("G3b", "The old owner, with an unexpired grant", [await write(a, old, "x"), await w.value()], ["superseded", "a before"]);
  });

  it("refuses an owner that stalls inside its attempt while a newer one writes", async () => {
    await a.query("BEGIN");
    await a.query("SELECT 1"); // a transaction is open, but has not entered
    const newer = await write(b, grant("b", 2), "b");
    const resumed = await enter(a, grant("a", 1));
    await a.query("ROLLBACK");
    check("G3a", "The old owner resumes with an unexpired grant", [newer, resumed, await w.value()], ["committed", "superseded", "b"]);
  });

  it("keeps a waiting old owner out when the newer one commits, and lets it in when that one rolls back", async () => {
    const [pa, pb] = [await pidOf(a), await pidOf(b)];
    for (const [end, expected] of [["COMMIT", "superseded"], ["ROLLBACK", "entered 1"]] as const) {
      await w.admin.query("UPDATE alm.marks SET generation = 0");
      await b.query("BEGIN");
      await b.query("SELECT alm.enter($1)", [grant("b", 2)]);
      const older = enter(a, grant("a", 1));
      await blockedBy(w, pa, pb);
      await b.query(end);
      check("G3c", `The older one was waiting for the row, and the newer one does ${end}`, await older, expected);
    }
  });

  it("checks expiry after the wait, not before", async () => {
    const [pa, pb] = [await pidOf(a), await pidOf(b)];
    await a.query("BEGIN");
    await a.query("SELECT alm.enter($1)", [grant("a", 1)]);
    const waiting = enter(b, grant("b", 2));
    await blockedBy(w, pb, pa);
    await w.pass(T0 + LIFE, T0);
    await a.query("ROLLBACK");
    check("G3c", "A grant that expires while its owner waits for the row", await waiting, "expired");
  });
});

describe("G4 identity", () => {
  it("refuses another agent's grant, and a login that is no agent", async () => {
    check("G4a", "Agent B presents agent A's grant", await write(b, grant("a", 1), "x"), "wrong_agent");
    const outsider = await w.server.connect("outsider");
    check("G4a", "A login that is no agent", await outcome(async () => (await outsider.query("SELECT alm.enter($1)", [grant("a", 1)])).rowCount), "permission denied for schema alm");
    check("G4a", "Its write", await write(outsider, null, "x"), "no_grant");
  });
});

describe("G5 no bypass", () => {
  it("refuses a write without a grant, in every form of write", async () => {
    for (const sql of ["UPDATE accounts SET v = 'x'", "DELETE FROM accounts", "INSERT INTO accounts VALUES (2, 'x')", "INSERT INTO accounts VALUES (1, 'x') ON CONFLICT (id) DO UPDATE SET v = 'x'", "WITH x AS (UPDATE accounts SET v = 'x' RETURNING 1) SELECT * FROM x", "MERGE INTO accounts USING (VALUES (1)) s(id) ON accounts.id = s.id WHEN MATCHED THEN UPDATE SET v = 'x'", "UPDATE accounts SET v = 'x' WHERE false"]) {
      check("G5a", sql, await outcome(async () => (await a.query(sql)).command), "no_grant");
    }
    check("G5a", "The table afterwards", await w.value(), "start");
  });

  it("does not take a grant from an earlier transaction, or one that was rolled back to a savepoint", async () => {
    await enter(a, grant("a", 1));
    check("G5a", "Entered in one transaction, wrote in the next", await write(a, null, "x"), "no_grant");
    await a.query("BEGIN; SAVEPOINT s");
    check("G5a", "Enter inside a savepoint", await enter(a, grant("a", 1)), "savepoint_not_allowed");
    await a.query("ROLLBACK");
  });

  it("refuses an agent everything that would switch enforcement off", async () => {
    const attempts: [string, string][] = [
      ["DROP TRIGGER alm_guard ON accounts", "must be owner of relation accounts"],
      ["ALTER TABLE accounts DISABLE TRIGGER ALL", "must be owner of table accounts"],
      ["TRUNCATE accounts", "permission denied for table accounts"],
      ["SET session_replication_role = replica", 'permission denied to set parameter "session_replication_role"'],
      ["CREATE OR REPLACE FUNCTION alm.guard() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NULL; END'", "permission denied for schema alm"],
      ["UPDATE alm.marks SET generation = 0", "permission denied for table marks"],
      ["UPDATE alm.state SET time_mark = '-infinity'", "permission denied for table state"],
      ["UPDATE alm.config SET max_transaction = '1 year'", "permission denied for table config"],
      ["DELETE FROM alm.ended_sessions", "permission denied for table ended_sessions"],
      ["SELECT * FROM alm.signing_keys", "permission denied for table signing_keys"],
      ["SELECT alm.verify('x')", "permission denied for function verify"],
      ["SELECT alm.tick('op1', 0)", "permission denied for function tick"],
      ["SELECT alm.operator_start('op1', 0)", "permission denied for function operator_start"],
      ["SELECT alm.reopen('op1')", "permission denied for function reopen"],
      ["SELECT alm.end_session(1, '0', '')", "permission denied for function end_session"],
      ["SET ROLE agent_b", 'permission denied to set role "agent_b"'],
      ["SET ROLE alm_owner", 'permission denied to set role "alm_owner"'],
      ["SET SESSION AUTHORIZATION agent_b", 'permission denied to set session authorization "agent_b"'],
      [`SELECT pg_terminate_backend(${await pidOf(w.op)})`, "permission denied to terminate process"],
    ];
    for (const [sql, expected] of attempts) check("G5b", sql.replace(/\d{2,}/, "<the operator process>"), await outcome(async () => (await a.query(sql)).command), expected);
  });

  it("is not fooled by an agent's own objects of the same name", async () => {
    await a.query("CREATE TEMP TABLE marks (key text, generation bigint, entered_by xid8, issued timestamptz, expires timestamptz); CREATE TEMP TABLE config AS SELECT interval '1 year' AS skew; SET search_path = pg_temp, public");
    check("G5b", "Temporary tables that shadow ours", await write(a, null, "x"), "no_grant");
    await a.query("RESET search_path; DISCARD TEMP");
  });

  it("does not let a limit be weakened without a reason on record", async () => {
    const set = (sql: string) => outcome(async () => (await w.admin.query(`UPDATE alm.config SET ${sql}`)).command);
    const refused = 'new row for relation "config" violates check constraint "weaker_needs_a_reason"';
    for (const weaker of ["skew = '4.999 seconds'", "max_mark_age = '2.001 seconds'", "max_grant_life = '301 seconds'", "max_transaction = '61 seconds'"]) check("G5d", `Weaker, without a reason: ${weaker}`, await set(weaker), refused);
    check("G5d", "An empty reason", await set("skew = '1 second', weaker_because = ' '"), 'new row for relation "config" violates check constraint "config_weaker_because_check"');
    check("G5d", "A margin longer than the grants", await set("max_grant_life = '7 seconds'"), 'new row for relation "config" violates check constraint "limits_make_sense"');
    check("G5d", "Stricter, without a reason", await set("skew = '6 seconds', max_mark_age = '1 second', max_grant_life = '1 minute', max_transaction = '30 seconds'"), "UPDATE");
    await set("skew = DEFAULT, max_mark_age = DEFAULT, max_grant_life = DEFAULT, max_transaction = '61 seconds', weaker_because = 'nightly job'");
    check("G5d", "Weaker, with a reason: the setup check reports it for as long as it stands", (await w.admin.query("SELECT problem FROM alm.check_setup()")).rows, [{ problem: "limits are weaker than tested: grant life 00:05:00, skew 00:00:05, mark age 00:00:02, transaction 00:01:01. Reason given: nightly job" }]);
    await set("max_transaction = DEFAULT, weaker_because = NULL");
  });

  it("finds a setup that would let an agent around it", async () => {
    const problems = async () => (await w.admin.query("SELECT problem FROM alm.check_setup() ORDER BY 1")).rows.map((r) => r.problem);
    check("G5c", "This setup", await problems(), []);
    const cases: [string, string, string[]][] = [
      ["ALTER TABLE accounts OWNER TO agent_a", "ALTER TABLE accounts OWNER TO postgres", ["role agent_a can act as the owner of public.accounts"]],
      ["ALTER ROLE agent_a SUPERUSER", "ALTER ROLE agent_a NOSUPERUSER", ["role agent_a is a superuser"]],
      ["GRANT pg_signal_backend TO agent_a", "REVOKE pg_signal_backend FROM agent_a", ["role agent_a is a member of pg_signal_backend"]],
      ["ALTER TABLE accounts DISABLE TRIGGER alm_guard", "ALTER TABLE accounts ENABLE ALWAYS TRIGGER alm_guard", ["table public.accounts is not guarded"]],
      ["CREATE TABLE child () INHERITS (accounts)", "DROP TABLE child", ["table public.accounts has partitions or children"]],
    ];
    for (const [breakIt, mendIt, expected] of cases) {
      await w.admin.query(breakIt);
      const found = await problems();
      await w.admin.query(mendIt);
      check("G5c", breakIt, found, expected);
    }
    await w.admin.query("CREATE TABLE parted (id int) PARTITION BY RANGE (id)");
    check("G5c", "Protecting a partitioned table", await outcome(async () => (await w.admin.query("SELECT alm.protect('parted', 'p')")).command), "only an ordinary table without partitions or children can be protected");
  });
});
