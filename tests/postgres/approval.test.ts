import type pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, it } from "vitest";
import type { Grant } from "../../examples/postgres-enforcement/grant";
import { blockedBy, check, enter, grant, LIFE, outcome, pidOf, sessionGone, T0, until, World, write } from "./harness";
import { random } from "./random";

// G8 approval (docs/guarantees.md): a key that needs approval takes only the approved release, and nothing after a freeze.
//
// Each scenario runs twice. Once as it is, and once more with one rule taken out of the database: then it must end wrongly in
// the way that rule prevents. So every rule has a test that notices when it is gone.

let w: World;
let a: pg.Client;
let person: pg.Client;
beforeAll(async () => {
  w = await World.create();
  await w.admin.query(`CREATE TABLE deployments (seq bigserial PRIMARY KEY, release text, note text); CREATE TABLE extra (release text, id int);
    GRANT SELECT, INSERT, UPDATE, DELETE, TRUNCATE ON deployments, extra TO agent_a; GRANT USAGE ON deployments_seq_seq TO agent_a;
    SELECT alm.protect('deployments', 'deploy'); SELECT alm.require_approval('deployments', 'release')`);
  person = await w.server.connect();
  await person.query("SET statement_timeout = '6s'"); // only so that a freeze that waits for ever fails its test instead of hanging it
});
afterAll(() => w?.destroy());

/** Release r1 is approved as version 1, nothing is deployed, and the agent has a new session. */
async function clean(): Promise<void> {
  await a?.end().catch(() => {});
  await w.reset();
  await w.admin.query(`DELETE FROM alm.freezes; UPDATE alm.approvals SET version = 1, release = 'r1', frozen = false WHERE key = 'deploy';
    ALTER TABLE deployments DISABLE TRIGGER alm_guard; DELETE FROM deployments; ALTER TABLE deployments ENABLE ALWAYS TRIGGER alm_guard`);
  a = await w.server.connect("agent_a");
}
beforeEach(clean);

/** A grant for the key that needs approval. Unless a test says otherwise, it names what is approved. */
const approved = (over: Partial<Grant> = {}) => grant("a", 1, { key: "deploy", approvalVersion: 1, release: "r1", ...over });
const insert = (release: string) => `INSERT INTO deployments (release) VALUES ('${release}')`;

/** One protected transaction. It calls alm.enter itself, as an agent does that skips every helper. */
async function deploy(token: string, sql = insert("r1"), c = a): Promise<string> {
  const result = await outcome(async () => {
    await c.query("BEGIN");
    await c.query("SELECT alm.enter($1)", [token]);
    await c.query(sql);
    return (await c.query("COMMIT")).command === "COMMIT" ? "committed" : "rolled back";
  });
  if (result !== "committed") await c.query("ROLLBACK").catch(() => {});
  return result;
}
const freeze = (request: string, c = person) => outcome(async () => Number((await c.query("CALL alm.freeze('deploy', $1)", [request])).rows[0].answer));
const approve = (release: string, seen: number) => outcome(async () => Number((await person.query("SELECT alm.approve('deploy', $1, $2) AS v", [release, seen])).rows[0].v));
const approval = async () => (await w.admin.query("SELECT version::int, release, frozen FROM alm.approvals WHERE key = 'deploy'")).rows[0];
const deployed = async (): Promise<string[]> => (await w.admin.query("SELECT release FROM deployments ORDER BY seq")).rows.map((r) => r.release);
const ended = async () => (await w.admin.query("SELECT role_name, ended_by, reason FROM alm.ended_sessions ORDER BY id")).rows;

/** Runs something with one rule taken out of a function of the prototype. */
async function without<T>(fn: string, rule: string, instead: string, run: () => Promise<T>): Promise<T> {
  const source: string = (await w.admin.query("SELECT pg_get_functiondef($1::regprocedure) AS d", [fn])).rows[0].d;
  if (!source.includes(rule)) throw new Error(`${fn} has no such rule: ${rule}`);
  await w.admin.query(source.replace(rule, () => instead));
  try {
    return await run();
  } finally {
    await w.admin.query(source);
  }
}

/** Deploys under a key, with the approval row in someone else's hands, until the grant has expired. */
async function expiresWhileWaiting() {
  await a.query("BEGIN");
  await a.query("SELECT alm.enter($1)", [approved()]);
  await person.query("BEGIN; SELECT 1 FROM alm.approvals FOR UPDATE");
  const writing = outcome(async () => (await a.query(insert("r1"))).command);
  await blockedBy(w, await pidOfWaiting(), await pidOf(person));
  await w.pass(T0 + LIFE, T0);
  await person.query("COMMIT");
  const result = await writing;
  await a.query("ROLLBACK");
  return result;
}
/** The one session that waits for a lock. */
async function pidOfWaiting(): Promise<number> {
  let pid = 0;
  await until("a session waits for a lock", async () => (pid = (await w.admin.query("SELECT pid FROM pg_stat_activity WHERE wait_event_type = 'Lock'")).rows[0]?.pid ?? 0) !== 0);
  return pid;
}

/** The deployment is about to commit when the freeze comes. */
async function freezeMeetsFinishing() {
  await a.query("BEGIN");
  await a.query("SELECT alm.enter($1)", [approved()]);
  await a.query(insert("r1"));
  const [holder, waiter] = [await pidOf(a), await pidOf(person)];
  let answered = false;
  const freezing = freeze("f1").finally(() => (answered = true));
  await blockedBy(w, waiter, holder);
  await a.query("SAVEPOINT s"); // it can go on writing while the freeze waits for it: no deadlock
  await a.query(insert("r1"));
  const early = answered;
  const commit = await outcome(async () => (await a.query("COMMIT")).command);
  return { answeredBeforeTheCommit: early, commit, freeze: await freezing, deployed: await deployed(), ended: await ended() };
}

/** The agent froze in an open transaction, inside savepoints, with its timeouts off. No operator process is there to end it. */
async function freezeMeetsStuck() {
  const [c, pid] = [a, await pidOf(a)];
  await c.query("SET idle_in_transaction_session_timeout = 0; SET lock_timeout = 0; SET statement_timeout = 0");
  await c.query("BEGIN");
  await c.query("SELECT alm.enter($1)", [approved()]);
  await c.query(`SAVEPOINT s; ${insert("r1")}; RELEASE s; SAVEPOINT s2`);
  await w.killOperator();
  try {
    const answer = await freeze("f1");
    if (typeof answer === "number") await sessionGone(w, pid);
    return { freeze: answer, approval: await approval(), deployed: await deployed(), ended: await ended() };
  } finally {
    await w.restartOperator(); // ends the session if the freeze did not
  }
}

/** A person has an unfinished change of the same approval open. */
async function freezeMeetsPerson() {
  const other = await w.server.connect();
  await other.query("BEGIN");
  await other.query("SELECT alm.approve('deploy', 'r2', 1)");
  const first = await freeze("f1");
  await other.query("ROLLBACK");
  await other.end();
  return { first, approval: await approval(), again: await freeze("f1") };
}

/** The same request from two sessions at once: both are waiting before either can go on. */
async function twoAtOnce() {
  const [other, barrier] = [await w.server.connect(), await w.server.connect()];
  await barrier.query("BEGIN; SELECT 1 FROM alm.approvals FOR UPDATE");
  const both = [freeze("f1"), freeze("f1", other)];
  await until("both wait", async () => (await w.admin.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock'")).rows[0].n === 2);
  await barrier.query("COMMIT");
  const answers = (await Promise.all(both)).map(String).sort();
  await Promise.all([other.end(), barrier.end()]);
  return { answers, version: (await approval()).version };
}

/** A freeze was lifted. Its request comes in once more, while an approved deployment is running. */
async function lateRepeat() {
  const first = await freeze("f1");
  await approve("r1", 2);
  await a.query("BEGIN");
  await a.query("SELECT alm.enter($1)", [approved({ approvalVersion: 3 })]);
  await a.query(insert("r1"));
  const again = await freeze("f1");
  const commit = await outcome(async () => (await a.query("COMMIT")).command);
  return { first, again, deployment: commit === "COMMIT" ? "committed" : "lost", approval: await approval() };
}

const inTransaction = async () => {
  await person.query("BEGIN");
  const answer = await freeze("f1");
  await person.query("ROLLBACK");
  return { answer, approval: await approval() };
};

const scenarios = {
  "The approved release, with the current version": ["G8a", () => deploy(approved()), "committed"],
  "A grant for another release": ["G8a", () => deploy(approved({ release: "r2" })), "wrong_release"],
  "A grant with an old version": ["G8a", async () => [await approve("r1", 1), await deploy(approved())], [2, "approval_changed"]],
  "A grant with a version this database has not seen": ["G8a", () => deploy(approved({ approvalVersion: 2 })), "approval_changed"],
  "A frozen approval": ["G8a", async () => [await freeze("f1"), await deploy(approved())], [2, "approval_frozen"]],
  "A frozen approval, and a grant that names the version of the freeze": ["G8a", async () => [await freeze("f1"), await deploy(approved({ approvalVersion: 2 }))], [2, "approval_frozen"]],
  "A grant without the version": ["G8a", () => deploy(approved({ approvalVersion: undefined })), "approval_missing"],
  "A grant without the release": ["G8a", () => deploy(approved({ release: undefined })), "approval_missing"],
  "A grant with neither, as ALM signs them today": ["G8a", () => deploy(approved({ approvalVersion: undefined, release: undefined })), "approval_missing"],
  "A key under which nothing is approved yet": ["G8a", async () => {
    await w.admin.query("UPDATE alm.approvals SET version = 0, release = NULL"); // as alm.require_approval leaves it
    return deploy(approved({ approvalVersion: 0 }));
  }, "not_approved"],
  "The approved grant, but another release is written": ["G8b", () => deploy(approved(), insert("r2")), "wrong_release_written"],
  "The approved grant, and the newest deployment is deleted": ["G8b", async () => [await deploy(approved()), await deploy(approved(), "DELETE FROM deployments")], ["committed", "removal_not_approved"]],
  "The grant expires while its write waits for the approval": ["G8a", expiresWhileWaiting, "expired"],
  "A lifted freeze, and grants that name the versions before it": ["G8g", async () => [await freeze("f1"), await approve("r1", 2), await deploy(approved()), await deploy(approved({ approvalVersion: 2 })), await deploy(approved({ approvalVersion: 3 }))], [2, 3, "approval_changed", "approval_changed", "committed"]],
  "An approval by someone who has not seen the freeze": ["G8g", async () => [await freeze("f1"), await approve("r1", 1), await approval()], [2, "approval_changed", { version: 2, release: "r1", frozen: true }]],
  "A freeze while a deployment finishes": ["G8e", freezeMeetsFinishing, { answeredBeforeTheCommit: false, commit: "COMMIT", freeze: 2, deployed: ["r1", "r1"], ended: [] }],
  "A freeze while an agent is stuck in its transaction, without the operator process": ["G8e", freezeMeetsStuck, { freeze: 2, approval: { version: 2, release: "r1", frozen: true }, deployed: [], ended: [{ role_name: "agent_a", ended_by: "postgres", reason: "approval_frozen" }] }],
  "A freeze while a person's open transaction holds the approval, and again afterwards": ["G8e", freezeMeetsPerson, { first: "freeze_not_done", approval: { version: 1, release: "r1", frozen: false }, again: 2 }],
  "A freeze inside a transaction that is still open": ["G8e", inTransaction, { answer: "invalid transaction termination", approval: { version: 1, release: "r1", frozen: false } }],
  "The same freeze from two sessions at once": ["G8f", twoAtOnce, { answers: ["2", "2"], version: 2 }],
  "The same freeze again after it was lifted, during a deployment": ["G8f", lateRepeat, { first: 2, again: 2, deployment: "committed", approval: { version: 3, release: "r1", frozen: false } }],
} satisfies Record<string, [string, () => Promise<unknown>, unknown]>;

const GUARD = "alm.guard()";
const FREEZE = "alm.freeze(text,text,bigint)";
/** The rule that is taken out, the function it is in, what is put in its place, the scenario that must notice, and how. */
const controls: [string, string, string, string, keyof typeof scenarios, unknown][] = [
  ["missing fields are refused", GUARD, "IF m.grant_approval IS NULL OR m.grant_release IS NULL THEN", "IF false THEN", "A grant with neither, as ALM signs them today", "committed"],
  ["the version is compared", GUARD, "IF m.grant_approval <> a.version::text THEN", "IF false THEN", "A grant with an old version", [2, "committed"]],
  ["the release in the grant is compared", GUARD, "IF m.grant_release <> a.release THEN", "IF false THEN", "A grant for another release", "committed"],
  ["a freeze is looked at", GUARD, "IF a.frozen THEN", "IF false THEN", "A frozen approval, and a grant that names the version of the freeze", [2, "committed"]],
  ["a freeze marks the approval", FREEZE, "frozen = true", "frozen = frozen", "A frozen approval, and a grant that names the version of the freeze", [2, "committed"]],
  ["something must be approved", GUARD, "IF a.release IS NULL THEN", "IF false THEN", "A key under which nothing is approved yet", "wrong_release_written"],
  ["the written release is compared", "alm.guard_release()", "IS DISTINCT FROM", "IS NULL AND NULL =", "The approved grant, but another release is written", "committed"],
  ["removals are refused", GUARD, "IF TG_OP IN ('DELETE', 'TRUNCATE') THEN", "IF false THEN", "The approved grant, and the newest deployment is deleted", ["committed", "committed"]],
  ["an approval raises the version", "alm.approve(text,text,bigint)", "version = version + 1", "version = version", "A lifted freeze, and grants that name the versions before it", [2, 2, "approval_changed", "committed", "approval_changed"]],
  ["an approval names the version it has seen", "alm.approve(text,text,bigint)", "AND version = seen", "", "An approval by someone who has not seen the freeze", [2, 3, { version: 3, release: "r1", frozen: false }]],
  ["a freeze raises the version", FREEZE, "version = version + 1", "version = version", "An approval by someone who has not seen the freeze", [1, 2, { version: 2, release: "r1", frozen: false }]],
  ["a freeze commits before it answers", FREEZE, "COMMIT;", "", "A freeze inside a transaction that is still open", { answer: 2, approval: { version: 1, release: "r1", frozen: false } }],
  ["a freeze ends the session in its way", FREEZE, "IF h.victim IS NOT NULL THEN", "IF false THEN", "A freeze while an agent is stuck in its transaction, without the operator process", { freeze: "freeze_not_done", approval: { version: 1, release: "r1", frozen: false }, deployed: [], ended: [] }],
  ["a freeze does not wait for ever", FREEZE, "SET LOCAL lock_timeout = '900ms';", "", "A freeze while a person's open transaction holds the approval, and again afterwards", { first: "canceling statement due to statement timeout", approval: { version: 1, release: "r1", frozen: false }, again: 2 }],
  ["a repeated freeze is looked for before the wait", FREEZE, "SELECT version INTO answer FROM alm.freezes WHERE key = k AND request = request_id;", "", "The same freeze again after it was lifted, during a deployment", { first: 2, again: 2, deployment: "lost", approval: { version: 3, release: "r1", frozen: false } }],
];

describe("G8 approval", () => {
  for (const [what, [id, run, expected]] of Object.entries(scenarios)) {
    it(what, async () => check(id, what, await run(), expected));
  }

  for (const [rule, fn, text, instead, scenario, wrong] of controls) {
    it(`CONTROL: without the rule that ${rule}`, async () => {
      check("G8k", `CONTROL: without the rule that ${rule}. ${scenario}`, await without<unknown>(fn, text, instead, scenarios[scenario][1]), wrong);
    });
  }

  it("CONTROL: without the second look for a repeated freeze, and without the time check after the wait", async () => {
    // Both rules stand twice in their function, so the text around them says which one is meant.
    const second = "SELECT version INTO answer FROM alm.freezes WHERE key = k AND request = request_id;\n    IF answer IS NULL THEN\n      UPDATE";
    check("G8k", "CONTROL: a freeze that does not look again after the wait. The same freeze from two sessions at once", await without(FREEZE, second, "IF answer IS NULL THEN\n      UPDATE", twoAtOnce), { answers: ["2", 'duplicate key value violates unique constraint "freezes_pkey"'], version: 2 });
    await clean();
    const time = "IF alm.may_have_expired(alm.trusted_now(), m.issued, m.expires) THEN PERFORM alm.refuse('expired'); END IF;";
    const source: string = (await w.admin.query("SELECT pg_get_functiondef('alm.guard()'::regprocedure) AS d")).rows[0].d;
    await w.admin.query(source.replace(time, "").replace("IF m.needs_approval THEN", () => `${time}\n  IF m.needs_approval THEN`));
    try {
      check("G8k", "CONTROL: the time is checked before the wait. The grant expires while its write waits for the approval", await expiresWhileWaiting(), "INSERT");
    } finally {
      await w.admin.query(source);
    }
  });

  it("compares the release in every form of write", async () => {
    check("G8b", "Before: r1 is deployed", await deploy(approved()), "committed");
    for (const sql of [
      "INSERT INTO deployments (release) VALUES (NULL)",
      "INSERT INTO deployments (release) VALUES ('r1'), ('r2')",
      "INSERT INTO deployments (release) VALUES ('r1 ')",
      "UPDATE deployments SET release = 'r2'",
      "INSERT INTO deployments SELECT seq, 'r1' FROM deployments ON CONFLICT (seq) DO UPDATE SET release = 'r2'",
      "MERGE INTO deployments d USING (VALUES (1)) s ON true WHEN MATCHED THEN UPDATE SET release = 'r2'",
      "WITH x AS (UPDATE deployments SET release = 'r2' RETURNING 1) SELECT * FROM x",
    ]) check("G8b", `Approved is r1: ${sql}`, await deploy(approved(), sql), "wrong_release_written");
    check("G8b", "TRUNCATE deployments", await deploy(approved(), "TRUNCATE deployments"), "removal_not_approved");
    check("G8b", "Afterwards", await deployed(), ["r1"]);
    await approve("r2", 1);
    const next = approved({ approvalVersion: 2, release: "r2" });
    check("G8b", "Approved is r2 now: a change to the old row that leaves r1 in it", await deploy(next, "UPDATE deployments SET note = 'x'"), "wrong_release_written");
    check("G8b", "The same row, with r2 written into it", [await deploy(next, "UPDATE deployments SET release = 'r2'"), await deployed()], ["committed", ["r2"]]);
  });

  it("cannot be got around by calling enter directly, more than once, or before the freeze", async () => {
    const bare = approved({ approvalVersion: undefined, release: undefined });
    check("G8c", "ADVERSARY: enter takes a grant without the fields, since it proves ownership. The write is refused", [await enter(a, bare), await deploy(bare)], ["entered 1", "approval_missing"]);
    await a.query("BEGIN");
    await a.query("SELECT alm.enter($1), alm.enter($2)", [approved(), approved({ release: "r2" })]);
    check("G8c", "ADVERSARY: enters with the approved grant, and then with one for another release", await outcome(async () => (await a.query(insert("r2"))).command), "wrong_release");
    await a.query("ROLLBACK");
    await a.query("BEGIN");
    await a.query("SELECT alm.enter($1)", [approved()]);
    const answer = await freeze("f1");
    check("G8c", "ADVERSARY: enters, and writes after the freeze", [answer, await outcome(async () => (await a.query(insert("r1"))).command)], [2, "approval_frozen"]);
    await a.query("ROLLBACK");
    check("G8c", "Nothing was deployed, and no session had to be ended", [await deployed(), await ended()], [[], []]);
  });

  it("changes nothing for a key that needs no approval", async () => {
    await freeze("f1");
    check("G8j", "Another key during the freeze: a grant without the fields, and one with fields that mean nothing here", [await write(a, grant("a", 1), "1"), await write(a, grant("a", 1, { approvalVersion: 99, release: "r9" }), "2"), await w.value()], ["committed", "committed", "2"]);
    await a.query("BEGIN");
    await a.query("SELECT alm.enter($1)", [grant("a", 1)]);
    await a.query("UPDATE accounts SET v = 'x' WHERE id = 1; DELETE FROM accounts WHERE id = 2");
    const { rowCount } = await w.admin.query("SELECT FROM pg_locks WHERE pid = $1 AND relation = 'alm.approvals'::regclass", [await pidOf(a)]);
    await a.query("ROLLBACK");
    check("G8j", "Its transactions do not touch the approvals", rowCount, 0);
  });

  it("answers a repeated freeze with the first answer, and takes another request as another freeze", async () => {
    check("G8f", "f1, f1 again, f2, f1 once more", [await freeze("f1"), await freeze("f1"), await freeze("f2"), await freeze("f1")], [2, 2, 3, 2]);
    check("G8f", "Someone who has seen only f1 cannot lift f2", [await approve("r1", 2), await approval()], ["approval_changed", { version: 3, release: "r1", frozen: true }]);
  });

  it("freezes once, however the answer to a request is lost", async () => {
    const { int } = random(1);
    let version = 1;
    const wrong: unknown[] = [];
    for (let i = 0; i < 20; i++) {
      const c = await w.server.connect();
      const pid = await pidOf(c);
      void freeze(`lost ${i}`, c);
      // The connection breaks: before, while or after the database works on the request.
      await new Promise((r) => setTimeout(r, int(0, 4)));
      (c as unknown as { connection: { stream: { destroy(): void } } }).connection.stream.destroy();
      const answer = await freeze(`lost ${i}`);
      await sessionGone(w, pid);
      const now = await approval();
      if (answer !== version + 1 || now.version !== version + 1 || !now.frozen) wrong.push({ i, answer, now });
      version = now.version;
    }
    check("G8f", "20 requests whose answer was lost, each asked again: those that did not freeze exactly once", wrong, []);
  });

  it("keeps an agent's login away from the approvals", async () => {
    for (const [sql, expected] of [
      ["UPDATE alm.approvals SET frozen = false", "permission denied for table approvals"],
      ["DELETE FROM alm.approvals", "permission denied for table approvals"],
      ["TRUNCATE alm.approvals", "permission denied for table approvals"],
      ["INSERT INTO alm.approvals VALUES ('x', 1, 'r2', false)", "permission denied for table approvals"],
      ["DO $$ BEGIN LOCK TABLE alm.approvals; END $$", "permission denied for table approvals"],
      ["DROP TABLE alm.approvals", "must be owner of table approvals"],
      ["DELETE FROM alm.freezes", "permission denied for table freezes"],
      ["UPDATE alm.marks SET needs_approval = false", "permission denied for table marks"],
      ["SELECT alm.approve('deploy', 'r2', 1)", "permission denied for function approve"],
      ["CALL alm.freeze('deploy', 'x')", "permission denied for procedure freeze"],
      ["SELECT alm.require_approval('deployments', 'note')", "permission denied for function require_approval"],
      ["SELECT alm.holder('deploy')", "permission denied for function holder"],
      ["DROP TRIGGER alm_release ON deployments", "must be owner of relation deployments"],
      ["ALTER TABLE deployments DISABLE TRIGGER alm_release", "must be owner of table deployments"],
      ["ALTER TABLE deployments RENAME release TO other", "must be owner of table deployments"],
    ]) check("G8h", `As the agent: ${sql}`, await outcome(async () => (await a.query(sql)).command), expected);
    check("G8h", "The approval afterwards", await approval(), { version: 1, release: "r1", frozen: false });
  });
});

describe("G8 marking a key as needing approval", () => {
  const problems = async () => (await w.admin.query("SELECT problem FROM alm.check_setup() ORDER BY 1")).rows.map((r) => r.problem);

  it("reports what would leave an approval unchecked, and refuses writes meanwhile where it can", async () => {
    check("G8i", "This setup, approved and then frozen: neither is a problem", [await problems(), await freeze("f1"), await problems()], [[], 2, []]);
    await clean();
    const unchecked = "key deploy needs approval, but table public.deployments does not check the release";
    const cases: [string, string, string, string[]][] = [
      ["ALTER TABLE deployments DISABLE TRIGGER alm_release", "ALTER TABLE deployments ENABLE ALWAYS TRIGGER alm_release", "release_not_checked", [unchecked]],
      ["ALTER TABLE deployments ENABLE TRIGGER alm_release", "ALTER TABLE deployments ENABLE ALWAYS TRIGGER alm_release", "release_not_checked", [unchecked]],
      ["DELETE FROM alm.approvals", "INSERT INTO alm.approvals VALUES ('deploy', 1, 'r1', false)", "not_approved", ["key deploy needs approval, but its row in alm.approvals is gone"]],
      ["ALTER TABLE deployments RENAME release TO other", "ALTER TABLE deployments RENAME other TO release", "wrong_release_written", []],
      // The one that cannot be refused: without the mark on the key, nothing says that an approval is needed.
      ["UPDATE alm.marks SET needs_approval = false WHERE key = 'deploy'", "UPDATE alm.marks SET needs_approval = true WHERE key = 'deploy'", "committed", ["key deploy has an approval that nothing checks"]],
    ];
    for (const [breakIt, mendIt, result, found] of cases) {
      await w.admin.query(breakIt);
      const actual = [await problems(), await deploy(approved(), "INSERT INTO deployments VALUES (DEFAULT, 'r1')")];
      await w.admin.query(mendIt);
      check("G8i", `${breakIt}: the setup check, and a write`, actual, [found, result]);
    }
  });

  it("refuses writes to another table under the key until that one says where its release is", async () => {
    await w.admin.query("SELECT alm.protect('extra', 'deploy')");
    const sql = "INSERT INTO extra (release) VALUES ('r1')";
    check("G8i", "Protected later under the same key: the setup check, and a write", [await problems(), await deploy(approved(), sql)], [["key deploy needs approval, but table public.extra does not check the release"], "release_not_checked"]);
    check("G8i", "CONTROL: without the rule that the guard looks for the release check", await without(GUARD, "AND tgfoid = 'alm.guard_release()'::regprocedure", "", () => deploy(approved(), "INSERT INTO extra (release) VALUES ('r2')")), "committed");
    const require = (table: string, column: string) => outcome(async () => (await w.admin.query("SELECT alm.require_approval($1::text::regclass, $2)", [table, column])).command);
    check("G8i", "A column that is not text, one that does not exist, and a table that is not protected", [await require("extra", "id"), await require("extra", "nothing"), await require("test_clock", "t")], ["the release must be in a column of type text", "the release must be in a column of type text", "only a protected table can need approval"]);
    check("G8i", "The approval and its version stay", [await require("extra", "release"), await approval(), await problems()], ["SELECT", { version: 1, release: "r1", frozen: false }, []]);
    check("G8i", "Now it takes the approved release and no other", [await deploy(approved(), sql), await deploy(approved(), "INSERT INTO extra (release) VALUES ('r2')")], ["committed", "wrong_release_written"]);
  });

  it("keeps a freeze that was declared before anything was approved", async () => {
    await w.admin.query("UPDATE alm.approvals SET version = 0, release = NULL");
    check("G8a", "Frozen before the first approval, which has not seen it", [await freeze("f1"), await approve("r1", 0), await deploy(approved())], [1, "approval_changed", "approval_frozen"]);
    check("G8a", "A freeze for a key that has no approval", await outcome(async () => (await person.query("CALL alm.freeze('backfill', 'f1')")).command), "unknown_key");
  });
});

// A freeze and a deployment meet 300 times. In each round the freeze is sent just before one of the deployment's four steps.
// In half of the rounds the deployment waits there until the freeze has either answered or is waiting for it, so the order that
// matters most is arranged and not hoped for. In the other half, both simply run.
describe("G8 the race", () => {
  const ROUNDS = 300;

  async function race(seed: number) {
    const { int, next } = random(seed);
    const [agentPid, personPid] = [await pidOf(a), await pidOf(person)];
    const landed = async (c: pg.Client, release: string) => (await c.query("SELECT count(*)::int AS n FROM deployments WHERE release = $1", [release])).rows[0].n as number;
    let version = 1;
    let committed = 0;
    let afterTheFreeze = 0;
    const refusals = new Set<unknown>();
    const later = new Set<unknown>();
    for (let round = 0; round < ROUNDS; round++) {
      const release = `s${seed}-${round}`;
      version = Number(await approve(release, version));
      const token = approved({ approvalVersion: version, release });
      const steps: [string, string[]?][] = [["BEGIN"], ["SELECT alm.enter($1)", [token]], [insert(release)], ["COMMIT"]];
      const [at, arranged] = [int(0, 3), next() < 0.5];
      let atFreeze = -1; // what had landed once the freeze had answered. Answered means committed
      const freezing = async () => {
        version = Number(await freeze(release));
        atFreeze = await landed(person, release);
      };
      let frozen: Promise<void> | undefined;
      const result = await outcome(async () => {
        let command = "";
        for (const [i, [sql, values]] of steps.entries()) {
          if (i === at) {
            frozen = freezing();
            if (arranged) await until("the freeze has answered or waits", async () => atFreeze >= 0 || (await w.admin.query("SELECT $2 = ANY (pg_blocking_pids($1)) AS b", [personPid, agentPid])).rows[0].b);
          }
          command = (await a.query(sql, values)).command;
        }
        return command;
      });
      if (result !== "COMMIT") await a.query("ROLLBACK");
      await frozen;
      if (result === "COMMIT") committed++;
      else refusals.add(result);
      if ((await landed(w.admin, release)) > atFreeze) afterTheFreeze++;
      later.add(await deploy(token, insert(release)));
    }
    return { afterTheFreeze, both: committed > 0 && committed < ROUNDS, refusals: [...refusals], later: [...later], ended: (await ended()).length };
  }

  for (const seed of [1, 2]) {
    it(`lands nothing after the freeze has committed (seed ${seed})`, async () => {
      check("G8d", `${ROUNDS} races of a freeze and a deployment, seed ${seed}: landed after the freeze; both outcomes seen; why refused; the same grant afterwards; sessions ended`, await race(seed), { afterTheFreeze: 0, both: true, refusals: ["approval_frozen"], later: ["approval_frozen"], ended: 0 });
    }, 60_000);
  }

  it("CONTROL: without the lock on the approval, the same race lets deployments land after the freeze", async () => {
    const { afterTheFreeze } = await without(GUARD, " FOR SHARE", "", () => race(1));
    check("G8d", `CONTROL: the approval is read without a lock, ${ROUNDS} races, seed 1: ${afterTheFreeze} landed after the freeze. The race must catch this`, { caught: afterTheFreeze > 0 }, { caught: true });
  }, 60_000);
});
