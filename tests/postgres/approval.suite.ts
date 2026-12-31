import type pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, it } from "vitest";
import type { Grant } from "../../examples/postgres-enforcement/grant";
import { blockedBy, check, enter, grant, LIFE, outcome, pidOf, sessionGone, T0, until, World, write } from "./harness";
import { random } from "./random";

// G8 approval (docs/guarantees.md): a key that needs approval takes only the approved release, and nothing after a freeze.
//
// Each scenario runs twice. Once as it is, and once more with one rule taken out of the database: then it must end wrongly in
// the way that rule prevents. So every rule has a test that notices when it is gone. approval.test.ts and approval-controls.test.ts
// run one half each, side by side and each with a server of its own.

let w: World;
let a: pg.Client;
let person: pg.Client;
let notices: string[] = [];
/** One row for each deployment, where the highest number is the newest, and one row for each service. */
const TABLES = `CREATE TABLE deployments (seq bigserial PRIMARY KEY, release text, note text, tag text UNIQUE, detail json); CREATE TABLE services (service text PRIMARY KEY, release text);
  GRANT SELECT, INSERT (release, note, tag, detail), UPDATE, DELETE, TRUNCATE ON deployments TO agent_a; GRANT USAGE ON deployments_seq_seq TO agent_a; GRANT SELECT, UPDATE ON services TO agent_a;
  SELECT alm.protect('deployments', 'deploy'); SELECT alm.require_approval('deployments', 'release', '{note,detail}', '{note,tag,detail}');
  SELECT alm.protect('services', 'deploy'); SELECT alm.require_approval('services', 'release');
  CREATE ROLE maintainer LOGIN; GRANT USAGE ON SCHEMA alm TO maintainer; GRANT SELECT, UPDATE ON alm.marks, alm.approvals, deployments TO maintainer`;
async function connectPerson(world: World): Promise<pg.Client> {
  const c = await world.server.connect();
  await c.query("SET statement_timeout = '6s'"); // only so that a freeze that waits for ever fails its test instead of hanging it
  c.on("notice", (n) => notices.push(n.message ?? ""));
  return c;
}
beforeAll(async () => {
  w = await World.create();
  await w.admin.query(TABLES);
  person = await connectPerson(w);
});
afterAll(() => w?.destroy());

/** Release r1 is approved as version 1, nothing is deployed, and the agent has a new session. */
async function clean(): Promise<void> {
  await a?.end().catch(() => {});
  await w.reset();
  await w.admin.query(`DELETE FROM alm.freezes; UPDATE alm.approvals SET version = 1, approved_version = 1, release = 'r1', frozen = false WHERE key = 'deploy';
    ALTER TABLE deployments DISABLE TRIGGER alm_guard; DELETE FROM deployments; ALTER TABLE deployments ENABLE ALWAYS TRIGGER alm_guard;
    ALTER TABLE services DISABLE TRIGGER ALL; DELETE FROM services; INSERT INTO services VALUES ('api', 'r0'); ALTER TABLE services ENABLE ALWAYS TRIGGER alm_guard; ALTER TABLE services ENABLE ALWAYS TRIGGER alm_release`);
  notices = [];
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
/** `lifts` names the freezes in force, all of them. */
const approve = (release: string, seen: number | null, lifts: (string | null)[] = [], key = "deploy") => outcome(async () => Number((await person.query("SELECT alm.approve($1, $2, $3, $4) AS v", [key, release, seen, lifts])).rows[0].v));
const approval = async () => (await w.admin.query("SELECT version::int, release, frozen FROM alm.approvals WHERE key = 'deploy'")).rows[0];
const deployed = async (): Promise<string[]> => (await w.admin.query("SELECT release FROM deployments ORDER BY seq")).rows.map((r) => r.release);
const services = async () => (await w.admin.query("SELECT service, release FROM services ORDER BY 1")).rows.map((r) => `${r.service}: ${r.release}`);
const pending = async (): Promise<string[]> => (await w.admin.query("SELECT request FROM alm.freezes WHERE version IS NULL ORDER BY 1")).rows.map((r) => r.request);
const problems = async () => (await w.admin.query("SELECT problem FROM alm.check_setup() ORDER BY 1")).rows.map((r) => r.problem);
const ended = async () => (await w.admin.query("SELECT role_name, ended_by, reason FROM alm.ended_sessions ORDER BY id")).rows;

/** Runs something with one rule taken out of a function of the prototype. */
async function without<T>(fn: string, rule: string | RegExp, instead: string, run: () => Promise<T>, before?: string): Promise<T> {
  const source: string = (await w.admin.query("SELECT pg_get_functiondef($1::regprocedure) AS d", [fn])).rows[0].d;
  let broken = source.replace(rule, () => instead);
  if (broken === source) throw new Error(`${fn} has no such rule: ${rule}`);
  if (before !== undefined) { // the rule is not taken out, but moved to where it comes too early
    if (!broken.includes(before)) throw new Error(`${fn} has no such text: ${before}`);
    broken = broken.replace(before, () => `${rule}\n  ${before}`);
  }
  await w.admin.query(broken);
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

/** What an agent has done when a freeze comes. It holds the approval only after it wrote to a table under the key. */
const AGENT_DOES = {
  enters: "SELECT 1",
  writes: insert("r1"),
  reads: "SELECT * FROM deployments",
  "locks the table": `EXPLAIN ${insert("r1")}`,
  "writes under another key": "UPDATE accounts SET v = 'x'",
};
/** A person's open transaction holds the approval, exclusively or shared, so no freeze can get it. An agent has a transaction open too. */
async function freezeMeetsPerson(lock: "UPDATE" | "SHARE", agentDoes: keyof typeof AGENT_DOES) {
  const other = await w.server.connect();
  await other.query(`BEGIN; SELECT 1 FROM alm.approvals WHERE key = 'deploy' FOR ${lock}`);
  const pid = await pidOf(a);
  await a.query("BEGIN");
  await a.query("SELECT alm.enter($1), alm.enter($2)", [grant("a", 1), approved()]);
  const doing = outcome(async () => (await a.query(AGENT_DOES[agentDoes])).command);
  if (agentDoes === "writes" && lock === "UPDATE") await blockedBy(w, pid, await pidOf(other));
  else await doing;
  const first = await freeze("f1");
  await other.query("ROLLBACK");
  await other.end();
  await doing;
  const agent = await outcome(async () => (await a.query("ROLLBACK")).command);
  const left = { first, agent: agent === "ROLLBACK" ? "still there" : "ended", ended: (await ended()).length, approval: await approval(), pending: await pending() };
  return { ...left, again: await freeze("f1") };
}

/** A person has the key's mark, a lock on the table and the approval, as an agent that writes would. A person is never ended. */
async function freezeMeetsMaintenance() {
  const other = await w.server.connect("maintainer"); // not a superuser, whom PostgreSQL would protect anyway
  await other.query("BEGIN; UPDATE alm.marks SET generation = generation WHERE key = 'deploy'; LOCK TABLE deployments IN ROW EXCLUSIVE MODE; SELECT 1 FROM alm.approvals WHERE key = 'deploy' FOR SHARE");
  const first = await freeze("f1");
  const person = await outcome(async () => (await other.query("ROLLBACK")).command);
  await other.end().catch(() => {});
  return { first, person: person === "ROLLBACK" ? "still there" : "ended", ended: (await ended()).length, again: await freeze("f1") };
}

/** Someone holds the approval through two of the freeze's waits, and lets go during the third. */
async function thirdWait() {
  const other = await w.server.connect();
  await other.query("BEGIN; SELECT 1 FROM alm.approvals WHERE key = 'deploy' FOR UPDATE");
  const pid = await pidOf(person);
  const waits = new Set<string>();
  let answered = false;
  const freezing = freeze("f1").finally(() => (answered = true));
  await until("the third wait, or an answer", async () => {
    // Each wait has a start of its own.
    for (const r of (await w.admin.query("SELECT waitstart::text AS t FROM pg_locks WHERE pid = $1 AND waitstart IS NOT NULL", [pid])).rows) waits.add(r.t);
    return waits.size === 3 || answered;
  });
  await other.query("ROLLBACK");
  await other.end();
  return { freeze: await freezing, approval: await approval(), pending: await pending() };
}

/** The agent's session is ended, but takes longer to go than the freeze waits: its process is stopped. */
async function freezeMeetsSlow() {
  const pid = await pidOf(a);
  await a.query("BEGIN");
  await a.query("SELECT alm.enter($1)", [approved()]);
  await a.query(insert("r1"));
  process.kill(pid, "SIGSTOP");
  try {
    const first = await freeze("f1");
    const left = { first, ended: (await ended()).length, pending: await pending() };
    process.kill(pid, "SIGCONT");
    await sessionGone(w, pid);
    return { ...left, again: await freeze("f1"), deployed: await deployed() };
  } finally {
    await outcome(async () => process.kill(pid, "SIGCONT"));
  }
}

/** A freeze is cut off between its two commits: it waits for the approval, and its session is killed. */
async function cutShort(request: string): Promise<void> {
  const [other, c] = [await w.server.connect(), await w.server.connect()];
  await other.query("BEGIN; SELECT 1 FROM alm.approvals WHERE key = 'deploy' FOR UPDATE");
  const pid = await pidOf(c);
  const cut = freeze(request, c);
  await blockedBy(w, pid, await pidOf(other));
  await w.admin.query("SELECT pg_terminate_backend($1)", [pid]);
  await cut;
  await sessionGone(w, pid);
  await other.query("ROLLBACK");
  await other.end();
}

/** What is refused after a freeze was cut short, and how a person gets out of it. */
async function afterCutShort() {
  await cutShort("f1");
  const before = await approval();
  const closed = [await enter(a, approved()), await deploy(approved()), await approve("r1", 1), await problems()];
  const repeated = await freeze("f1");
  const then = [await enter(a, approved()), await approve("r1", 2, ["f1"]), await deploy(approved({ approvalVersion: 3 })), await problems()];
  return { before, closed, repeated, then };
}
const PENDING = "freeze f1 of key deploy is not finished, so the key is closed: repeat it";
const STUCK = PENDING.replace("repeat it", "call alm.require_approval again, then repeat the freeze");

/**
 * Agents wait for the key when a freeze comes that cannot finish, because a person holds the approval as well. Then the way is free
 * for them, and nothing but the pending freeze is there to stop them.
 */
async function queuedAgents() {
  const [other, ...queue] = await Promise.all([w.server.connect(), w.server.connect("agent_a"), w.server.connect("agent_a"), w.server.connect("agent_a")]);
  await other.query("BEGIN; SELECT 1 FROM alm.approvals WHERE key = 'deploy' FOR SHARE"); // an agent could still have it shared
  await a.query("BEGIN");
  await a.query("SELECT alm.enter($1)", [approved()]);
  const deploying = queue.map((c) => deploy(approved(), insert("r1"), c));
  await until("all three wait for the key", async () => (await w.admin.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND usename = 'agent_a'")).rows[0].n === 3);
  const first = await freeze("f1");
  await a.query("COMMIT");
  const result = { first, queued: await Promise.all(deploying), deployed: (await deployed()).length };
  await other.query("ROLLBACK");
  const again = await freeze("f1");
  await Promise.all([other, ...queue].map((c) => c.end()));
  return { ...result, again };
}

/** The same, but the deployment they all wait for is stuck, and nobody else is in the way: one session is ended, and it is done. */
async function queuedBehindStuck() {
  const queue = await Promise.all([1, 2, 3, 4, 5].map(() => w.server.connect("agent_a")));
  await a.query("BEGIN");
  await a.query("SELECT alm.enter($1)", [approved()]);
  await a.query(insert("r1"));
  const deploying = queue.map((c) => deploy(approved(), insert("r1"), c));
  await until("all five wait for the key", async () => (await w.admin.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock'")).rows[0].n === 5);
  const answer = await freeze("f1");
  // Whether the last of them still meets the pending freeze or already the finished one depends on who is quicker.
  const queued = (await Promise.all(deploying)).filter((r) => r !== "freeze_pending" && r !== "approval_frozen");
  await Promise.all(queue.map((c) => c.end()));
  return { answer, notRefused: queued, deployed: await deployed(), ended: (await ended()).length };
}

/** An agent had entered before the freeze that was cut short. It may still finish, but not for longer than a freeze waits. */
async function enteredBefore() {
  await a.query("BEGIN");
  await a.query("SELECT alm.enter($1)", [approved()]);
  await cutShort("f1");
  const write = () => outcome(async () => (await a.query(insert("r1"))).command);
  const atOnce = await write();
  await w.pass(T0 + 900, T0);
  const inTime = await write();
  await w.pass(T0 + 901, T0 + 900);
  const late = await write();
  await a.query("ROLLBACK");
  return [atOnce, inTime, late];
}

/**
 * The same, and the clock is set back by 4 seconds, which is within its limit: after the freeze began, or before the agent enters. The
 * operator process goes on counting, so the time mark says how long it has been.
 */
async function enteredBeforeAndClockSteps(when: "before" | "after") {
  if (when === "before") await w.setClock(T0 - 4_000);
  await a.query("BEGIN");
  await a.query("SELECT alm.enter($1)", [approved()]);
  await cutShort("f1");
  await w.setClock(T0 - 4_000);
  const write = () => outcome(async () => (await a.query(insert("r1"))).command);
  const result = [await write()];
  for (const ms of [900, 1]) {
    await w.tick(ms);
    result.push(await write());
  }
  await a.query("ROLLBACK");
  return result;
}

/** Two people freeze, and neither knows of the other. The second one lifts "the" freeze. */
async function twoPeople() {
  const versions = [await freeze("A"), await freeze("B")];
  const refused = [await approve("r1", 3), await approve("r1", 3, ["B"]), await approve("r1", 3, ["A"]), await approval()];
  return { versions, refused, both: await approve("r1", 3, ["B", "A"]), deploy: await deploy(approved({ approvalVersion: 4 })) };
}

/** A's freeze is cut short, and B's call finishes it. A knows that it failed, and B nothing of it. */
async function finishedByAnother() {
  await cutShort("A");
  return { B: await freeze("B"), onlyB: await approve("r1", 3, ["B"]), approval: await approval(), A: await freeze("A"), both: await approve("r1", 3, ["A", "B"]) };
}

/** Names that are not a freeze in force: one that was lifted, one of another key, none at all. */
async function otherNames() {
  await freeze("A");
  const lifted = await approve("r1", 2, ["A"]);
  const again = [await freeze("A"), await approve("r1", 3, ["A"])]; // the name is used again, and freezes nothing
  await freeze("B");
  await w.admin.query("INSERT INTO alm.freezes VALUES ('backfill', 'elsewhere', 9, alm.clock())");
  const refused = [];
  for (const lifts of [["A"], ["A", "B"], ["B", "elsewhere"], ["B", "x y", null]]) refused.push(await approve("r1", 4, lifts));
  return { lifted, again, refused, approval: await approval(), right: await approve("r1", 4, ["B"]) };
}

/** The mark on the key is cleared, or the approval row is lost, while a freeze is pending. The first way out is not enough then. */
async function stuckClosed(sql: string) {
  await cutShort("f1");
  await w.admin.query(sql);
  try {
    const closed = [await problems(), await enter(a, approved()), await freeze("f1"), await approve("r1", 1)];
    await requireAgain();
    return { closed, reported: await problems(), f1: await freeze("f1"), approval: await approval(), then: await problems() };
  } finally {
    await requireAgain();
  }
}
const requireAgain = () => w.admin.query("SELECT alm.require_approval('deployments', 'release', '{note,detail}', '{note,tag,detail}')");

/** The approval row is lost after a freeze was lifted and another one came. */
async function rowMadeAgain() {
  await freeze("A");
  await approve("r1", 2, ["A"]);
  const B = await freeze("B");
  await w.admin.query("DELETE FROM alm.approvals WHERE key = 'deploy'");
  await requireAgain();
  const made = await approval();
  return { B, made, C: await freeze("C"), old: await deploy(approved({ approvalVersion: 4 })), without: await approve("r1", 6, ["C"]), all: await approve("r1", 6, ["A", "B", "C"]) };
}

/** Another request comes while one is pending. It finishes both, and each has its own version. */
async function twoPending() {
  await cutShort("f1");
  await cutShort("f2");
  const both = await pending();
  return { both, f3: await freeze("f3"), f1: await freeze("f1"), f2: await freeze("f2"), approval: await approval(), sawOnlyF1: await approve("r1", 2, ["f1"]), pending: await pending() };
}

/** The first freeze was lifted. Its request comes in again while another freeze is pending. */
async function oldRepeatWhilePending() {
  const first = await freeze("f1");
  await approve("r1", 2, ["f1"]);
  await cutShort("f2");
  notices = [];
  const again = await freeze("f1");
  return { first, again, notices: [...notices], pending: await pending(), entering: await enter(a, approved({ approvalVersion: 3 })), f2: await freeze("f2") };
}

/** A repeated request waits. Meanwhile the first call finishes it, and someone lifts it. */
async function liftedWhileWaiting() {
  await cutShort("f1");
  const other = await w.server.connect();
  await other.query("BEGIN; SELECT 1 FROM alm.approvals WHERE key = 'deploy' FOR UPDATE");
  const waiting = freeze("f1");
  await blockedBy(w, await pidOfWaiting(), await pidOf(other));
  await other.query("UPDATE alm.freezes SET version = 2; UPDATE alm.approvals SET version = 3 WHERE key = 'deploy'; COMMIT");
  const answer = await waiting;
  await other.end();
  return { answer, approval: await approval(), notices };
}

/** An approval waits for the row. A freeze becomes pending before it gets it. */
async function approvalWaits() {
  const other = await w.server.connect();
  await other.query("BEGIN; SELECT 1 FROM alm.approvals WHERE key = 'deploy' FOR UPDATE");
  const waiting = approve("r2", 1);
  await blockedBy(w, await pidOfWaiting(), await pidOf(other));
  await w.admin.query("INSERT INTO alm.freezes VALUES ('deploy', 'f1', NULL, alm.clock())"); // the first half of a freeze
  await other.query("COMMIT");
  const answer = await waiting;
  await other.end();
  return [answer, await approval()];
}

/** A person approves in a transaction that cannot see the freeze that came after it began. */
async function approvesBlindly() {
  await person.query("BEGIN ISOLATION LEVEL REPEATABLE READ; SELECT 1 FROM alm.approvals");
  await w.admin.query("INSERT INTO alm.freezes VALUES ('deploy', 'f1', NULL, alm.clock())");
  const answer = await approve("r2", 1);
  await person.query("ROLLBACK");
  return answer;
}

async function approvalBusy() {
  const other = await w.server.connect();
  await other.query("BEGIN; SELECT 1 FROM alm.approvals WHERE key = 'deploy' FOR UPDATE");
  const answer = await approve("r2", 1);
  await other.end();
  return answer;
}

/** The mark on the key is cleared, so nothing checks the approval. A freeze would stop nobody. */
async function switchedOff() {
  const before = await freeze("f1");
  await w.admin.query("UPDATE alm.marks SET needs_approval = false WHERE key = 'deploy'");
  try {
    return [before, await freeze("f2"), await freeze("f1"), await approval(), await pending()];
  } finally {
    await w.admin.query("UPDATE alm.marks SET needs_approval = true WHERE key = 'deploy'");
  }
}

/** r1 and then r2 are deployed. With r2 approved, the agent tries to make r1 the newest again. */
async function reorders() {
  await deploy(approved());
  await approve("r2", 1);
  const now = approved({ approvalVersion: 2, release: "r2" });
  return [await deploy(now, insert("r2")), await deploy(now, "UPDATE deployments SET seq = -1 WHERE release = 'r2'"), (await deployed()).at(-1)];
}
const takesServiceAway = async () => [await deploy(approved(), "UPDATE services SET service = 'gone', release = 'r1' WHERE service = 'api'"), await services()];

/** The agent may insert into every column, and gives its row a number that no later one reaches. */
async function insertsAhead(may: string, mayNot: string, sql = "INSERT INTO deployments (seq, release) VALUES (9000000000, 'r1')") {
  await w.admin.query(may);
  try {
    const first = await deploy(approved(), sql);
    await approve("r2", 1);
    const reported = (await problems()).length > 0;
    await w.admin.query(mayNot);
    return [first, await deploy(approved({ approvalVersion: 2, release: "r2" }), insert("r2")), (await deployed()).at(-1), reported];
  } finally {
    await w.admin.query(mayNot);
  }
}
const wideInsert = () => insertsAhead("GRANT INSERT ON deployments TO agent_a", "REVOKE INSERT ON deployments FROM agent_a; GRANT INSERT (release, note, tag, detail) ON deployments TO agent_a");
/** Through a role that the login does not inherit from, but can switch to. */
async function wideRole() {
  await w.admin.query("CREATE ROLE deployer; GRANT INSERT ON deployments TO deployer; GRANT SELECT ON deployments TO deployer; GRANT USAGE ON deployments_seq_seq TO deployer");
  try {
    return await insertsAhead("GRANT deployer TO agent_a WITH INHERIT FALSE, SET TRUE", "REVOKE deployer FROM agent_a", "SET LOCAL ROLE deployer; INSERT INTO deployments (seq, release) VALUES (9000000000, 'r1')");
  } finally {
    await w.admin.query("DROP OWNED BY deployer; DROP ROLE deployer");
  }
}
/** With a trigger of its own, the agent needs no privilege on the column. */
async function ownTrigger() {
  await w.admin.query("CREATE SCHEMA mine AUTHORIZATION agent_a; GRANT TRIGGER ON deployments TO agent_a");
  await a.query(`CREATE FUNCTION mine.ahead() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW.seq := 9000000000; RETURN NEW; END $$;
    CREATE TRIGGER ahead BEFORE INSERT ON deployments FOR EACH ROW EXECUTE FUNCTION mine.ahead()`);
  return insertsAhead("SELECT 1", "DROP SCHEMA IF EXISTS mine CASCADE; REVOKE TRIGGER ON deployments FROM agent_a", insert("r1"));
}

/** Another agent may set the sequence that numbers the rows: far ahead for this one's row, and back for the next one. */
async function anotherSets() {
  const b = await w.server.connect("agent_b");
  const set = (n: number) => outcome(async () => (await b.query(`SELECT setval('deployments_seq_seq', ${n})`)).command);
  await w.admin.query("GRANT UPDATE ON deployments_seq_seq TO agent_b");
  try {
    await set(9_000_000_000);
    const first = await deploy(approved());
    await set(1_000);
    const reported = await problems();
    await w.admin.query("REVOKE UPDATE ON deployments_seq_seq FROM agent_b");
    await approve("r2", 1);
    return { first, reported, setNow: await set(2_000), second: await deploy(approved({ approvalVersion: 2, release: "r2" }), insert("r2")), newest: (await deployed()).at(-1) };
  } finally {
    await w.admin.query("REVOKE UPDATE ON deployments_seq_seq FROM agent_b; SELECT setval('deployments_seq_seq', 1000)");
    await b.end();
  }
}
const mayBeSet = (role: string, sequence = "deployments_seq_seq", table = "deployments") => `table public.${table}: role ${role} may set sequence public.${sequence}, and so the order of the rows`;

/**
 * An agent's statement is running when a person takes away its privilege to choose a number. PostgreSQL has looked at the privilege
 * already, and the guard looks when the statement comes to its insert, which is after the wait.
 */
async function revokedWhileRunning(how: "at once" | "with the table locked") {
  const limit = "REVOKE INSERT ON deployments FROM agent_a; GRANT INSERT (release, note, tag, detail) ON deployments TO agent_a";
  await w.admin.query("GRANT INSERT ON deployments TO agent_a; SELECT pg_advisory_lock(7)");
  try {
    const [pid, personPid] = [await pidOf(a), await pidOf(person)];
    const writing = deploy(approved(), "WITH x AS (INSERT INTO deployments (seq, release) VALUES (9000000000, 'r1')) SELECT pg_advisory_xact_lock(7)");
    await until("the statement waits", async () => (await w.admin.query("SELECT wait_event FROM pg_stat_activity WHERE pid = $1", [pid])).rows[0].wait_event === "advisory");
    const revoking = person.query(how === "at once" ? limit : `BEGIN; LOCK TABLE deployments IN SHARE ROW EXCLUSIVE MODE; ${limit}; COMMIT`);
    if (how === "at once") await revoking;
    else await blockedBy(w, personPid, pid);
    await w.admin.query("SELECT pg_advisory_unlock(7)");
    const result = await writing;
    await revoking;
    return [result, await deployed(), await deploy(approved(), "INSERT INTO deployments (seq, release) VALUES (9000000001, 'r1')")];
  } finally {
    await w.admin.query(`SELECT pg_advisory_unlock_all(); ${limit}`);
  }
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
  await approve("r1", 2, ["f1"]);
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

const FREE = { version: 1, release: "r1", frozen: false };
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
  "A lifted freeze, and grants that name the versions before it": ["G8g", async () => [await freeze("f1"), await approve("r1", 2, ["f1"]), await deploy(approved()), await deploy(approved({ approvalVersion: 2 })), await deploy(approved({ approvalVersion: 3 }))], [2, 3, "approval_changed", "approval_changed", "committed"]],
  "An approval by someone who has not seen the freeze": ["G8g", async () => [await freeze("f1"), await approve("r1", 1), await approval()], [2, "approval_changed", { version: 2, release: "r1", frozen: true }]],
  "An approval by someone who has not seen another approval": ["G8g", async () => [await approve("r2", 1), await approve("r1", 1), await approval()], [2, "approval_changed", { version: 2, release: "r2", frozen: false }]],
  "Two people freeze, and one of them approves": ["G8g", twoPeople, { versions: [2, 3], refused: ["freeze_not_named: {A,B}", "freeze_not_named: {A}", "freeze_not_named: {B}", { version: 3, release: "r1", frozen: true }], both: 4, deploy: "committed" }],
  "A freeze is cut short, another person's freeze finishes it, and that person approves": ["G8g", finishedByAnother, { B: 3, onlyB: "freeze_not_named: {A}", approval: { version: 3, release: "r1", frozen: true }, A: 2, both: 4 }],
  "An approval names a freeze that was lifted before, one of another key, or none": ["G8g", otherNames, { lifted: 3, again: [2, "freeze_not_in_force: {A}"], refused: ["freeze_not_named: {B}", "freeze_not_in_force: {A}", "freeze_not_in_force: {elsewhere}", 'freeze_not_in_force: {"x y",NULL}'], approval: { version: 4, release: "r1", frozen: true }, right: 5 }],
  "An approval for a key that needs none": ["G8g", async () => [await approve("r1", 0, [], "backfill"), await approve("r1", null, [], "backfill")], ["unknown_key", "unknown_key"]],
  "A freeze while a deployment finishes": ["G8e", freezeMeetsFinishing, { answeredBeforeTheCommit: false, commit: "COMMIT", freeze: 2, deployed: ["r1", "r1"], ended: [] }],
  "A freeze while an agent is stuck in its transaction, without the operator process": ["G8e", freezeMeetsStuck, { freeze: 2, approval: { version: 2, release: "r1", frozen: true }, deployed: [], ended: [{ role_name: "agent_a", ended_by: "postgres", reason: "approval_frozen" }] }],
  "A freeze while a person's open transaction holds the approval and an agent has entered, and again afterwards": ["G8e", () => freezeMeetsPerson("UPDATE", "enters"), { first: "freeze_not_done", agent: "still there", ended: 0, approval: FREE, pending: ["f1"], again: 2 }],
  "The same while the agent's write waits for the person too": ["G8e", () => freezeMeetsPerson("UPDATE", "writes"), { first: "freeze_not_done", agent: "still there", ended: 0, approval: FREE, pending: ["f1"], again: 2 }],
  "The same while the person shares the approval, and the agent has only entered": ["G8e", () => freezeMeetsPerson("SHARE", "enters"), { first: "freeze_not_done", agent: "still there", ended: 0, approval: FREE, pending: ["f1"], again: 2 }],
  "The same while the person and the agent share the approval: the agent is ended, and that stays on record": ["G8e", () => freezeMeetsPerson("SHARE", "writes"), { first: "freeze_not_done", agent: "ended", ended: 1, approval: FREE, pending: ["f1"], again: 2 }],
  "The same while the person shares it, and the agent has entered and read the table": ["G8e", () => freezeMeetsPerson("SHARE", "reads"), { first: "freeze_not_done", agent: "still there", ended: 0, approval: FREE, pending: ["f1"], again: 2 }],
  "The same while the person shares it, and the agent has entered and written under another key": ["G8e", () => freezeMeetsPerson("SHARE", "writes under another key"), { first: "freeze_not_done", agent: "still there", ended: 0, approval: FREE, pending: ["f1"], again: 2 }],
  "KNOWN LIMIT: the same while the person shares it, and the agent has entered and locked the table without writing. It is ended": ["G8e", () => freezeMeetsPerson("SHARE", "locks the table"), { first: "freeze_not_done", agent: "ended", ended: 1, approval: FREE, pending: ["f1"], again: 2 }],
  "A freeze while a person's open transaction holds all that a writing agent would": ["G8e", freezeMeetsMaintenance, { first: "freeze_not_done", person: "still there", ended: 0, again: 2 }],
  "A freeze whose way is free only during its third wait": ["G8e", thirdWait, { freeze: 2, approval: { version: 2, release: "r1", frozen: true }, pending: [] }],
  "A freeze whose way is blocked by an ended session that is slow to go": ["G8e", freezeMeetsSlow, { first: "freeze_not_done", ended: 1, pending: ["f1"], again: 2, deployed: [] }],
  "A freeze inside a transaction that is still open": ["G8e", inTransaction, { answer: "invalid transaction termination", approval: { version: 1, release: "r1", frozen: false } }],
  "The same freeze from two sessions at once": ["G8f", twoAtOnce, { answers: ["2", "2"], version: 2 }],
  "The same freeze again after it was lifted, during a deployment": ["G8f", lateRepeat, { first: 2, again: 2, deployment: "committed", approval: { version: 3, release: "r1", frozen: false } }],
  "The same freeze twice, and it is lifted while the second one waits": ["G8f", liftedWhileWaiting, { answer: 2, approval: { version: 3, release: "r1", frozen: false }, notices: ["ALM freeze f1 was lifted: nothing is frozen now"] }],
  "An update that makes an earlier release the newest": ["G8l", reorders, ["committed", "column_not_allowed", "r2"]],
  "An update that takes a service's row away": ["G8l", takesServiceAway, ["column_not_allowed", ["api: r0"]]],
  "An insert with a number that no later one reaches, by a login that may insert into every column": ["G8l", wideInsert, ["insert_not_limited", "committed", "r2", true]],
  "The same through a role that the login can switch to": ["G8l", wideRole, ["insert_not_limited", "committed", "r2", true]],
  "The same through a trigger that the agent was allowed to create": ["G8l", ownTrigger, ["insert_not_limited", "committed", "r2", true]],
  "Another agent may set the table's sequence": ["G8l", anotherSets, { first: "sequence_not_limited", reported: [mayBeSet("agent_b")], setNow: "permission denied for sequence deployments_seq_seq", second: "committed", newest: "r2" }],
  "A privilege is taken away in a transaction that locks the table, while a statement that uses it is running": ["G8l", () => revokedWhileRunning("with the table locked"), ["insert_not_limited", [], "permission denied for table deployments"]],
  "KNOWN LIMIT: the same without the lock. The running statement still has the privilege, and the guard sees that it is gone": ["G8l", () => revokedWhileRunning("at once"), ["committed", ["r1"], "permission denied for table deployments"]],
  "A freeze that is cut short between its two commits": ["G8m", afterCutShort, { before: FREE, closed: ["freeze_pending", "freeze_pending", "freeze_pending", [PENDING]], repeated: 2, then: ["entered 1", 3, "committed", []] }],
  "Agents wait for the key when a freeze comes that cannot finish": ["G8m", queuedAgents, { first: "freeze_not_done", queued: ["freeze_pending", "freeze_pending", "freeze_pending"], deployed: 0, again: 2 }],
  "Agents wait for the key behind one that is stuck when a freeze comes": ["G8m", queuedBehindStuck, { answer: 2, notRefused: [], deployed: [], ended: 1 }],
  "An agent had entered before the freeze that was cut short, and writes at once, after 0.9 seconds, and later": ["G8m", enteredBefore, ["INSERT", "INSERT", "freeze_pending"]],
  "The same, and the clock is set back after the freeze began": ["G8m", () => enteredBeforeAndClockSteps("after"), ["INSERT", "INSERT", "freeze_pending"]],
  "The same, and the clock was set back before": ["G8m", () => enteredBeforeAndClockSteps("before"), ["INSERT", "INSERT", "freeze_pending"]],
  "The mark on the key is cleared while a freeze is pending": ["G8m", () => stuckClosed("UPDATE alm.marks SET needs_approval = false WHERE key = 'deploy'"), { closed: [[STUCK, "key deploy has an approval that nothing checks"], "freeze_pending", "approval_not_checked", "freeze_pending"], reported: [PENDING], f1: 2, approval: { version: 2, release: "r1", frozen: true }, then: [] }],
  "The approval row is lost while a freeze is pending": ["G8m", () => stuckClosed("DELETE FROM alm.approvals WHERE key = 'deploy'"), { closed: [[STUCK, "key deploy needs approval, but its row in alm.approvals is gone"], "freeze_pending", "unknown_key", "unknown_key"], reported: [PENDING], f1: 1, approval: { version: 1, release: null, frozen: true }, then: [] }],
  "The approval row is lost and made again after two freezes": ["G8m", rowMadeAgain, { B: 4, made: { version: 5, release: null, frozen: false }, C: 6, old: "approval_frozen", without: "freeze_not_named: {A,B}", all: 7 }],
  "Two freezes are pending, and a third comes": ["G8m", twoPending, { both: ["f1", "f2"], f3: 4, f1: 2, f2: 3, approval: { version: 4, release: "r1", frozen: true }, sawOnlyF1: "approval_changed", pending: [] }],
  "A freeze that was lifted is asked for again while another is pending": ["G8m", oldRepeatWhilePending, { first: 2, again: 2, notices: ["ALM freeze f2 is not finished: repeat it"], pending: ["f2"], entering: "freeze_pending", f2: 4 }],
  "A freeze becomes pending while an approval waits": ["G8m", approvalWaits, ["freeze_pending", FREE]],
  "An approval in a transaction that cannot see a new freeze": ["G8m", approvesBlindly, "isolation_not_allowed"],
  "An approval while someone holds the row": ["G8g", approvalBusy, "approval_busy"],
  "A freeze, a new one and a repeated one, when nothing checks the approval": ["G8i", switchedOff, [2, "approval_not_checked", "approval_not_checked", { version: 2, release: "r1", frozen: true }, []]],
} satisfies Record<string, [string, () => Promise<unknown>, unknown]>;

const GUARD = "alm.guard()";
const FREEZE = "alm.freeze(text,text,bigint)";
/** The rule that is taken out, the function it is in, what is put in its place, the scenario that must notice, and how. */
const APPROVE = "alm.approve(text,text,bigint,text[])";
const ENTER = "alm.enter(text)";
const WIDE = "alm.too_wide(oid,name)";
const IN_THE_WAY = "alm.in_the_way(text)";
const WRONGLY_ENDED = { first: "freeze_not_done", agent: "ended", ended: 1, approval: FREE, pending: ["f1"], again: 2 };
/** The approval that names only the freeze A was accepted, although A had been lifted. */
const ACCEPTED_A = { lifted: 3, again: [2, 4], refused: Array(4).fill("approval_changed"), approval: { version: 5, release: "r1", frozen: true }, right: "approval_changed" };
const SET_BY_ANOTHER = { first: "committed", reported: [mayBeSet("agent_b")], setNow: "permission denied for sequence deployments_seq_seq", second: "committed", newest: "r1" };
const ABORTED = "current transaction is aborted, commands ignored until end of transaction block";
const REQUIRE = "alm.require_approval(regclass,name,name[],name[])";
const controls: [string, string, string | RegExp, string, keyof typeof scenarios, unknown][] = [
  ["missing fields are refused", GUARD, "IF m.grant_approval IS NULL OR m.grant_release IS NULL THEN", "IF false THEN", "A grant with neither, as ALM signs them today", "committed"],
  ["the version is compared", GUARD, "IF m.grant_approval <> a.version::text THEN", "IF false THEN", "A grant with an old version", [2, "committed"]],
  ["the release in the grant is compared", GUARD, "IF m.grant_release <> a.release THEN", "IF false THEN", "A grant for another release", "committed"],
  ["a freeze is looked at", GUARD, "IF a.frozen THEN", "IF false THEN", "A frozen approval, and a grant that names the version of the freeze", [2, "committed"]],
  ["a freeze marks the approval", FREEZE, "frozen = true", "frozen = frozen", "A frozen approval, and a grant that names the version of the freeze", [2, "committed"]],
  ["something must be approved", GUARD, "IF a.release IS NULL THEN", "IF false THEN", "A key under which nothing is approved yet", "wrong_release_written"],
  ["the written release is compared", "alm.guard_release()", "IS DISTINCT FROM", "IS NULL AND NULL =", "The approved grant, but another release is written", "committed"],
  ["removals are refused", GUARD, "IF TG_OP IN ('DELETE', 'TRUNCATE') THEN", "IF false THEN", "The approved grant, and the newest deployment is deleted", ["committed", "committed"]],
  ["an approval raises the version", APPROVE, "version = version + 1", "version = version", "A lifted freeze, and grants that name the versions before it", [2, 2, "approval_changed", "committed", "approval_changed"]],
  ["an approval names the version it has seen", APPROVE, "IF v IS DISTINCT FROM seen THEN", "IF false THEN", "An approval by someone who has not seen another approval", [2, 3, { version: 3, release: "r1", frozen: false }]],
  ["a freeze raises the version", FREEZE, "version = version + n", "version = version", "An approval by someone who has not seen the freeze", [2, "freeze_not_named: {f1}", { version: 1, release: "r1", frozen: true }]],
  ["an approval names every freeze that it lifts", APPROVE, "IF wrong IS NOT NULL THEN PERFORM alm.refuse('freeze_not_named", "IF false THEN PERFORM alm.refuse('freeze_not_named", "Two people freeze, and one of them approves", { versions: [2, 3], refused: [4, "approval_changed", "approval_changed", { version: 4, release: "r1", frozen: false }], both: "approval_changed", deploy: "committed" }],
  ["an approval names every freeze that it lifts", APPROVE, "IF wrong IS NOT NULL THEN PERFORM alm.refuse('freeze_not_named", "IF false THEN PERFORM alm.refuse('freeze_not_named", "A freeze is cut short, another person's freeze finishes it, and that person approves", { B: 3, onlyB: 4, approval: { version: 4, release: "r1", frozen: false }, A: 2, both: "approval_changed" }],
  ["an approval names no other freeze", APPROVE, "IF wrong IS NOT NULL THEN PERFORM alm.refuse('freeze_not_in_force", "IF false THEN PERFORM alm.refuse('freeze_not_in_force", "An approval names a freeze that was lifted before, one of another key, or none", ACCEPTED_A],
  ["the version of the last approval is kept", APPROVE, "approved_version = version + 1", "approved_version = approved_version", "An approval names a freeze that was lifted before, one of another key, or none", ACCEPTED_A],
  ["a key without an approval cannot be approved", APPROVE, "IF v IS NULL THEN", "IF false THEN", "An approval for a key that needs none", ["approval_changed", 0]],
  ["a freeze waits a third time", FREEZE, "IF attempt = 3 THEN", "IF attempt = 2 THEN", "A freeze whose way is free only during its third wait", { freeze: "freeze_not_done", approval: FREE, pending: ["f1"] }],
  ["a freeze needs no operator process", FREEZE, "greatest(alm.clock(), (SELECT time_mark FROM alm.state))", "alm.trusted_now()", "A freeze while an agent is stuck in its transaction, without the operator process", { freeze: "operator_absent", approval: FREE, deployed: [], ended: [] }],
  ["the time since a freeze began is the trusted one", GUARD, "at < t - ", "at < alm.clock() - ", "The same, and the clock is set back after the freeze began", ["INSERT", "INSERT", "INSERT"]],
  ["a pending freeze is stamped with the later of the clock and the time mark", FREEZE, "greatest(alm.clock(), (SELECT time_mark FROM alm.state))", "alm.clock()", "The same, and the clock was set back before", ["freeze_pending", ABORTED, ABORTED]],
  ["no agent may set the table's sequence", GUARD, "IF EXISTS (SELECT FROM alm.may_set(TG_RELID)) THEN", "IF false THEN", "Another agent may set the table's sequence", SET_BY_ANOTHER],
  ["the agents that do not write count too", GUARD, "alm.may_set(TG_RELID)", "alm.may_set(TG_RELID) WHERE login = session_user", "Another agent may set the table's sequence", SET_BY_ANOTHER],
  ["an approval row that is made again starts above every freeze", REQUIRE, "coalesce(max(version) + 1, 0)", "0", "The approval row is lost and made again after two freezes", { B: 4, made: { version: 0, release: null, frozen: false }, C: 1, old: "approval_frozen", without: "approval_changed", all: "approval_changed" }],
  ["a freeze commits before it answers", FREEZE, /COMMIT;/g, "", "A freeze inside a transaction that is still open", { answer: 2, approval: { version: 1, release: "r1", frozen: false } }],
  ["a freeze ends the session in its way", FREEZE, "IF h.victim IS DISTINCT FROM ended THEN", "IF false THEN", "A freeze while an agent is stuck in its transaction, without the operator process", { freeze: "freeze_not_done", approval: FREE, deployed: [], ended: [] }],
  ["a freeze does not wait for ever", FREEZE, /SET LOCAL lock_timeout = '900ms';/g, "", "A freeze while a person's open transaction holds the approval and an agent has entered, and again afterwards", { first: "canceling statement due to statement timeout", agent: "still there", ended: 0, approval: FREE, pending: ["f1"], again: 2 }],
  ["a repeated freeze is looked for before the wait", FREEZE, "SELECT version INTO answer FROM alm.freezes WHERE key = k AND request = request_id;", "", "The same freeze again after it was lifted, during a deployment", { first: 2, again: 2, deployment: "lost", approval: { version: 3, release: "r1", frozen: false } }],
  ["a freeze that waited looks whether its request is done", FREEZE, "IF n > 0 THEN", "IF true THEN", "The same freeze twice, and it is lifted while the second one waits", { answer: 2, approval: { version: 3, release: "r1", frozen: true }, notices: [] }],
  ["an update may change only the listed columns", "alm.guard_release()", "IF changed THEN", "IF false THEN", "An update that makes an earlier release the newest", ["committed", "committed", "r1"]],
  ["an update may change only the listed columns", "alm.guard_release()", "IF changed THEN", "IF false THEN", "An update that takes a service's row away", ["committed", ["gone: r1"]]],
  ["the guard looks at the privileges of a login that inserts", GUARD, "IF TG_OP = 'INSERT' AND", "IF false AND", "An insert with a number that no later one reaches, by a login that may insert into every column", ["committed", "committed", "r1", true]],
  ["roles that the login does not inherit from count", WIDE, "'MEMBER'", "'USAGE'", "The same through a role that the login can switch to", ["committed", "committed", "r1", false]],
  ["the privilege to create triggers counts", WIDE, "has_table_privilege(r.oid, rel, 'TRIGGER')", "false", "The same through a trigger that the agent was allowed to create", ["committed", "committed", "r1", false]],
  ["enter refuses a key with a pending freeze", ENTER, "version IS NULL", "false", "Agents wait for the key when a freeze comes that cannot finish", { first: "freeze_not_done", queued: ["committed", "committed", "committed"], deployed: 3, again: 2 }],
  ["an approval is refused while a freeze is pending", APPROVE, "version IS NULL", "false", "A freeze becomes pending while an approval waits", [2, { version: 2, release: "r2", frozen: false }]],
  ["an approval sees what is there now", APPROVE, "IF current_setting('transaction_isolation') <> 'read committed' THEN", "IF false THEN", "An approval in a transaction that cannot see a new freeze", 2],
  ["who had entered before has only the time that a freeze waits", GUARD, "version IS NULL", "false", "An agent had entered before the freeze that was cut short, and writes at once, after 0.9 seconds, and later", ["INSERT", "INSERT", "INSERT"]],
  ["each pending freeze gets its own version", FREEZE, "a.version + p.place", "a.version + 1", "Two freezes are pending, and a third comes", { both: ["f1", "f2"], f3: 2, f1: 2, f2: 2, approval: { version: 4, release: "r1", frozen: true }, sawOnlyF1: "approval_changed", pending: [] }],
  ["an approval does not wait for ever", APPROVE, /SET lock_timeout TO '900ms'/, "", "An approval while someone holds the row", "canceling statement due to statement timeout"],
  ["a freeze is refused when nothing checks it", FREEZE, "IF NOT checked THEN", "IF false THEN", "A freeze, a new one and a repeated one, when nothing checks the approval", [2, 3, 2, { version: 3, release: "r1", frozen: true }, []]],
  ["nobody is ended when someone holds the approval exclusively", IN_THE_WAY, "FOR SHARE NOWAIT", "", "The same while the agent's write waits for the person too", WRONGLY_ENDED],
  ["an agent that has only entered is not ended", IN_THE_WAY, "WHERE EXISTS (", "WHERE true OR EXISTS (", "The same while the person shares the approval, and the agent has only entered", WRONGLY_ENDED],
  ["an agent that has not written is not ended", IN_THE_WAY, "l.mode = 'RowExclusiveLock' AND", "", "The same while the person shares it, and the agent has entered and read the table", WRONGLY_ENDED],
  ["an agent that writes under another key is not ended", IN_THE_WAY, "p.key = k AND", "", "The same while the person shares it, and the agent has entered and written under another key", WRONGLY_ENDED],
  ["only an agent is ended", IN_THE_WAY, "JOIN alm.agents ON role_name = a.usename", "", "A freeze while a person's open transaction holds all that a writing agent would", { first: 2, person: "ended", ended: 1, again: 2 }],
  ["a session is ended once", FREEZE, "IF h.victim IS DISTINCT FROM ended THEN", "IF true THEN", "A freeze whose way is blocked by an ended session that is slow to go", { first: "freeze_not_done", ended: 2, pending: ["f1"], again: 2, deployed: [] }],
  ["the record of an ended session is committed at once", FREEZE, /COMMIT; -- the record/, "ROLLBACK; -- the record", "The same while the person and the agent share the approval: the agent is ended, and that stays on record", { ...WRONGLY_ENDED, ended: 0 }],
];

export const controlTests = () => describe("G8 approval, with one rule taken out", () => {
  for (const [rule, fn, text, instead, scenario, wrong] of controls) {
    it(`CONTROL: without the rule that ${rule}`, async () => {
      check("G8k", `CONTROL: without the rule that ${rule}. ${scenario}`, await without<unknown>(fn, text, instead, scenarios[scenario][1]), wrong);
    });
  }

  it("CONTROL: a rule stands before the wait instead of after it", async () => {
    // Each of these rules is still there, and is no use where it stands.
    const inEnter = "IF EXISTS (SELECT FROM alm.freezes WHERE key = g->>'key' AND version IS NULL) THEN PERFORM alm.refuse('freeze_pending'); END IF;";
    check("G8k", "CONTROL: enter looks for a pending freeze before it waits for the key. Agents wait for the key when a freeze comes that cannot finish", await without(ENTER, inEnter, "", queuedAgents, "UPDATE alm.marks SET"), { first: "freeze_not_done", queued: ["committed", "committed", "committed"], deployed: 3, again: 2 });
    await clean();
    const inApprove = "IF EXISTS (SELECT FROM alm.freezes WHERE key = k AND version IS NULL) THEN PERFORM alm.refuse('freeze_pending'); END IF;";
    check("G8k", "CONTROL: an approval looks for a pending freeze before it waits for the row. A freeze becomes pending while an approval waits", await without(APPROVE, inApprove, "", approvalWaits, "BEGIN\n    SELECT version, approved_version INTO v"), [2, { version: 2, release: "r2", frozen: false }]);
    await clean();
    const time = "t := alm.trusted_now();\n  IF alm.may_have_expired(t, m.issued, m.expires) THEN PERFORM alm.refuse('expired'); END IF;";
    const source: string = (await w.admin.query("SELECT pg_get_functiondef('alm.guard()'::regprocedure) AS d")).rows[0].d;
    if (!source.includes(time)) throw new Error("the guard has no such rule");
    await w.admin.query(source.replace(time, "").replace("IF m.needs_approval THEN", () => `${time}\n  IF m.needs_approval THEN`));
    try {
      check("G8k", "CONTROL: the time is checked before the wait. The grant expires while its write waits for the approval", await expiresWhileWaiting(), "INSERT");
    } finally {
      await w.admin.query(source);
    }
  });
});

export const approvalTests = () => describe("G8 approval", () => {
  for (const [what, [id, run, expected]] of Object.entries(scenarios)) {
    it(what, async () => check(id, what, await run(), expected));
  }

  it("compares the release in every form of write", async () => {
    check("G8b", "Before: r1 is deployed", await deploy(approved(), "INSERT INTO deployments (tag, release) VALUES ('t', 'r1')"), "committed");
    for (const sql of [
      "INSERT INTO deployments (release) VALUES (NULL)",
      "INSERT INTO deployments (release) VALUES ('r1'), ('r2')",
      "INSERT INTO deployments (release) VALUES ('r1 ')",
      "UPDATE deployments SET release = 'r2'",
      "INSERT INTO deployments (tag, release) VALUES ('t', 'r1') ON CONFLICT (tag) DO UPDATE SET release = 'r2'",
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

  it("lets an agent change and fill in only what a person listed", async () => {
    check("G8l", "Listed columns: filled in, and then changed", [await deploy(approved(), "INSERT INTO deployments (release, note, tag) VALUES ('r1', 'a', 't')"), await deploy(approved(), "UPDATE deployments SET note = 'b'"), await deploy(approved(), "UPDATE deployments SET seq = seq, tag = tag")], ["committed", "committed", "committed"]);
    for (const set of ["seq = seq + 1", "tag = 'u'", "tag = NULL", "note = 'c', tag = 'u'"]) check("G8l", `UPDATE deployments SET ${set}`, await deploy(approved(), `UPDATE deployments SET ${set}`), "column_not_allowed");
    check("G8l", "Through an upsert, and through MERGE", [await deploy(approved(), "INSERT INTO deployments (tag, release) VALUES ('t', 'r1') ON CONFLICT (tag) DO UPDATE SET seq = 0"), await deploy(approved(), "MERGE INTO deployments d USING (VALUES (1)) s ON true WHEN MATCHED THEN UPDATE SET seq = 0")], ["column_not_allowed", "column_not_allowed"]);
    check("G8l", "One row for each service: the release, and nothing else", [await deploy(approved(), "UPDATE services SET release = 'r1'"), await services()], ["committed", ["api: r1"]]);
    check("G8l", "With the right privileges, PostgreSQL refuses a chosen number, and a new service", [await deploy(approved(), "INSERT INTO deployments (seq, release) VALUES (9000000000, 'r1')"), await deploy(approved(), "INSERT INTO services VALUES ('b', 'r1')")], ["permission denied for table deployments", "permission denied for table services"]);
    await w.admin.query("ALTER TABLE deployments ADD COLUMN later int");
    try {
      check("G8l", "A column that was added later is not listed", [await deploy(approved(), "UPDATE deployments SET later = 1"), await deploy(approved())], ["column_not_allowed", "committed"]);
    } finally {
      await w.admin.query("ALTER TABLE deployments DROP COLUMN later");
    }
    const nul = `'{"a": "\\u0000"}'`;
    check("G8l", "A json column with \\u0000 in it, which jsonb cannot hold", [await deploy(approved(), `INSERT INTO deployments (release, detail) VALUES ('r1', ${nul})`), await deploy(approved(), `UPDATE deployments SET note = 'x'`), await deploy(approved(), `UPDATE deployments SET detail = ${nul}`)], ["committed", "committed", "committed"]);
  });

  it("refuses an insert when the login may fill in more than a person listed, however it came by that", async () => {
    await w.admin.query(`CREATE TABLE numbered (seq bigint GENERATED ALWAYS AS IDENTITY, release text); SELECT alm.protect('numbered', 'deploy'); SELECT alm.require_approval('numbered', 'release');
      GRANT SELECT, INSERT (release) ON numbered TO agent_a; CREATE ROLE wide; CREATE ROLE outer_role`);
    const chosen = "INSERT INTO numbered (seq, release) OVERRIDING SYSTEM VALUE VALUES (9000000000, 'r1')";
    const plain = "INSERT INTO numbered (release) VALUES ('r1')";
    check("G8l", "Only the release: a plain insert, one that chooses its number, the setup check", [await deploy(approved(), plain), await deploy(approved(), chosen), await problems()], ["committed", "permission denied for table numbered", []]);
    const column = "table public.numbered: role agent_a may insert into column seq, which is not listed";
    for (const [how, undo, ...found] of [
      ["GRANT INSERT ON numbered TO agent_a", "REVOKE INSERT ON numbered FROM agent_a; GRANT INSERT (release) ON numbered TO agent_a", column],
      ["GRANT INSERT (seq) ON numbered TO agent_a", "REVOKE INSERT (seq) ON numbered FROM agent_a", column],
      ["GRANT INSERT ON numbered TO PUBLIC", "REVOKE INSERT ON numbered FROM PUBLIC", column, column.replace("agent_a", "agent_b")],
      ["GRANT INSERT ON numbered TO wide; GRANT wide TO agent_a", "REVOKE wide FROM agent_a", column],
      ["GRANT wide TO agent_a WITH INHERIT FALSE, SET TRUE", "REVOKE wide FROM agent_a", column],
      ["GRANT wide TO outer_role; GRANT outer_role TO agent_a WITH INHERIT FALSE, SET TRUE", "REVOKE outer_role FROM agent_a", column],
      // It cannot use the role yet, but it can give it to itself.
      ["GRANT wide TO agent_a WITH INHERIT FALSE, SET FALSE, ADMIN TRUE", "REVOKE wide FROM agent_a", column],
      ["GRANT TRIGGER ON numbered TO agent_a", "REVOKE TRIGGER ON numbered FROM agent_a", "table public.numbered: role agent_a may create triggers"],
    ] as const) {
      await w.admin.query(how);
      const actual = [await problems(), await deploy(approved(), plain)];
      await w.admin.query(undo);
      check("G8l", `${how}: the setup check, and even a plain insert`, [...actual, await deploy(approved(), plain)], [found, "insert_not_limited", "committed"]);
    }
    await w.admin.query("DROP TABLE numbered; DELETE FROM alm.protected WHERE relid NOT IN (SELECT oid FROM pg_class); DROP ROLE wide, outer_role");
  });

  it("refuses every write when any agent may set the table's sequence, however it came by that", async () => {
    await w.admin.query("CREATE ROLE wide");
    const [update, found] = ["UPDATE deployments SET note = 'x'", mayBeSet("agent_a")];
    check("G8l", "With USAGE only: the agent cannot set the sequence, an insert, an update, the setup check", [await outcome(() => a.query("SELECT setval('deployments_seq_seq', 1)")), await deploy(approved()), await deploy(approved(), update), await problems()], ["permission denied for sequence deployments_seq_seq", "committed", "committed", []]);
    for (const [how, undo, ...reported] of [
      ["GRANT UPDATE ON deployments_seq_seq TO agent_a", "REVOKE UPDATE ON deployments_seq_seq FROM agent_a", found],
      ["GRANT UPDATE ON deployments_seq_seq TO PUBLIC", "REVOKE UPDATE ON deployments_seq_seq FROM PUBLIC", found, mayBeSet("agent_b")],
      ["GRANT UPDATE ON deployments_seq_seq TO wide; GRANT wide TO agent_b WITH INHERIT FALSE, SET TRUE", "REVOKE wide FROM agent_b; REVOKE UPDATE ON deployments_seq_seq FROM wide", mayBeSet("agent_b")],
      // A sequence of its own, which only a default names. An owner needs no privilege.
      ["CREATE SEQUENCE own; ALTER TABLE deployments ALTER note SET DEFAULT nextval('own')::text; ALTER SEQUENCE own OWNER TO agent_a; REVOKE ALL ON SEQUENCE own FROM agent_a", "ALTER TABLE deployments ALTER note DROP DEFAULT; DROP SEQUENCE own", mayBeSet("agent_a", "own")],
    ] as const) {
      await w.admin.query(how);
      const actual = [await problems(), await deploy(approved()), await deploy(approved(), update)];
      await w.admin.query(undo);
      check("G8l", `${how}: the setup check, an insert, an update, and both afterwards`, [...actual, await deploy(approved()), await deploy(approved(), update)], [reported, "sequence_not_limited", "sequence_not_limited", "committed", "committed"]);
    }
    await w.admin.query("DROP ROLE wide");
  });

  it("KNOWN LIMIT: takes an order that the check cannot see", async () => {
    // Each default looks like the server's own, and the agent decides it.
    await w.admin.query(`CREATE SEQUENCE hidden; GRANT USAGE, UPDATE ON SEQUENCE hidden TO agent_a; CREATE DOMAIN numbered AS bigint DEFAULT nextval('hidden');
      CREATE TABLE unseen (release text, note text, by_name bigint DEFAULT nextval('hidden'::text), by_domain numbered, at timestamp DEFAULT clock_timestamp(), size int GENERATED ALWAYS AS (length(note)) STORED);
      SELECT alm.protect('unseen', 'deploy'); SELECT alm.require_approval('unseen', 'release', '{note}', '{note}'); GRANT SELECT, INSERT (release, note), UPDATE ON unseen TO agent_a`);
    try {
      const insertLater = "SELECT setval('hidden', 1000); SET LOCAL TimeZone = 'Etc/GMT-14'; INSERT INTO unseen (release, note) VALUES ('r1', 'long')";
      check("G8l", "KNOWN LIMIT: a sequence named by a text value or in a domain, a timestamp without time zone, a column generated from a listed one: the setup check, and the insert", [await problems(), await deploy(approved(), insertLater)], [[], "committed"]);
      const row = (await w.admin.query("SELECT by_name::int, by_domain::int, at > clock_timestamp() AT TIME ZONE 'UTC' + interval '13 hours' AS ahead, size FROM unseen")).rows[0];
      check("G8l", "KNOWN LIMIT: the agent chose the numbers, moved the time by 14 hours, and chose the size", { ...row, by_name: row.by_name > 1000, by_domain: row.by_domain > 1000 }, { by_name: true, by_domain: true, ahead: true, size: 4 });
      check("G8l", "An update that changes the generated column too is refused", await deploy(approved(), "UPDATE unseen SET note = 'longer'"), "column_not_allowed");
    } finally {
      await w.admin.query("DROP TABLE unseen; DELETE FROM alm.protected WHERE relid NOT IN (SELECT oid FROM pg_class); DROP DOMAIN numbered; DROP SEQUENCE hidden");
    }
  });

  it("KNOWN LIMIT: goes by a column's name, so a new column with an old name is allowed", async () => {
    await deploy(approved());
    await w.admin.query("ALTER TABLE deployments ADD COLUMN extra text; SELECT alm.require_approval('deployments', 'release', '{note,detail,extra}', '{note,tag,detail}'); ALTER TABLE deployments DROP COLUMN extra; ALTER TABLE deployments ADD COLUMN extra int");
    try {
      check("G8l", "KNOWN LIMIT: the listed column is dropped, and another one gets its name: the setup check, and an update of the new one", [await problems(), await deploy(approved(), "UPDATE deployments SET extra = 1")], [[], "committed"]);
    } finally {
      await w.admin.query("ALTER TABLE deployments DROP COLUMN extra");
      await requireAgain();
    }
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
    check("G8f", "A repeated freeze says so when it was lifted, and not before", [[...notices], await approve("r1", 3, ["f1", "f2"]), await freeze("f1"), notices], [[], 4, 2, ["ALM freeze f1 was lifted: nothing is frozen now"]]);
    await freeze("f3");
    check("G8f", "Someone who has seen only f1 cannot lift f3", [await approve("r1", 2, ["f1"]), await approval()], ["approval_changed", { version: 5, release: "r1", frozen: true }]);
  });

  it("keeps the key closed when the resource is opened again while a freeze is pending", async () => {
    await cutShort("f1");
    await w.reopen();
    check("G8m", "Reopened: a grant with the new epoch, the freeze again, and an approval that has seen it", [await enter(a, approved()), await freeze("f1"), await approve("r1", 2, ["f1"]), await deploy(approved({ approvalVersion: 3 }))], ["freeze_pending", 2, 3, "committed"]);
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
      ["UPDATE alm.protected SET may_change = '{seq}'", "permission denied for table protected"],
      ["SELECT alm.in_the_way('deploy')", "permission denied for function in_the_way"],
      ["SELECT * FROM alm.may_set('deployments'::regclass)", "permission denied for function may_set"],
      ["SELECT alm.sequences('deployments'::regclass)", "permission denied for function sequences"],
      ["SELECT alm.too_wide('deployments'::regclass, 'agent_a')", "permission denied for function too_wide"],
      ["SELECT alm.holder('deploy')", "permission denied for function holder"],
      ["DROP TRIGGER alm_release ON deployments", "must be owner of relation deployments"],
      ["ALTER TABLE deployments DISABLE TRIGGER alm_release", "must be owner of table deployments"],
      ["ALTER TABLE deployments RENAME release TO other", "must be owner of table deployments"],
    ]) check("G8h", `As the agent: ${sql}`, await outcome(async () => (await a.query(sql)).command), expected);
    check("G8h", "The approval afterwards", await approval(), { version: 1, release: "r1", frozen: false });
  });
});

export const markingTests = () => describe("G8 marking a key as needing approval", () => {
  it("reports what would leave an approval unchecked, and refuses writes meanwhile where it can", async () => {
    check("G8i", "This setup, approved and then frozen: neither is a problem", [await problems(), await freeze("f1"), await problems()], [[], 2, []]);
    await clean();
    const unchecked = "key deploy needs approval, but table public.deployments does not check the release";
    const cases: [string, string, string, string[]][] = [
      ["ALTER TABLE deployments DISABLE TRIGGER alm_release", "ALTER TABLE deployments ENABLE ALWAYS TRIGGER alm_release", "release_not_checked", [unchecked]],
      ["ALTER TABLE deployments ENABLE TRIGGER alm_release", "ALTER TABLE deployments ENABLE ALWAYS TRIGGER alm_release", "release_not_checked", [unchecked]],
      ["DELETE FROM alm.approvals", "INSERT INTO alm.approvals VALUES ('deploy', 1, 'r1', false, 1)", "not_approved", ["key deploy needs approval, but its row in alm.approvals is gone"]],
      ["ALTER TABLE deployments RENAME release TO other", "ALTER TABLE deployments RENAME other TO release", "release_not_checked", [unchecked, "table public.deployments: role agent_a may insert into column other, which is not listed"]],
      ["ALTER SEQUENCE deployments_seq_seq CYCLE", "ALTER SEQUENCE deployments_seq_seq NO CYCLE", "committed", ["table public.deployments: sequence public.deployments_seq_seq has CYCLE, so a later row can get a lower number"]],
      ["ALTER SEQUENCE deployments_seq_seq CACHE 20", "ALTER SEQUENCE deployments_seq_seq CACHE 1", "committed", ["table public.deployments: sequence public.deployments_seq_seq has CACHE 20, so a later row can get a lower number"]],
      // The one that cannot be refused: without the mark on the key, nothing says that an approval is needed.
      ["UPDATE alm.marks SET needs_approval = false WHERE key = 'deploy'", "UPDATE alm.marks SET needs_approval = true WHERE key = 'deploy'", "committed", ["key deploy has an approval that nothing checks"]],
    ];
    for (const [breakIt, mendIt, result, found] of cases) {
      await w.admin.query(breakIt);
      const actual = [await problems(), await deploy(approved(), breakIt.includes("RENAME") ? insert("r1").replace("release", "other") : insert("r1"))];
      await w.admin.query(mendIt);
      check("G8i", `${breakIt}: the setup check, and a write`, actual, [found, result]);
    }
  });

  it("refuses writes to another table under the key until that one says where its release is", async () => {
    await w.admin.query(`CREATE SEQUENCE shared; CREATE TABLE extra (release text, id int DEFAULT nextval('shared')); INSERT INTO extra VALUES ('r0');
      GRANT SELECT, INSERT (release), UPDATE ON extra TO agent_a; GRANT USAGE ON shared TO agent_a; SELECT alm.protect('extra', 'deploy')`);
    const sql = "INSERT INTO extra (release) VALUES ('r1')";
    check("G8i", "Protected later under the same key: the setup check, and a write", [await problems(), await deploy(approved(), sql)], [["key deploy needs approval, but table public.extra does not check the release", "table public.extra: role agent_a may insert into column release, which is not listed"], "release_not_checked"]);
    check("G8i", "CONTROL: without the rule that the guard looks for the release check", await without(GUARD, "IF NOT alm.checks_release(TG_RELID) THEN", "IF false THEN", () => deploy(approved(), "UPDATE extra SET release = 'r2'")), "committed");
    const require = (table: string, column: string) => outcome(async () => (await w.admin.query("SELECT alm.require_approval($1::text::regclass, $2)", [table, column])).command);
    check("G8i", "A column that is not text, one that does not exist, and a table that is not protected", [await require("extra", "id"), await require("extra", "nothing"), await require("test_clock", "t")], ["the release must be in a column of type text", "the release must be in a column of type text", "only a protected table can need approval"]);
    check("G8i", "A list with a column that does not exist", await outcome(() => w.admin.query("SELECT alm.require_approval('extra', 'release', '{nothing}')")), "the table has no column nothing");
    check("G8i", "The approval and its version stay", [await require("extra", "release"), await approval(), await problems()], ["SELECT", { version: 1, release: "r1", frozen: false }, []]);
    check("G8i", "Now it takes the approved release and no other", [await deploy(approved(), sql), await deploy(approved(), "INSERT INTO extra (release) VALUES ('r2')")], ["committed", "wrong_release_written"]);
    await w.admin.query("GRANT UPDATE ON shared TO agent_a");
    check("G8l", "A sequence that only a default uses, and that the agent may set: the setup check, and a write", [await problems(), await deploy(approved(), sql)], [[mayBeSet("agent_a", "shared", "extra")], "sequence_not_limited"]);
    await w.admin.query("DROP TABLE extra; DELETE FROM alm.protected WHERE relid NOT IN (SELECT oid FROM pg_class); DROP SEQUENCE shared");
  });

  it("finds the session that has entered while a person changes the set-up, except in one case", async () => {
    const other = await w.server.connect();
    const pid = await pidOf(a);
    const found = async () => (await w.admin.query("SELECT victim = $1 AS it FROM alm.holder('deploy')", [pid])).rows[0].it as boolean | null;
    const during = async (sql: string) => {
      await a.query("BEGIN");
      await a.query("SELECT alm.enter($1)", [approved()]);
      const changing = other.query(sql);
      await blockedBy(w, await pidOfWaiting(), pid);
      const result = await found();
      await a.query("ROLLBACK");
      await changing;
      return result;
    };
    await w.admin.query("CREATE TABLE another (release text)");
    try {
      check("G8e", "The agent has entered, and then a person calls alm.require_approval, or alm.protect for another table. Each waits, and the session is found", [await during("SELECT alm.require_approval('services', 'release')"), await during("BEGIN; SELECT alm.protect('another', 'deploy'); ROLLBACK")], [true, true]);
      await other.query("BEGIN; SELECT alm.protect('another', 'deploy')");
      await a.query("BEGIN");
      await a.query("SELECT alm.enter($1)", [approved()]);
      check("G8e", "KNOWN LIMIT: alm.protect comes first, and the agent enters before that is committed. The session is not found", await found(), null);
      await a.query("ROLLBACK");
      await other.query("ROLLBACK");
    } finally {
      await other.end();
      await w.admin.query("DROP TABLE another");
    }
  });

  it("keeps a freeze that was declared before anything was approved", async () => {
    await w.admin.query("UPDATE alm.approvals SET version = 0, release = NULL");
    check("G8a", "Frozen before the first approval, which has not seen it", [await freeze("f1"), await approve("r1", 0), await deploy(approved())], [1, "approval_changed", "approval_frozen"]);
    check("G8a", "A freeze for a key that has no approval", await outcome(async () => (await person.query("CALL alm.freeze('backfill', 'f1')")).command), "unknown_key");
  });
});

export const crashTests = () => describe("G8 a crash of the server between the two halves of a freeze", () => {
  it("leaves the key closed, and the freeze can be finished", async () => {
    const own = w;
    const crashed = await World.create();
    try {
      w = crashed;
      await w.admin.query(TABLES);
      person = await connectPerson(w);
      a = await w.server.connect("agent_a");
      await person.query("SELECT alm.approve('deploy', 'r1', 0)");
      const other = await w.server.connect();
      await other.query("BEGIN; SELECT 1 FROM alm.approvals FOR UPDATE");
      const cut = freeze("f1");
      await blockedBy(w, await pidOfWaiting(), await pidOf(other));
      await w.server.stop("immediate");
      await cut;
      w.server.start();
      [w.admin, person, a] = [await w.server.connect(), await connectPerson(w), await w.server.connect("agent_a")];
      await w.restartOperator();
      check("G8m", "After the crash: what is pending, the approval, an agent, the freeze again, and the agent again", [await pending(), await approval(), await enter(a, approved()), await freeze("f1"), await deploy(approved())], [["f1"], FREE, "freeze_pending", 2, "approval_frozen"]);
    } finally {
      await crashed.destroy();
      w = own;
      person = await connectPerson(w);
      await w.readEpoch(); // the grants name this server again
    }
  });
});

// A freeze and a deployment meet 300 times. In each round the freeze is sent just before one of the deployment's four steps.
// In half of the rounds the deployment waits there until the freeze has either answered or is waiting for it, so the order that
// matters most is arranged and not hoped for. In the other half, both simply run.
export const raceTests = () => describe("G8 the race", () => {
  const ROUNDS = 300;

  async function race(seed: number) {
    const { int, next } = random(seed);
    const [agentPid, personPid] = [await pidOf(a), await pidOf(person)];
    const landed = async (c: pg.Client, release: string) => (await c.query("SELECT count(*)::int AS n FROM deployments WHERE release = $1", [release])).rows[0].n as number;
    let version = 1;
    let last: string[] = []; // the freeze in force
    let committed = 0;
    let afterTheFreeze = 0;
    const refusals = new Set<unknown>();
    const later = new Set<unknown>();
    for (let round = 0; round < ROUNDS; round++) {
      const release = `s${seed}-${round}`;
      version = Number(await approve(release, version, last));
      const token = approved({ approvalVersion: version, release });
      const steps: [string, string[]?][] = [["BEGIN"], ["SELECT alm.enter($1)", [token]], [insert(release)], ["COMMIT"]];
      const [at, arranged] = [int(0, 3), next() < 0.5];
      let atFreeze = -1; // what had landed once the freeze had answered. Answered means committed
      const freezing = async () => {
        version = Number(await freeze(release));
        last = [release];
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
      if (atFreeze < 0) throw new Error("no freeze was sent in this round");
      if ((await landed(w.admin, release)) > atFreeze) afterTheFreeze++;
      later.add(await deploy(token, insert(release)));
    }
    // The freeze is pending for a moment before it is there, so an agent can meet either.
    const other = [...refusals].filter((r) => r !== "approval_frozen" && r !== "freeze_pending");
    return { afterTheFreeze, both: committed > 0 && committed < ROUNDS, otherRefusals: other, later: [...later], ended: (await ended()).length };
  }

  for (const seed of [1, 2]) {
    it(`lands nothing after the freeze has committed (seed ${seed})`, async () => {
      check("G8d", `${ROUNDS} races of a freeze and a deployment, seed ${seed}: landed after the freeze; both outcomes seen; refused for another reason; the same grant afterwards; sessions ended`, await race(seed), { afterTheFreeze: 0, both: true, otherRefusals: [], later: ["approval_frozen"], ended: 0 });
    }, 60_000);
  }

  it("CONTROL: without the lock on the approval, the same race lets deployments land after the freeze", async () => {
    const { afterTheFreeze } = await without(GUARD, " FOR SHARE", "", () => race(1));
    check("G8d", `CONTROL: the approval is read without a lock, ${ROUNDS} races, seed 1: ${afterTheFreeze} landed after the freeze. The race must catch this`, { caught: afterTheFreeze > 0 }, { caught: true });
  }, 60_000);
});
