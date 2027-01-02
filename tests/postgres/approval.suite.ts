import type pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, it } from "vitest";
import type { Grant } from "../../examples/postgres-enforcement/grant";
import { blockedBy, check, enter, grant, LIFE, outcome, pidOf, Server, sessionGone, T0, until, World, write } from "./harness";
import { random } from "./random";

// G8 approval (docs/guarantees.md): a key that needs approval takes only the approved release, and nothing after a freeze.
//
// The tests play ALM: they make up the versions, and tell the database what a person would copy from ALM (`tell`, `note`). No number
// comes from the database.
//
// Each scenario runs twice. Once as it is, and once more with one rule taken out of the database: then it must end wrongly in
// the way that rule prevents. So every rule has a test that notices when it is gone. approval.test.ts and approval-controls.test.ts
// run one half each, approval-races.test.ts the races and the crash, and approval-orders.test.ts everything at once: side by side, and each
// with a server of its own.

let w: World;
let a: pg.Client;
let person: pg.Client;
let notices: string[] = [];
let ids: string[] = []; // of every freeze that was answered
/** One row for each deployment, where the highest number is the newest, and one row for each service. `web` is under a key of its own. */
const TABLES = `CREATE TABLE deployments (seq bigserial PRIMARY KEY, release text, note text, tag text UNIQUE, detail json); CREATE TABLE services (service text PRIMARY KEY, release text);
  GRANT SELECT, INSERT (release, note, tag, detail), UPDATE, DELETE, TRUNCATE ON deployments TO agent_a; GRANT USAGE ON deployments_seq_seq TO agent_a; GRANT SELECT, UPDATE ON services TO agent_a;
  SELECT alm.protect('deployments', 'deploy'); SELECT alm.require_approval('deployments', 'release', '{note,detail}', '{note,tag,detail}');
  SELECT alm.protect('services', 'deploy'); SELECT alm.require_approval('services', 'release');
  CREATE TABLE web (release text); SELECT alm.protect('web', 'web'); SELECT alm.require_approval('web', 'release');
  CREATE ROLE maintainer LOGIN; GRANT USAGE ON SCHEMA alm TO maintainer; GRANT SELECT, UPDATE ON alm.marks, alm.approvals, deployments TO maintainer; GRANT EXECUTE ON FUNCTION alm.waive_approval(text, bigint), alm.refuse(text) TO maintainer`;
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
  await w.admin.query(`DELETE FROM alm.freezes; DELETE FROM alm.approval_seen; INSERT INTO alm.approval_seen VALUES ('deploy', 1);
    UPDATE alm.approvals SET version = 1, release = 'r1', open_freezes = '{}', remade = false WHERE key = 'deploy'; UPDATE alm.approvals SET version = 0, release = NULL, open_freezes = '{}', remade = false WHERE key = 'web';
    ALTER TABLE deployments DISABLE TRIGGER alm_guard; DELETE FROM deployments; ALTER TABLE deployments ENABLE ALWAYS TRIGGER alm_guard;
    ALTER TABLE services DISABLE TRIGGER ALL; DELETE FROM services; INSERT INTO services VALUES ('api', 'r0'); ALTER TABLE services ENABLE ALWAYS TRIGGER alm_guard; ALTER TABLE services ENABLE ALWAYS TRIGGER alm_release`);
  [notices, ids] = [[], []];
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
/** Freezes here. "frozen" stands for the id, which is another one each time. */
const freeze = (name: string, c = person, why = "errors rise", key = "deploy") => outcome(async () => {
  const id: string = (await c.query("CALL alm.freeze($1, $2, $3)", [key, name, why])).rows[0].answer;
  ids.push(id);
  return /^[0-9a-f-]{36}$/.test(id) ? "frozen" : id;
});
/** What a person copies from ALM: the version, the release that is approved (or null), and the freezes that are open there. */
const tell = (version: number | null, release: string | null, open: (number | null)[] | null = [], key = "deploy", c = person) => outcome(async () => Number((await c.query("SELECT alm.apply($1, $2, $3, $4) AS v", [key, version, release, open])).rows[0].v));
/** The number that ALM gave to a freeze that was made here. */
const note = (name: string, number: number | null, c = person) => outcome(async () => (await c.query("SELECT alm.note_freeze('deploy', $1, $2) AS r", [name, number])).rows[0].r as string);
const waive = (version: number | null, c = person) => outcome(async () => (await c.query("SELECT alm.waive_approval('deploy', $1)", [version]), "waived"));
/** `frozen`: by ALM's state, or by a freeze that was made here and is not over. */
const approval = async () => (await w.admin.query(`SELECT version::int, release, open_freezes <> '{}' OR EXISTS (SELECT FROM alm.freezes f WHERE f.key = a.key AND finished IS NOT NULL AND NOT alm.is_over(f)) AS frozen
  FROM alm.approvals a WHERE key = 'deploy'`)).rows[0];
const USED = (name: string) => `freeze_name_used: ${name} was lifted, and nothing is frozen by this call. Use a new name`;
const IN_USE = (name: string, state = "open") => `freeze_name_in_use: ${name} is ${state} with another reason, so the key is frozen already. Use a new name to add this freeze`;
const TOO_OLD = (began: number) => `number_too_old: the database had version ${began} when this freeze began`;
const deployed = async (): Promise<string[]> => (await w.admin.query("SELECT release FROM deployments ORDER BY seq")).rows.map((r) => r.release);
const services = async () => (await w.admin.query("SELECT service, release FROM services ORDER BY 1")).rows.map((r) => `${r.service}: ${r.release}`);
const pending = async (): Promise<string[]> => (await w.admin.query("SELECT request FROM alm.freezes WHERE finished IS NULL ORDER BY 1")).rows.map((r) => r.request);
const problems = async () => (await w.admin.query("SELECT problem FROM alm.check_setup() ORDER BY 1")).rows.map((r) => r.problem);
const sessionsEnded = async () => (await w.admin.query("SELECT role_name, ended_by, reason FROM alm.ended_sessions ORDER BY id")).rows;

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
  return { answeredBeforeTheCommit: early, commit, freeze: await freezing, deployed: await deployed(), ended: await sessionsEnded() };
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
    if (answer === "frozen") await sessionGone(w, pid);
    return { freeze: answer, approval: await approval(), deployed: await deployed(), ended: await sessionsEnded() };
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
  const left = { first, agent: agent === "ROLLBACK" ? "still there" : "ended", ended: (await sessionsEnded()).length, approval: await approval(), pending: await pending() };
  return { ...left, again: await freeze("f1") };
}

/** A person has the key's mark, a lock on the table and the approval, as an agent that writes would. A person is never ended. */
async function freezeMeetsMaintenance() {
  const other = await w.server.connect("maintainer"); // not a superuser, whom PostgreSQL would protect anyway
  await other.query("BEGIN; UPDATE alm.marks SET generation = generation WHERE key = 'deploy'; LOCK TABLE deployments IN ROW EXCLUSIVE MODE; SELECT 1 FROM alm.approvals WHERE key = 'deploy' FOR SHARE");
  const first = await freeze("f1");
  const person = await outcome(async () => (await other.query("ROLLBACK")).command);
  await other.end().catch(() => {});
  return { first, person: person === "ROLLBACK" ? "still there" : "ended", ended: (await sessionsEnded()).length, again: await freeze("f1") };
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
    const left = { first, ended: (await sessionsEnded()).length, pending: await pending() };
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
  // A newer approval from ALM may arrive meanwhile. It opens nothing.
  const closed = [await enter(a, approved()), await deploy(approved()), await note("f1", 2), await tell(3, "r1"), await deploy(approved({ approvalVersion: 3 })), await problems()];
  const repeated = await freeze("f1");
  const then = [await enter(a, approved({ approvalVersion: 3 })), await deploy(approved({ approvalVersion: 3 })), await note("f1", 4), await tell(5, "r1"), await deploy(approved({ approvalVersion: 5 })), await problems()];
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
  return { answer, notRefused: queued, deployed: await deployed(), ended: (await sessionsEnded()).length };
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

/** Two people freeze here. ALM hears of one of them, and somebody approves there. */
async function twoPeople() {
  const frozen = [await freeze("A"), await freeze("B")];
  const now = approved({ approvalVersion: 4 });
  const onlyA = [await note("A", 2), await tell(4, "r1"), await approval(), await deploy(now)];
  return { frozen, onlyA, both: [await note("B", 3), await deploy(now)] };
}

/** A's freeze is cut short, and B's call finishes it. A knows that it failed, and B nothing of it. */
async function finishedByAnother() {
  await cutShort("A");
  const B = [await freeze("B"), await pending(), await note("B", 2), await tell(3, "r1"), await approval()];
  return { B, A: [await freeze("A"), await note("A", 4), await tell(5, "r1"), await deploy(approved({ approvalVersion: 5 }))] };
}

/** The number after the one that the database has is ALM's to give, also while a freeze is open here. */
const sameNumber = async () => [await freeze("A"), await tell(2, "r2"), await approval()];

/** The name of a freeze that was lifted, and names that are no freeze of this key. */
async function otherNames() {
  await freeze("A");
  const lifted = [await note("A", 2), await tell(3, "r1"), (await approval()).frozen];
  await freeze("elsewhere", person, "errors rise", "web");
  return { lifted, again: await freeze("A"), then: await approval(), note: [await note("elsewhere", 4), await note("x y", 4)] };
}

/** The number comes before the state that lifts the freeze, or after it. */
async function inEitherOrder(first: "number" | "state") {
  await freeze("A");
  const now = approved({ approvalVersion: 3 });
  const steps = [() => note("A", 2), () => tell(3, "r1")];
  if (first === "state") steps.reverse();
  return [await steps[0](), await deploy(now), await steps[1](), await deploy(now)];
}

/** Each number belongs to another freeze, or is from before this one. */
async function wrongNumbers() {
  await tell(5, "r1");
  await freeze("A");
  await freeze("B");
  const refused = [await note("A", 4), await note("A", 5), await note("A", null)];
  const others = [await note("A", 7), await tell(9, "r1"), await note("B", 7)];
  return { refused, others, write: await deploy(approved({ approvalVersion: 9 })) };
}
/** ALM gave 2 to A and 3 to B, and 4 lifts both. A person types 3 for A. Or: ALM gave 2 to A, and a person types 5120. */
async function correctsNumber(mistake: 3 | 5120) {
  const [twoOfThem, now] = [mistake === 3, approved({ approvalVersion: 4 })];
  await freeze("A");
  if (twoOfThem) await freeze("B");
  const wrong = [await note("A", mistake), ...(twoOfThem ? [await note("B", 3)] : []), await tell(4, "r1"), await deploy(now)];
  return { wrong, right: [await note("A", 2), ...(twoOfThem ? [await deploy(now), await note("B", 3)] : []), await deploy(now)] };
}
/** ALM gave 2 to A and 3 to B, and a person notes them the other way round. ALM's approval lifts both, so nothing has to be corrected. */
async function swapped() {
  await freeze("A");
  await freeze("B");
  return [await note("A", 3), await note("B", 2), await deploy(approved()), await tell(4, "r1"), await deploy(approved({ approvalVersion: 4 })), await freeze("A"), await freeze("B")];
}
/** A freeze was lifted, and then a higher number is noted for it. */
async function numberAfterTheEnd() {
  await freeze("A");
  return [await note("A", 2), await tell(3, "r1"), await note("A", 4), await deploy(approved({ approvalVersion: 3 })), await freeze("A")];
}
/** A freeze is lifted. Then the key is frozen in ALM, and its author repeats the first request. */
async function repeatDuringAnother(first: "number" | "state") {
  await freeze("A");
  const lifted = first === "number" ? [await note("A", 2), await tell(3, "r1")] : [await tell(3, "r1"), await note("A", 2)];
  return [...lifted, await tell(4, null, [4]), await freeze("A")];
}
/** In ALM, another freeze joins the entry of this one, which then goes by the later number. Nobody has lifted either. */
async function joined() {
  await freeze("A");
  const open = [await note("A", 2), await tell(4, null, [4]), await freeze("A"), await deploy(approved({ approvalVersion: 4 }))];
  return { open, lifted: [await tell(5, "r1"), await deploy(approved({ approvalVersion: 5 })), await freeze("A")] };
}

/** One name for freezes of two keys, and once more after the database was put back to before the first. Each is another freeze for ALM. */
async function sameNameElsewhere() {
  const keys = [await freeze("n"), await freeze("n", person, "errors rise", "web")];
  await w.admin.query("DELETE FROM alm.freezes WHERE key = 'deploy'"); // what putting it back does
  keys.push(await freeze("n"));
  return [keys, new Set(ids).size];
}
/** The same name with another reason, while the freeze is open, while it is pending, and after it was lifted. */
async function otherReason() {
  await freeze("A");
  const open = await freeze("A", person, "disk full");
  await cutShort("B");
  const pendingOne = [await freeze("B", person, "disk full"), await pending(), await freeze("B")];
  await note("A", 2);
  await note("B", 3);
  await tell(4, "r1");
  return { open, pendingOne, lifted: await freeze("A", person, "disk full") };
}
/** Two people use the same new name for different freezes at the same moment, 20 times. */
async function newNameAtOnce() {
  const other = await w.server.connect();
  const answers = new Set<string>();
  for (let i = 0; i < 20; i++) answers.add((await Promise.all([freeze(`n${i}`), freeze(`n${i}`, other, "disk full")])).map((x) => String(x).split(":")[0]).sort().join(" and "));
  await other.end();
  return { answers: [...answers], recorded: (await w.admin.query("SELECT count(*)::int AS n FROM alm.freezes")).rows[0].n };
}

/** An old state arrives after a newer one. */
const oldNews = async () => [await tell(3, "r2"), await tell(2, "r1"), await approval(), await deploy(approved({ approvalVersion: 2 }))];
const oldNewsAfterFreeze = async () => [await tell(2, null, [2]), await tell(1, "r1"), await deploy(approved())];
/** The same version again, with the same content and with another one. */
async function sameVersion() {
  const same = [await tell(2, "r2"), await tell(2, "r2"), await tell(5, null, [4, 5]), await tell(5, null, [5, 4, 4])];
  return { same, other: [await tell(5, null, [5]), await tell(5, null), await tell(5, "r1")], approval: await approval() };
}
/** States that ALM never gives. A list that is missing would lift the freeze if it passed for an empty one. */
async function malformed() {
  await tell(2, null, [2]);
  const said = [await tell(3, null, null), await tell(3, null, [2, null]), await tell(3, "r1", [2]), await tell(3, null, [4]), await tell(null, "r1")];
  return { said, approval: await approval() };
}

/** Two grants in one transaction: one that lasts long, and then a shorter one. The write comes after the shorter one has ended. */
async function shorterGrant(key: "deploy" | "backfill", first: Partial<Grant> = {}, second: Partial<Grant> = {}) {
  if (key === "deploy") await tell(2, "r1");
  await a.query("BEGIN");
  await a.query("SELECT alm.enter($1)", [grant("a", 1, { key, ...first })]);
  await a.query("SELECT alm.enter($1)", [grant("a", 1, { key, life: 40_000, ...second })]);
  await w.pass(T0 + 55_000, T0);
  const result = await outcome(async () => (await a.query(key === "deploy" ? insert("r1") : "UPDATE accounts SET v = 'x'")).command);
  await a.query("ROLLBACK");
  return result;
}
const V = (approvalVersion: number): Partial<Grant> => ({ approvalVersion, release: "r1" });

/** The mark on the key is cleared, or the approval row is lost, while a freeze is pending. The first way out is not enough then. */
async function stuckClosed(sql: string) {
  await cutShort("f1");
  await w.admin.query(sql);
  try {
    const closed = [await problems(), await enter(a, approved()), await freeze("f1")];
    await requireAgain();
    return { closed, reported: await problems(), f1: await freeze("f1"), approval: await approval(), then: await problems() };
  } finally {
    await requireAgain();
  }
}
const requireAgain = () => w.admin.query("SELECT alm.require_approval('deployments', 'release', '{note,detail}', '{note,tag,detail}')");
/** After the check was switched off: on again for both tables. */
const requireAll = async () => (await requireAgain(), await w.admin.query("SELECT alm.require_approval('services', 'release')"));
const loseRow = async () => (await w.admin.query("DELETE FROM alm.approvals WHERE key = 'deploy'"), await requireAgain());

/** The approval row is lost and made again while the key is frozen. Old news arrives, then the last, and then an approval. */
async function rowMadeAgain() {
  await tell(2, "r1");
  await tell(4, null, [4]);
  await loseRow();
  const made = [await approval(), await deploy(approved({ approvalVersion: 4 }))];
  const old = [await tell(2, "r1"), await deploy(approved({ approvalVersion: 2 }))];
  return { made, old, last: [await tell(4, null, [4]), await tell(4, "r1")], next: [await tell(5, "r1"), await deploy(approved({ approvalVersion: 5 }))] };
}
/** The same, but the last that ALM said was an approval. Telling it once more is enough. */
async function rowMadeAgainOpen() {
  await tell(2, "r1");
  await loseRow();
  return [await deploy(approved({ approvalVersion: 2 })), await tell(2, "r1"), await deploy(approved({ approvalVersion: 2 })), await tell(2, "r2")];
}
/** A freeze made here is open in ALM. The row that is made again does not know that, and must not take it for lifted. */
async function rowMadeAgainDuringFreeze() {
  await freeze("A");
  const open = [await note("A", 2), await tell(3, null, [3])];
  await loseRow();
  return [...open, await freeze("A"), (await approval()).frozen];
}

/** A state is stored after a deployment has entered, for the first time for this key. Then the deployment writes, and sits there. */
async function stateWhileEntered() {
  await w.admin.query("DELETE FROM alm.approval_seen");
  const pid = await pidOf(a);
  await a.query("BEGIN");
  await a.query("SELECT alm.enter($1)", [approved({ approvalVersion: 2 })]);
  const told = await tell(2, "r1");
  await a.query(insert("r1"));
  const answer = await freeze("f1");
  if (answer === "frozen") await sessionGone(w, pid);
  else await a.query("ROLLBACK");
  return { told, freeze: answer, ended: (await sessionsEnded()).length, deployed: await deployed() };
}
/** A state is being stored when a deployment that has entered writes: the one has the approval, and the other the key's mark. */
async function stateMeetsWrite() {
  const [agentPid, personPid] = [await pidOf(a), await pidOf(person)];
  await a.query("BEGIN");
  await a.query("SELECT alm.enter($1)", [approved()]);
  await person.query("BEGIN; SELECT 1 FROM alm.approvals WHERE key = 'deploy' FOR UPDATE"); // as alm.apply does first
  const writing = outcome(async () => (await a.query(insert("r1"))).command);
  await blockedBy(w, agentPid, personPid);
  const told = await tell(2, null, [2]);
  await person.query("COMMIT");
  const write = await writing;
  await a.query("ROLLBACK");
  return [told, write];
}
/** The second half of a freeze is being written when a deployment that has entered comes to write. */
async function freezeWhileWriting() {
  const other = await w.server.connect();
  await a.query("BEGIN");
  await a.query("SELECT alm.enter($1)", [approved()]);
  const holder = await pidOf(other);
  await other.query("BEGIN; SELECT 1 FROM alm.approvals WHERE key = 'deploy' FOR UPDATE");
  const writing = outcome(async () => (await a.query(insert("r1"))).command);
  await blockedBy(w, await pidOfWaiting(), holder);
  await other.query("INSERT INTO alm.freezes (key, request, reason, began, at, finished) VALUES ('deploy', 'f1', 'errors rise', 1, alm.clock(), alm.clock()); COMMIT");
  const write = await writing;
  await a.query("ROLLBACK");
  await other.end();
  return write;
}

/** ALM no longer needs an approval for this key, and a person switches the check off here too. */
async function switchesOff() {
  const bare = approved({ approvalVersion: undefined, release: undefined });
  try {
    const off = [await waive(2), await deploy(bare, insert("anything")), await problems(), await freeze("f1")];
    const again = [await waive(2), await waive(3)];
    await requireAll();
    const on = [await problems(), await deploy(approved()), await tell(1, "r1"), await deploy(approved()), await tell(3, "r1"), await deploy(approved({ approvalVersion: 3 }))];
    return { off, again, on };
  } finally {
    await requireAll();
  }
}
async function switchesOffWithOldVersion(rowIsLost: boolean) {
  await tell(5, "r1");
  if (rowIsLost) await w.admin.query("DELETE FROM alm.approvals WHERE key = 'deploy'");
  try {
    return [await waive(4), await waive(5), await waive(null)];
  } finally {
    await requireAll();
  }
}
/** A freeze made here that is pending, that has no number, that ALM recorded after it was unmarked, and that ALM lifted with that. */
async function switchesOffDuringFreeze() {
  try {
    await cutShort("A");
    const refused = [await waive(4), (await freeze("A"), await waive(4)), (await note("A", 5), await waive(4)), await deploy(approved({ approvalVersion: undefined, release: undefined }))];
    await note("A", 2);
    return { refused, then: await waive(4) };
  } finally {
    await requireAll();
  }
}
/** The check is being switched off when a freeze comes, which waits for that. Then there is no approval to freeze any more. */
async function freezeMeetsSwitchingOff() {
  const bare = approved({ approvalVersion: undefined, release: undefined });
  const other = await w.server.connect();
  const [personPid, otherPid] = [await pidOf(person), await pidOf(other)];
  try {
    await other.query("BEGIN");
    const waived = await waive(2, other);
    const freezing = freeze("f1");
    await blockedBy(w, personPid, otherPid);
    await other.query("COMMIT");
    const off = [waived, await freezing, await pending(), await deploy(bare)];
    await requireAll();
    return { off, on: [await freeze("f1"), await deploy(bare)] };
  } finally {
    await other.end();
    await requireAll();
  }
}
/** A person's transaction began before the freeze, and cannot see it. */
async function switchesOffBlindly() {
  const other = await w.server.connect();
  await other.query("BEGIN ISOLATION LEVEL REPEATABLE READ; SELECT 1 FROM alm.approvals");
  await freeze("f1");
  const answer = await waive(2, other);
  await other.query("ROLLBACK");
  await other.end();
  return answer;
}
const notSuperuser = async () => {
  const c = await w.server.connect("maintainer"); // may call it, and is not a superuser
  const answer = await waive(2, c);
  await c.end();
  return answer;
};
/** One person switches the check off while another sets it up again. Both wait behind a deployment. */
async function offAndOnAtOnce() {
  const [off, on] = [await w.server.connect(), await w.server.connect()];
  await off.query("SET deadlock_timeout = '100ms'"); // so that PostgreSQL finds a circle before the wait is over
  const [agentPid, offPid, onPid] = [await pidOf(a), await pidOf(off), await pidOf(on)];
  await a.query("BEGIN");
  await a.query("SELECT alm.enter($1)", [approved()]);
  try {
    const waiving = waive(2, off);
    await blockedBy(w, offPid, agentPid);
    const requiring = outcome(async () => (await on.query("SELECT alm.require_approval('deployments', 'release', '{note,detail}', '{note,tag,detail}')")).command);
    await blockedBy(w, onPid, offPid);
    await a.query("COMMIT");
    return [await waiving, await requiring, await approval()];
  } finally {
    await Promise.all([off.end(), on.end()]);
    await requireAll();
  }
}

/** One person calls alm.require_approval twice in one transaction, with the later table first, while another switches the check off. */
async function twiceInOneTransaction(deadlockTimeout: string) {
  const [off, on] = [await w.server.connect(), await w.server.connect()];
  await on.query(`SET deadlock_timeout = '${deadlockTimeout}'`);
  const [offPid, onPid] = [await pidOf(off), await pidOf(on)];
  try {
    await on.query("BEGIN; SELECT alm.require_approval('services', 'release')");
    const waiving = waive(2, off);
    await blockedBy(w, offPid, onPid);
    const second = await outcome(async () => (await on.query("SELECT alm.require_approval('deployments', 'release', '{note,detail}', '{note,tag,detail}')")).command);
    await on.query("COMMIT");
    return [await waiving, second];
  } finally {
    await Promise.all([off.end(), on.end()]);
    await requireAll();
  }
}

/** Another request comes while two are pending. It finishes them all. */
async function twoPending() {
  await cutShort("f1");
  await cutShort("f2");
  const both = await pending();
  return { both, f3: await freeze("f3"), pending: await pending(), repeated: [await freeze("f1"), await freeze("f2")], different: new Set(ids).size };
}

/** A freeze is open, and its request comes in again while another one is pending. */
async function repeatWhilePending() {
  const first = await freeze("f1");
  await cutShort("f2");
  notices = [];
  const again = await freeze("f1");
  return { first, again, same: new Set(ids).size === 1, notices: [...notices], pending: await pending(), entering: await enter(a, approved()), f2: await freeze("f2") };
}

/** A repeated request waits. Meanwhile the first call finishes it, and someone lifts it. */
async function liftedWhileWaiting() {
  await cutShort("f1");
  const other = await w.server.connect();
  await other.query("BEGIN; SELECT 1 FROM alm.approvals WHERE key = 'deploy' FOR UPDATE");
  const waiting = freeze("f1");
  await blockedBy(w, await pidOfWaiting(), await pidOf(other));
  await other.query("UPDATE alm.freezes SET finished = at, version = 2; UPDATE alm.approvals SET version = 3 WHERE key = 'deploy'; COMMIT");
  const answer = await waiting;
  await other.end();
  return { answer, approval: await approval() };
}

/** The first half of a freeze, as it is committed. */
const FIRST_HALF = "INSERT INTO alm.freezes (key, request, reason, began, at) VALUES ('deploy', 'f1', 'errors rise', 1, alm.clock())";
/** An approval from ALM waits for the row. A freeze becomes pending before it gets it. */
async function approvalWaits() {
  const other = await w.server.connect();
  await other.query("BEGIN; SELECT 1 FROM alm.approvals WHERE key = 'deploy' FOR UPDATE");
  const waiting = tell(2, "r1");
  await blockedBy(w, await pidOfWaiting(), await pidOf(other));
  await w.admin.query(FIRST_HALF);
  await other.query("COMMIT");
  const answer = await waiting;
  await other.end();
  return [answer, await deploy(approved({ approvalVersion: 2 })), await pending()];
}

/** A person's transaction cannot see what was noted or stored after it began. */
async function blindly(what: "state" | "number") {
  await freeze("f1");
  await person.query("BEGIN ISOLATION LEVEL REPEATABLE READ; SELECT 1 FROM alm.approvals");
  const other = await w.server.connect();
  if (what === "state") await note("f1", 2, other);
  else await w.admin.query("INSERT INTO alm.freezes (key, request, reason, began, at, finished, version) VALUES ('deploy', 'f2', 'errors rise', 1, alm.clock(), alm.clock(), 2)");
  const answer = what === "state" ? await tell(3, "r1") : await note("f1", 2);
  await person.query("COMMIT");
  await other.end();
  return [answer, (await w.admin.query("SELECT ended IS NOT NULL AS over FROM alm.freezes WHERE request = 'f1'")).rows[0].over];
}

/** What a person calls for a key, while somebody else holds its approval. */
async function approvalBusy(...calls: (() => Promise<unknown>)[]) {
  const other = await w.server.connect();
  await other.query("BEGIN; SELECT 1 FROM alm.approvals WHERE key = 'deploy' FOR UPDATE");
  const answers = [];
  for (const call of calls) answers.push(await call());
  await other.query("ROLLBACK");
  await other.end();
  return answers;
}
/** An agent has only read the table. Switching the check off changes the table, which waits for it. */
async function switchesOffWhileRead() {
  await a.query("BEGIN; SELECT * FROM deployments");
  const answer = await waive(2);
  await a.query("ROLLBACK");
  return [answer, await problems()];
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
  await tell(2, "r2");
  const now = approved({ approvalVersion: 2, release: "r2" });
  return [await deploy(now, insert("r2")), await deploy(now, "UPDATE deployments SET seq = -1 WHERE release = 'r2'"), (await deployed()).at(-1)];
}
const takesServiceAway = async () => [await deploy(approved(), "UPDATE services SET service = 'gone', release = 'r1' WHERE service = 'api'"), await services()];

/** The agent may insert into every column, and gives its row a number that no later one reaches. */
async function insertsAhead(may: string, mayNot: string, sql = "INSERT INTO deployments (seq, release) VALUES (9000000000, 'r1')") {
  await w.admin.query(may);
  try {
    const first = await deploy(approved(), sql);
    await tell(2, "r2");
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
    await tell(2, "r2");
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
  const answers = await Promise.all(both);
  await Promise.all([other.end(), barrier.end()]);
  return { answers, different: new Set(ids).size, recorded: (await w.admin.query("SELECT count(*)::int AS n FROM alm.freezes")).rows[0].n };
}

/** A freeze was lifted. Its request comes in once more, while an approved deployment is running. */
async function lateRepeat() {
  const first = await freeze("f1");
  await note("f1", 2);
  await tell(3, "r1");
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
const FROZEN = { version: 1, release: "r1", frozen: true };
const scenarios = {
  "The approved release, with the current version": ["G8a", () => deploy(approved()), "committed"],
  "A grant for another release": ["G8a", () => deploy(approved({ release: "r2" })), "wrong_release"],
  "A grant with an old version": ["G8a", async () => [await tell(2, "r1"), await deploy(approved())], [2, "approval_changed"]],
  "A grant with a version this database has not seen": ["G8a", () => deploy(approved({ approvalVersion: 2 })), "approval_changed"],
  "A freeze that was made here": ["G8a", async () => [await freeze("f1"), await deploy(approved())], ["frozen", "approval_frozen"]],
  "A freeze that ALM told, and a grant that names its version": ["G8a", async () => [await tell(2, null, [2]), await deploy(approved({ approvalVersion: 2 }))], [2, "approval_frozen"]],
  "ALM told that nothing is approved any more": ["G8a", async () => [await tell(2, null), await deploy(approved()), await deploy(approved({ approvalVersion: 2 }))], [2, "not_approved", "not_approved"]],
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
  "A freeze is being finished while a write waits for the approval": ["G8d", freezeWhileWriting, "approval_frozen"],

  "A lifted freeze, and grants that name the versions before it": ["G8g", async () => [await freeze("f1"), await note("f1", 2), await tell(3, "r1"), await deploy(approved()), await deploy(approved({ approvalVersion: 2 })), await deploy(approved({ approvalVersion: 3 }))], ["frozen", "open", 3, "approval_changed", "approval_changed", "committed"]],
  "Two people freeze here, and ALM has heard of only one of them when it approves": ["G8g", twoPeople, { frozen: ["frozen", "frozen"], onlyA: ["open", 4, { version: 4, release: "r1", frozen: true }, "approval_frozen"], both: ["lifted", "committed"] }],
  "A freeze is cut short, another person's freeze finishes it, and only that one is lifted": ["G8g", finishedByAnother, { B: ["frozen", [], "open", 3, { version: 3, release: "r1", frozen: true }], A: ["frozen", "open", 5, "committed"] }],
  "The number of a freeze comes before the state that lifts it": ["G8g", () => inEitherOrder("number"), ["open", "approval_frozen", 3, "committed"]],
  "The number of a freeze comes after the state that lifts it": ["G8g", () => inEitherOrder("state"), [3, "approval_frozen", "lifted", "committed"]],
  "In ALM, a second freeze joins this one": ["G8g", joined, { open: ["open", 4, "frozen", "approval_frozen"], lifted: [5, "committed", USED("A")] }],
  "A key without an approval": ["G8g", async () => [await tell(1, "r1", [], "backfill"), await outcome(() => person.query("SELECT alm.waive_approval('backfill', 1)")), await outcome(() => person.query("SELECT alm.waive_approval('nothing', 1)"))], ["unknown_key", "approval_not_checked", "unknown_key"]],

  "A number that is too low, none, and one that another freeze has": ["G8n", wrongNumbers, { refused: [TOO_OLD(5), TOO_OLD(5), TOO_OLD(5)], others: ["open", 9, "number_of_another_freeze"], write: "approval_frozen" }],
  "One freeze got the number of another, and a person corrects it": ["G8n", () => correctsNumber(3), { wrong: ["open", "number_of_another_freeze", 4, "approval_frozen"], right: ["lifted", "approval_frozen", "lifted", "committed"] }],
  "Two freezes got each other's numbers": ["G8n", swapped, ["open", "open", "approval_frozen", 4, "committed", USED("A"), USED("B")]],
  "A freeze got a number that is far too high, and a person corrects it": ["G8n", () => correctsNumber(5120), { wrong: ["open", 4, "approval_frozen"], right: ["lifted", "committed"] }],
  "A higher number is noted for a freeze that was lifted": ["G8n", numberAfterTheEnd, ["open", 3, "lifted", "committed", USED("A")]],
  "A lifted freeze is asked for again while ALM has another: the number came first": ["G8n", () => repeatDuringAnother("number"), ["open", 3, 4, USED("A")]],
  "A lifted freeze is asked for again while ALM has another: the state came first": ["G8n", () => repeatDuringAnother("state"), [3, "lifted", 4, USED("A")]],

  "An old state arrives after a newer one": ["G8o", oldNews, [3, 3, { version: 3, release: "r2", frozen: false }, "approval_changed"]],
  "An old approval arrives after a freeze": ["G8o", oldNewsAfterFreeze, [2, 2, "approval_frozen"]],
  "The same version again, and with other content": ["G8o", sameVersion, { same: [2, 2, 5, 5], other: ["version_conflict", "version_conflict", "version_conflict"], approval: { version: 5, release: null, frozen: true } }],
  "ALM's next version, while a freeze is open here": ["G8o", sameNumber, ["frozen", 2, { version: 2, release: "r2", frozen: true }]],
  "States that ALM never gives": ["G8o", malformed, { said: ["malformed_state", "malformed_state", "approved_and_frozen", "malformed_state", "malformed_state"], approval: { version: 2, release: null, frozen: true } }],
  "The approval row is lost while the key is frozen, and made again": ["G8o", rowMadeAgain, { made: [{ version: 4, release: null, frozen: false }, "not_approved"], old: [4, "not_approved"], last: [4, "version_conflict"], next: [5, "committed"] }],
  "The approval row is lost while a release is approved, and made again": ["G8o", rowMadeAgainOpen, ["not_approved", 2, "committed", "version_conflict"]],
  "The approval row is lost while a freeze from here is open, and made again": ["G8o", rowMadeAgainDuringFreeze, ["open", 3, "frozen", true]],

  "A grant for another approval that ends sooner": ["G8p", () => shorterGrant("deploy", V(1), V(2)), "expired"],
  "A grant for the same approval that ends sooner": ["G8p", () => shorterGrant("deploy", V(2), V(2)), "INSERT"],
  "A key that needs no approval, and a grant that ends sooner": ["G8p", () => shorterGrant("backfill"), "UPDATE"],

  "The check is switched off, and on again": ["G8q", switchesOff, { off: ["waived", "committed", [], "unknown_key"], again: ["waived", "approval_not_checked"], on: [[], "not_approved", 2, "not_approved", 3, "committed"] }],
  "The check is switched off with a version that is not newer": ["G8q", () => switchesOffWithOldVersion(false), Array(3).fill("version_not_newer: 5 is stored")],
  "The same after the approval row was lost": ["G8q", () => switchesOffWithOldVersion(true), Array(3).fill("version_not_newer: 5 is stored")],
  "The check is switched off during a freeze: pending, without a number, with a later one, with an earlier one": ["G8q", switchesOffDuringFreeze, { refused: ["freeze_open: A", "freeze_open: A", "freeze_open: A", "approval_missing"], then: "waived" }],
  "A freeze comes while the check is being switched off": ["G8q", freezeMeetsSwitchingOff, { off: ["waived", "unknown_key", ["f1"], "freeze_pending"], on: ["frozen", "approval_missing"] }],
  "The check is switched off in a transaction that cannot see a new freeze": ["G8q", switchesOffBlindly, "isolation_not_allowed"],
  "The check is switched off by someone who is not a superuser": ["G8q", notSuperuser, "superuser_only"],
  "The check is switched off while an agent reads the table": ["G8q", switchesOffWhileRead, ["approval_busy", []]],
  "One person switches the check off while another sets it up": ["G8q", offAndOnAtOnce, ["waived", "SELECT", { version: 2, release: null, frozen: false }]],
  "The other sets up both tables in one transaction, and PostgreSQL looks for a deadlock early": ["G8q", () => twiceInOneTransaction("100ms"), ["waived", "deadlock detected"]],
  "The same with PostgreSQL's own setting, where the wait is given up first": ["G8q", () => twiceInOneTransaction("1s"), ["approval_busy", "SELECT"]],

  "A freeze while a deployment finishes": ["G8e", freezeMeetsFinishing, { answeredBeforeTheCommit: false, commit: "COMMIT", freeze: "frozen", deployed: ["r1", "r1"], ended: [] }],
  "A freeze while an agent is stuck in its transaction, without the operator process": ["G8e", freezeMeetsStuck, { freeze: "frozen", approval: FROZEN, deployed: [], ended: [{ role_name: "agent_a", ended_by: "postgres", reason: "approval_frozen" }] }],
  "A state is stored while a deployment has entered, and then a freeze comes": ["G8e", stateWhileEntered, { told: 2, freeze: "frozen", ended: 1, deployed: [] }],
  "A state is stored while a deployment that has entered writes": ["G8e", stateMeetsWrite, [2, "approval_frozen"]],
  "A freeze while a person's open transaction holds the approval and an agent has entered, and again afterwards": ["G8e", () => freezeMeetsPerson("UPDATE", "enters"), { first: "freeze_not_done", agent: "still there", ended: 0, approval: FREE, pending: ["f1"], again: "frozen" }],
  "The same while the agent's write waits for the person too": ["G8e", () => freezeMeetsPerson("UPDATE", "writes"), { first: "freeze_not_done", agent: "still there", ended: 0, approval: FREE, pending: ["f1"], again: "frozen" }],
  "The same while the person shares the approval, and the agent has only entered": ["G8e", () => freezeMeetsPerson("SHARE", "enters"), { first: "freeze_not_done", agent: "still there", ended: 0, approval: FREE, pending: ["f1"], again: "frozen" }],
  "The same while the person and the agent share the approval: the agent is ended, and that stays on record": ["G8e", () => freezeMeetsPerson("SHARE", "writes"), { first: "freeze_not_done", agent: "ended", ended: 1, approval: FREE, pending: ["f1"], again: "frozen" }],
  "The same while the person shares it, and the agent has entered and read the table": ["G8e", () => freezeMeetsPerson("SHARE", "reads"), { first: "freeze_not_done", agent: "still there", ended: 0, approval: FREE, pending: ["f1"], again: "frozen" }],
  "The same while the person shares it, and the agent has entered and written under another key": ["G8e", () => freezeMeetsPerson("SHARE", "writes under another key"), { first: "freeze_not_done", agent: "still there", ended: 0, approval: FREE, pending: ["f1"], again: "frozen" }],
  "KNOWN LIMIT: the same while the person shares it, and the agent has entered and locked the table without writing. It is ended": ["G8e", () => freezeMeetsPerson("SHARE", "locks the table"), { first: "freeze_not_done", agent: "ended", ended: 1, approval: FREE, pending: ["f1"], again: "frozen" }],
  "A freeze while a person's open transaction holds all that a writing agent would": ["G8e", freezeMeetsMaintenance, { first: "freeze_not_done", person: "still there", ended: 0, again: "frozen" }],
  "A freeze whose way is free only during its third wait": ["G8e", thirdWait, { freeze: "frozen", approval: FROZEN, pending: [] }],
  "A freeze whose way is blocked by an ended session that is slow to go": ["G8e", freezeMeetsSlow, { first: "freeze_not_done", ended: 1, pending: ["f1"], again: "frozen", deployed: [] }],
  "A freeze inside a transaction that is still open": ["G8e", inTransaction, { answer: "invalid transaction termination", approval: FREE }],

  "The same freeze from two sessions at once": ["G8f", twoAtOnce, { answers: ["frozen", "frozen"], different: 1, recorded: 1 }],
  "Two people use one new name for different freezes at once, 20 times": ["G8f", newNameAtOnce, { answers: ["freeze_name_in_use and frozen"], recorded: 20 }],
  "One name for freezes of two keys, and again after the database was put back": ["G8f", sameNameElsewhere, [["frozen", "frozen", "frozen"], 3]],
  "One name with another reason: open, pending, and lifted": ["G8f", otherReason, { open: IN_USE("A"), pendingOne: [IN_USE("B", "pending"), ["B"], "frozen"], lifted: USED("A") }],
  "The name of a lifted freeze, and the number of one under another key or of none": ["G8f", otherNames, { lifted: ["open", 3, false], again: USED("A"), then: { version: 3, release: "r1", frozen: false }, note: ["unknown_freeze", "unknown_freeze"] }],
  "The same freeze again after it was lifted, during a deployment": ["G8f", lateRepeat, { first: "frozen", again: USED("f1"), deployment: "committed", approval: { version: 3, release: "r1", frozen: false } }],
  "The same freeze twice, and it is lifted while the second one waits": ["G8f", liftedWhileWaiting, { answer: USED("f1"), approval: { version: 3, release: "r1", frozen: false } }],

  "An update that makes an earlier release the newest": ["G8l", reorders, ["committed", "column_not_allowed", "r2"]],
  "An update that takes a service's row away": ["G8l", takesServiceAway, ["column_not_allowed", ["api: r0"]]],
  "An insert with a number that no later one reaches, by a login that may insert into every column": ["G8l", wideInsert, ["insert_not_limited", "committed", "r2", true]],
  "The same through a role that the login can switch to": ["G8l", wideRole, ["insert_not_limited", "committed", "r2", true]],
  "The same through a trigger that the agent was allowed to create": ["G8l", ownTrigger, ["insert_not_limited", "committed", "r2", true]],
  "Another agent may set the table's sequence": ["G8l", anotherSets, { first: "sequence_not_limited", reported: [mayBeSet("agent_b")], setNow: "permission denied for sequence deployments_seq_seq", second: "committed", newest: "r2" }],
  "A privilege is taken away in a transaction that locks the table, while a statement that uses it is running": ["G8l", () => revokedWhileRunning("with the table locked"), ["insert_not_limited", [], "permission denied for table deployments"]],
  "KNOWN LIMIT: the same without the lock. The running statement still has the privilege, and the guard sees that it is gone": ["G8l", () => revokedWhileRunning("at once"), ["committed", ["r1"], "permission denied for table deployments"]],
  "A freeze that is cut short between its two commits": ["G8m", afterCutShort, { before: FREE, closed: ["freeze_pending", "freeze_pending", "freeze_pending", 3, "freeze_pending", [PENDING]], repeated: "frozen", then: ["entered 1", "approval_frozen", "open", 5, "committed", []] }],
  "Agents wait for the key when a freeze comes that cannot finish": ["G8m", queuedAgents, { first: "freeze_not_done", queued: ["freeze_pending", "freeze_pending", "freeze_pending"], deployed: 0, again: "frozen" }],
  "Agents wait for the key behind one that is stuck when a freeze comes": ["G8m", queuedBehindStuck, { answer: "frozen", notRefused: [], deployed: [], ended: 1 }],
  "An agent had entered before the freeze that was cut short, and writes at once, after 0.9 seconds, and later": ["G8m", enteredBefore, ["INSERT", "INSERT", "freeze_pending"]],
  "The same, and the clock is set back after the freeze began": ["G8m", () => enteredBeforeAndClockSteps("after"), ["INSERT", "INSERT", "freeze_pending"]],
  "The same, and the clock was set back before": ["G8m", () => enteredBeforeAndClockSteps("before"), ["INSERT", "INSERT", "freeze_pending"]],
  "The mark on the key is cleared while a freeze is pending": ["G8m", () => stuckClosed("UPDATE alm.marks SET needs_approval = false WHERE key = 'deploy'"), { closed: [[STUCK, "key deploy has an approval that nothing checks"], "freeze_pending", "approval_not_checked"], reported: [PENDING], f1: "frozen", approval: FROZEN, then: [] }],
  "The approval row is lost while a freeze is pending": ["G8m", () => stuckClosed("DELETE FROM alm.approvals WHERE key = 'deploy'"), { closed: [[STUCK, "key deploy needs approval, but its row in alm.approvals is gone"], "freeze_pending", "unknown_key"], reported: [PENDING], f1: "frozen", approval: { version: 1, release: null, frozen: true }, then: [] }],
  "Two freezes are pending, and a third comes": ["G8m", twoPending, { both: ["f1", "f2"], f3: "frozen", pending: [], repeated: ["frozen", "frozen"], different: 3 }],
  "An open freeze is asked for again while another is pending": ["G8m", repeatWhilePending, { first: "frozen", again: "frozen", same: true, notices: ["ALM freeze f2 is not finished: repeat it"], pending: ["f2"], entering: "freeze_pending", f2: "frozen" }],
  "A freeze becomes pending while an approval from ALM waits": ["G8m", approvalWaits, [2, "freeze_pending", ["f1"]]],
  "A state in a transaction that cannot see a new number": ["G8g", () => blindly("state"), ["isolation_not_allowed", false]],
  "A number in a transaction that cannot see another new one": ["G8g", () => blindly("number"), ["isolation_not_allowed", false]],
  "A state while someone holds the approval": ["G8g", () => approvalBusy(() => tell(2, "r1")), ["approval_busy"]],
  "A number, and switching the check off, while someone holds the approval": ["G8g", () => approvalBusy(() => note("f1", 2), () => waive(2)), ["approval_busy", "approval_busy"]],
  "A freeze, a new one and a repeated one, when nothing checks the approval": ["G8i", switchedOff, ["frozen", "approval_not_checked", "approval_not_checked", FROZEN, []]],
} satisfies Record<string, [string, () => Promise<unknown>, unknown]>;

const GUARD = "alm.guard()";
const FREEZE = "alm.freeze(text,text,text,uuid)";
const APPLY = "alm.apply(text,bigint,text,bigint[])";
const NOTE = "alm.note_freeze(text,text,bigint)";
const WAIVE = "alm.waive_approval(text,bigint)";
const IS_OVER = "alm.is_over(alm.freezes)";
const ENTER = "alm.enter(text)";
const WIDE = "alm.too_wide(oid,name)";
const IN_THE_WAY = "alm.in_the_way(text)";
const REQUIRE = "alm.require_approval(regclass,name,name[],name[])";
const SEEN = "INSERT INTO alm.approval_seen VALUES (k, v) ON CONFLICT (key) DO UPDATE SET version = v;";
const LOCAL_FREEZE = "OR EXISTS (SELECT FROM alm.freezes f WHERE key = m.key AND finished IS NOT NULL AND NOT alm.is_over(f))";
const WRONGLY_ENDED = { first: "freeze_not_done", agent: "ended", ended: 1, approval: FREE, pending: ["f1"], again: "frozen" };
const SET_BY_ANOTHER = { first: "committed", reported: [mayBeSet("agent_b")], setNow: "permission denied for sequence deployments_seq_seq", second: "committed", newest: "r1" };
const ABORTED = "current transaction is aborted, commands ignored until end of transaction block";
/** The old approval opens the key, because the version before the loss is not known any more. */
const FORGOTTEN = (version: number) => ({ made: [{ version, release: null, frozen: false }, "not_approved"], old: [2, "committed"], last: [4, "version_conflict"], next: [5, "committed"] });
/** The rule that is taken out, the function it is in, what is put in its place, the scenario that must notice, and how. */
const controls: [string, string, string | RegExp, string, keyof typeof scenarios, unknown][] = [
  ["missing fields are refused", GUARD, "IF m.grant_approval IS NULL OR m.grant_release IS NULL THEN", "IF false THEN", "A grant with neither, as ALM signs them today", "committed"],
  ["the version is compared", GUARD, "IF m.grant_approval <> a.version::text THEN", "IF false THEN", "A grant with an old version", [2, "committed"]],
  ["the release in the grant is compared", GUARD, "IF m.grant_release <> a.release THEN", "IF false THEN", "A grant for another release", "committed"],
  ["a freeze that was made here is looked at", GUARD, LOCAL_FREEZE, "", "A freeze that was made here", ["frozen", "committed"]],
  ["a freeze in ALM is told apart from nothing being approved", GUARD, "a.open_freezes <> '{}' OR", "", "A freeze that ALM told, and a grant that names its version", [2, "not_approved"]],
  ["something must be approved", GUARD, "IF a.release IS NULL THEN", "IF false THEN", "A key under which nothing is approved yet", "wrong_release_written"],
  ["the written release is compared", "alm.guard_release()", "IS DISTINCT FROM", "IS NULL AND NULL =", "The approved grant, but another release is written", "committed"],
  ["removals are refused", GUARD, "IF TG_OP IN ('DELETE', 'TRUNCATE') THEN", "IF false THEN", "The approved grant, and the newest deployment is deleted", ["committed", "committed"]],

  ["only ALM makes versions", FREEZE, "UPDATE alm.freezes SET finished", "UPDATE alm.approvals SET version = version + 1 WHERE key = k; UPDATE alm.freezes SET finished", "ALM's next version, while a freeze is open here", ["frozen", "version_conflict", { version: 2, release: "r1", frozen: true }]],
  ["an older state changes nothing", APPLY, "IF v < a.version THEN", "IF false THEN", "An old approval arrives after a freeze", [2, 1, "committed"]],
  ["one version has one content", APPLY, "IF approved IS DISTINCT FROM a.release OR list <> a.open_freezes THEN", "IF false THEN", "The same version again, and with other content", { same: [2, 2, 5, 5], other: [5, 5, 5], approval: { version: 5, release: null, frozen: true } }],
  ["a missing list of freezes is refused", APPLY, "still_open IS NULL OR", "", "States that ALM never gives", { said: [3, "malformed_state", "approved_and_frozen", "malformed_state", "malformed_state"], approval: { version: 3, release: null, frozen: false } }],
  ["nothing is approved while a freeze is open", APPLY, "IF approved IS NOT NULL AND list <> '{}' THEN", "IF false THEN", "States that ALM never gives", { said: ["malformed_state", "malformed_state", 3, "malformed_state", "malformed_state"], approval: { version: 3, release: "r1", frozen: true } }],
  ["a state sees what is there now", APPLY, "IF current_setting('transaction_isolation') <> 'read committed' THEN", "IF false THEN", "A state in a transaction that cannot see a new number", [3, false]],
  ["a number sees what is there now", NOTE, "IF current_setting('transaction_isolation') <> 'read committed' THEN", "IF false THEN", "A number in a transaction that cannot see another new one", ['duplicate key value violates unique constraint "freezes_key_version_key"', false]],
  ["a state does not wait for ever", APPLY, /SET lock_timeout TO '900ms'/, "", "A state while someone holds the approval", ["canceling statement due to statement timeout"]],
  ["ALM's version outlives the approval row", APPLY, SEEN, "", "The approval row is lost while the key is frozen, and made again", FORGOTTEN(1)],
  ["a row that is made again starts at ALM's last version", REQUIRE, "coalesce(max(version), 0)", "0", "The approval row is lost while the key is frozen, and made again", FORGOTTEN(0)],
  ["a row that was made again takes the last version once more", APPLY, "AND NOT a.remade", "", "The approval row is lost while a release is approved, and made again", ["not_approved", "version_conflict", "not_approved", "version_conflict"]],
  ["a row that was made again lifts no freeze", IS_OVER, "AND NOT a.remade", "", "The approval row is lost while a freeze from here is open, and made again", ["open", 3, USED("A"), false]],

  ["a freeze is over only after ALM gave it a number", IS_OVER, "a.version > f.version", "a.version > f.began", "Two people freeze here, and ALM has heard of only one of them when it approves", { frozen: ["frozen", "frozen"], onlyA: ["open", 4, { version: 4, release: "r1", frozen: false }, "committed"], both: ["lifted", "committed"] }],
  ["a freeze is over only when no freeze is open in ALM", IS_OVER, "a.open_freezes = '{}'", "f.version <> ALL (a.open_freezes)", "In ALM, a second freeze joins this one", { open: ["open", 4, USED("A"), "approval_frozen"], lifted: [5, "committed", USED("A")] }],
  ["a number is above the version from before the freeze", NOTE, "IF (v > f.began) IS NOT TRUE THEN", "IF false THEN", "A number that is too low, none, and one that another freeze has", { refused: ["lifted", "lifted", "lifted"], others: ["lifted", 9, "number_of_another_freeze"], write: "approval_frozen" }],
  ["a number can be replaced", NOTE, "IF f.finished IS NULL THEN", "IF f.version <> v THEN PERFORM alm.refuse('freeze_has_a_number'); END IF; IF f.finished IS NULL THEN", "A freeze got a number that is far too high, and a person corrects it", { wrong: ["open", 4, "approval_frozen"], right: ["freeze_has_a_number", "approval_frozen"] }],
  ["a number can be replaced", NOTE, "IF f.finished IS NULL THEN", "IF f.version <> v THEN PERFORM alm.refuse('freeze_has_a_number'); END IF; IF f.finished IS NULL THEN", "One freeze got the number of another, and a person corrects it", { wrong: ["open", "number_of_another_freeze", 4, "approval_frozen"], right: ["freeze_has_a_number", "approval_frozen", "number_of_another_freeze", "approval_frozen"] }],
  ["what was lifted stays lifted when its number is replaced", NOTE, "SET version = v WHERE", "SET version = v, ended = NULL WHERE", "A higher number is noted for a freeze that was lifted", ["open", 3, "open", "approval_frozen", "frozen"]],
  ["a state marks the freezes that it lifts", APPLY, "UPDATE alm.freezes f SET ended = alm.clock() WHERE key = k AND ended IS NULL AND alm.is_over(f);", "", "A lifted freeze is asked for again while ALM has another: the number came first", ["open", 3, 4, "frozen"]],
  ["a number marks its freeze when it is lifted already", NOTE, "AND alm.is_over(o)", "AND false", "A lifted freeze is asked for again while ALM has another: the state came first", [3, "open", 4, "frozen"]],

  ["a grant for another approval is no renewal", ENTER, "AND grant_approval IS NOT DISTINCT FROM (g->>'approvalVersion')", "", "A grant for another approval that ends sooner", "INSERT"],
  ["a grant without a version is a renewal of one without", ENTER, "grant_approval IS NOT DISTINCT FROM", "grant_approval =", "A key that needs no approval, and a grant that ends sooner", "expired"],

  ["the check is switched off only with a newer version", WAIVE, "IF (v > coalesce(last, 0)) IS NOT TRUE THEN", "IF false THEN", "The check is switched off with a version that is not newer", ["waived", "approval_not_checked", "approval_not_checked"]],
  ["a version counts also when the approval row is lost", WAIVE, "UNION ALL SELECT version FROM alm.approval_seen WHERE key = k", "", "The same after the approval row was lost", ["waived", "approval_not_checked", "waived"]],
  ["the check stays on during a freeze", WAIVE, "IF names IS NOT NULL THEN", "IF false THEN", "The check is switched off during a freeze: pending, without a number, with a later one, with an earlier one", { refused: ["waived", "waived", "waived", "freeze_pending"], then: "waived" }],
  ["a freeze with a later number keeps the check on", WAIVE, "(version < v) IS NOT TRUE", "version IS NULL", "The check is switched off during a freeze: pending, without a number, with a later one, with an earlier one", { refused: ["freeze_open: A", "freeze_open: A", "waived", "committed"], then: "waived" }],
  ["a freeze that waited looks whether there is still an approval", FREEZE, "IF NOT FOUND THEN PERFORM alm.refuse('unknown_key'); END IF;\n        UPDATE", "UPDATE", "A freeze comes while the check is being switched off", { off: ["waived", "frozen", [], "committed"], on: ["frozen", "approval_missing"] }],
  ["switching the check off sees what is there now", WAIVE, "IF current_setting('transaction_isolation') <> 'read committed' THEN", "IF false THEN", "The check is switched off in a transaction that cannot see a new freeze", "waived"],
  ["only a superuser switches the check off", WAIVE, "IF NOT (SELECT rolsuper", "IF false AND NOT (SELECT rolsuper", "The check is switched off by someone who is not a superuser", "permission denied for table protected"],
  ["the version of switching it off is kept", WAIVE, SEEN, "", "The check is switched off, and on again", { off: ["waived", "committed", [], "unknown_key"], again: ["approval_not_checked", "approval_not_checked"], on: [[], "not_approved", 1, "committed", 3, "committed"] }],
  ["switching it off and on lock the table's record first", WAIVE, "PERFORM 1 FROM alm.protected WHERE key = k ORDER BY relid FOR UPDATE;", "", "One person switches the check off while another sets it up", ["deadlock detected", "SELECT", FREE]],

  ["a name that was lifted is refused", FREEZE, "IF alm.is_over(f) THEN", "IF false THEN", "The name of a lifted freeze, and the number of one under another key or of none", { lifted: ["open", 3, false], again: "frozen", then: { version: 3, release: "r1", frozen: false }, note: ["unknown_freeze", "unknown_freeze"] }],
  ["a name that was lifted is refused, also after a wait", FREEZE, "IF alm.is_over(f) THEN", "IF false THEN", "The same freeze twice, and it is lifted while the second one waits", { answer: "frozen", approval: { version: 3, release: "r1", frozen: false } }],
  ["one name has one reason", FREEZE, "IF f.reason IS DISTINCT FROM why AND NOT alm.is_over(f) THEN", "IF false THEN", "One name with another reason: open, pending, and lifted", { open: "frozen", pendingOne: ["frozen", [], "frozen"], lifted: USED("A") }],
  ["one name has one reason, also at the same moment", FREEZE, "IF f.reason IS DISTINCT FROM why AND NOT alm.is_over(f) THEN", "IF false THEN", "Two people use one new name for different freezes at once, 20 times", { answers: ["frozen and frozen"], recorded: 20 }],
  ["the id is not made from the name", FREEZE, "(key, request, reason, began, at) SELECT k,", "(id, key, request, reason, began, at) SELECT md5(name)::uuid, k,", "One name for freezes of two keys, and again after the database was put back", [["frozen", 'duplicate key value violates unique constraint "freezes_id_key"', "frozen"], 1]],
  ["a repeated freeze disturbs nobody", FREEZE, "IF f.finished IS NULL THEN", "IF true THEN", "The same freeze again after it was lifted, during a deployment", { first: "frozen", again: USED("f1"), deployment: "lost", approval: { version: 3, release: "r1", frozen: false } }],

  ["a freeze waits a third time", FREEZE, "IF attempt = 3 THEN", "IF attempt = 2 THEN", "A freeze whose way is free only during its third wait", { freeze: "freeze_not_done", approval: FREE, pending: ["f1"] }],
  ["a freeze needs no operator process", FREEZE, "greatest(alm.clock(), (SELECT time_mark FROM alm.state))", "alm.trusted_now()", "A freeze while an agent is stuck in its transaction, without the operator process", { freeze: "operator_absent", approval: FREE, deployed: [], ended: [] }],
  ["the time since a freeze began is the trusted one", GUARD, "at < t - ", "at < alm.clock() - ", "The same, and the clock is set back after the freeze began", ["INSERT", "INSERT", "INSERT"]],
  ["a pending freeze is stamped with the later of the clock and the time mark", FREEZE, "greatest(alm.clock(), (SELECT time_mark FROM alm.state))", "alm.clock()", "The same, and the clock was set back before", ["freeze_pending", ABORTED, ABORTED]],
  ["no agent may set the table's sequence", GUARD, "IF EXISTS (SELECT FROM alm.may_set(TG_RELID)) THEN", "IF false THEN", "Another agent may set the table's sequence", SET_BY_ANOTHER],
  ["the agents that do not write count too", GUARD, "alm.may_set(TG_RELID)", "alm.may_set(TG_RELID) WHERE login = session_user", "Another agent may set the table's sequence", SET_BY_ANOTHER],
  ["a freeze commits before it answers", FREEZE, /COMMIT;/g, "", "A freeze inside a transaction that is still open", { answer: "frozen", approval: FREE }],
  ["a freeze ends the session in its way", FREEZE, "IF h.victim IS DISTINCT FROM ended THEN", "IF false THEN", "A freeze while an agent is stuck in its transaction, without the operator process", { freeze: "freeze_not_done", approval: FREE, deployed: [], ended: [] }],
  ["a freeze does not wait for ever", FREEZE, /SET LOCAL lock_timeout = '900ms';/g, "", "A freeze while a person's open transaction holds the approval and an agent has entered, and again afterwards", { first: "canceling statement due to statement timeout", agent: "still there", ended: 0, approval: FREE, pending: ["f1"], again: "frozen" }],
  ["an update may change only the listed columns", "alm.guard_release()", "IF changed THEN", "IF false THEN", "An update that makes an earlier release the newest", ["committed", "committed", "r1"]],
  ["an update may change only the listed columns", "alm.guard_release()", "IF changed THEN", "IF false THEN", "An update that takes a service's row away", ["committed", ["gone: r1"]]],
  ["the guard looks at the privileges of a login that inserts", GUARD, "IF TG_OP = 'INSERT' AND", "IF false AND", "An insert with a number that no later one reaches, by a login that may insert into every column", ["committed", "committed", "r1", true]],
  ["roles that the login does not inherit from count", WIDE, "'MEMBER'", "'USAGE'", "The same through a role that the login can switch to", ["committed", "committed", "r1", false]],
  ["the privilege to create triggers counts", WIDE, "has_table_privilege(r.oid, rel, 'TRIGGER')", "false", "The same through a trigger that the agent was allowed to create", ["committed", "committed", "r1", false]],
  ["enter refuses a key with a pending freeze", ENTER, "finished IS NULL", "false", "Agents wait for the key when a freeze comes that cannot finish", { first: "freeze_not_done", queued: ["committed", "committed", "committed"], deployed: 3, again: "frozen" }],
  ["who had entered before has only the time that a freeze waits", GUARD, "finished IS NULL", "false", "An agent had entered before the freeze that was cut short, and writes at once, after 0.9 seconds, and later", ["INSERT", "INSERT", "INSERT"]],
  ["a freeze is refused when nothing checks it", FREEZE, "IF NOT checked THEN", "IF false THEN", "A freeze, a new one and a repeated one, when nothing checks the approval", ["frozen", "frozen", "frozen", FROZEN, []]],
  ["nobody is ended when someone holds the approval exclusively", IN_THE_WAY, "FOR SHARE NOWAIT", "", "The same while the agent's write waits for the person too", WRONGLY_ENDED],
  ["an agent that has only entered is not ended", IN_THE_WAY, "WHERE EXISTS (", "WHERE true OR EXISTS (", "The same while the person shares the approval, and the agent has only entered", WRONGLY_ENDED],
  ["an agent that has not written is not ended", IN_THE_WAY, "l.mode = 'RowExclusiveLock' AND", "", "The same while the person shares it, and the agent has entered and read the table", WRONGLY_ENDED],
  ["an agent that writes under another key is not ended", IN_THE_WAY, "p.key = k AND", "", "The same while the person shares it, and the agent has entered and written under another key", WRONGLY_ENDED],
  ["only an agent is ended", IN_THE_WAY, "JOIN alm.agents ON role_name = a.usename", "", "A freeze while a person's open transaction holds all that a writing agent would", { first: "frozen", person: "ended", ended: 1, again: "frozen" }],
  ["a session is ended once", FREEZE, "IF h.victim IS DISTINCT FROM ended THEN", "IF true THEN", "A freeze whose way is blocked by an ended session that is slow to go", { first: "freeze_not_done", ended: 2, pending: ["f1"], again: "frozen", deployed: [] }],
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
    const inEnter = "IF EXISTS (SELECT FROM alm.freezes WHERE key = g->>'key' AND finished IS NULL) THEN PERFORM alm.refuse('freeze_pending'); END IF;";
    check("G8k", "CONTROL: enter looks for a pending freeze before it waits for the key. Agents wait for the key when a freeze comes that cannot finish", await without(ENTER, inEnter, "", queuedAgents, "UPDATE alm.marks SET"), { first: "freeze_not_done", queued: ["committed", "committed", "committed"], deployed: 3, again: "frozen" });
    await clean();
    const inGuard = `IF a.open_freezes <> '{}' ${LOCAL_FREEZE} THEN PERFORM alm.refuse('approval_frozen'); END IF;`;
    check("G8k", "CONTROL: the guard looks for a freeze before it waits for the approval. A freeze is being finished while a write waits for the approval", await without(GUARD, inGuard, "", freezeWhileWriting, "SELECT * INTO a FROM alm.approvals"), "INSERT");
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

  it("CONTROL: ALM's last version is kept where a deployment holds a lock", async () => {
    // The obvious place, and the obvious foreign key. Both are wrong.
    check("G8k", "CONTROL: a state writes the version to the key's mark. A state is stored while a deployment that has entered writes: whether both end as they should", (await without(APPLY, SEEN, "UPDATE alm.marks SET issued = issued WHERE key = k;", stateMeetsWrite))[0] === 2, false);
    await clean();
    await w.admin.query("ALTER TABLE alm.approval_seen ADD CONSTRAINT wrong FOREIGN KEY (key) REFERENCES alm.marks");
    try {
      check("G8k", "CONTROL: alm.approval_seen has a foreign key to alm.marks. A state is stored while a deployment has entered, and then a freeze comes", await stateWhileEntered(), { told: 2, freeze: "freeze_not_done", ended: 0, deployed: [] });
    } finally {
      await w.admin.query("ALTER TABLE alm.approval_seen DROP CONSTRAINT wrong");
    }
  });

  it("CONTROL: two freezes may have one number", async () => {
    // The table has the rule too, so both go.
    await w.admin.query("ALTER TABLE alm.freezes DROP CONSTRAINT freezes_key_version_key");
    try {
      check("G8k", "CONTROL: a number may be that of another freeze. A number that is too low, none, and one that another freeze has", await without(NOTE, "IF EXISTS (SELECT FROM alm.freezes WHERE key = k AND version = v AND request <> name) THEN", "IF false THEN", wrongNumbers), { refused: [TOO_OLD(5), TOO_OLD(5), TOO_OLD(5)], others: ["open", 9, "lifted"], write: "committed" });
    } finally {
      await w.admin.query("DELETE FROM alm.freezes; ALTER TABLE alm.freezes ADD CONSTRAINT freezes_key_version_key UNIQUE (key, version)");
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
    await tell(2, "r2");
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
    check("G8c", "ADVERSARY: enters, and writes after the freeze", [answer, await outcome(async () => (await a.query(insert("r1"))).command)], ["frozen", "approval_frozen"]);
    await a.query("ROLLBACK");
    check("G8c", "Nothing was deployed, and no session had to be ended", [await deployed(), await sessionsEnded()], [[], []]);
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

  it("answers a repeated freeze with the first answer, and takes another name as another freeze", async () => {
    check("G8f", "f1, f1 again, f2, f1 once more", [await freeze("f1"), await freeze("f1"), await freeze("f2"), await freeze("f1")], ["frozen", "frozen", "frozen", "frozen"]);
    check("G8f", "The ids: all f1 have one, and f2 another. No notice, because nothing is pending", [ids[0] === ids[1], ids[0] === ids[3], ids[0] === ids[2], notices], [true, true, false, []]);
    check("G8f", "Without a reason, and with an empty one", [await freeze("f3", person, null as unknown as string), await freeze("f3", person, " ")], ['null value in column "reason" of relation "freezes" violates not-null constraint', 'new row for relation "freezes" violates check constraint "freezes_reason_check"']);
  });

  it("keeps the key closed when the resource is opened again while a freeze is pending", async () => {
    await cutShort("f1");
    await w.reopen();
    check("G8m", "Reopened: a grant with the new epoch, the freeze again, its number, and an approval", [await enter(a, approved()), await freeze("f1"), await note("f1", 2), await tell(3, "r1"), await deploy(approved({ approvalVersion: 3 }))], ["freeze_pending", "frozen", "open", 3, "committed"]);
  });

  it("does each thing once, however the answer to it is lost", async () => {
    const { int } = random(1);
    const wrong: unknown[] = [];
    /** Asks, loses the connection before, while or after the database works on it, and asks again. */
    async function twice<T>(ask: (c: pg.Client) => Promise<T>): Promise<T> {
      const c = await w.server.connect();
      const pid = await pidOf(c);
      void ask(c);
      await new Promise((r) => setTimeout(r, int(0, 4)));
      (c as unknown as { connection: { stream: { destroy(): void } } }).connection.stream.destroy();
      const answer = await ask(person);
      await sessionGone(w, pid);
      return answer;
    }
    for (let i = 0; i < 20; i++) {
      const [name, number, next] = [`lost ${i}`, 2 * i + 2, 2 * i + 3];
      const frozen = await twice((c) => freeze(name, c));
      const made = (await w.admin.query("SELECT id, (SELECT count(*)::int FROM alm.freezes) AS n FROM alm.freezes WHERE request = $1", [name])).rows[0];
      const closed = (await approval()).frozen;
      const got = [frozen, made.id === ids.at(-1), made.n, closed, await twice((c) => note(name, number, c)), await twice((c) => tell(next, "r1", [], "deploy", c)), (await approval()).frozen];
      if (JSON.stringify(got) !== JSON.stringify(["frozen", true, i + 1, true, "open", next, false])) wrong.push({ i, got });
    }
    check("G8f", "20 freezes, their numbers and the approvals after them, each asked again after its answer was lost: those that did not take effect exactly once", wrong, []);
    try {
      check("G8q", "The same for switching the check off", await twice((c) => waive(99, c)), "waived");
    } finally {
      await requireAll();
    }
  });

  it("has a way out when ALM is gone for good", async () => {
    await freeze("f1");
    await cutShort("f2");
    // README, "When ALM does not come back": the grants are still signed.
    await w.admin.query(`BEGIN;
      UPDATE alm.approvals SET version = version + 1, release = 'r42', open_freezes = '{}', remade = false WHERE key = 'deploy';
      UPDATE alm.freezes SET finished = coalesce(finished, now()), ended = coalesce(ended, now()) WHERE key = 'deploy';
      COMMIT`);
    check("G8r", "Opened by hand: the named release, and another one", [await deploy(approved({ approvalVersion: 2, release: "r42" }), insert("r42")), await deploy(approved({ approvalVersion: 2, release: "r1" }))], ["committed", "wrong_release"]);
    // And nobody signs any.
    const write = () => outcome(async () => (await a.query(insert("anything"))).command);
    const before = await write();
    await w.admin.query("ALTER TABLE deployments DISABLE TRIGGER alm_guard, DISABLE TRIGGER alm_release");
    const off = [await write(), await problems()];
    await w.admin.query("ALTER TABLE deployments ENABLE ALWAYS TRIGGER alm_guard, ENABLE ALWAYS TRIGGER alm_release");
    check("G8r", "Without a grant: before, with the table out of ALM's hands, what the setup check says then, and with it back", [before, ...off, await write(), await problems()], ["no_grant", "INSERT", ["key deploy needs approval, but table public.deployments does not check the release", "table public.deployments is not guarded"], "no_grant", []]);
  });

  it("can forget the numbers of a workspace that was deleted and made again", async () => {
    await tell(600, "r1");
    const old = approved({ generation: 700, approvalVersion: 600 });
    await deploy(old);
    await freeze("f1");
    const before = [await note("f1", 601), await tell(2, "r1"), await deploy(approved({ approvalVersion: 2 }))];
    // README, "When the workspace was deleted and made again".
    await w.admin.query(`BEGIN;
      UPDATE alm.marks SET generation = 0;
      SELECT alm.reopen('op1');
      UPDATE alm.approvals SET version = 0, release = NULL, open_freezes = '{}', remade = false;
      DELETE FROM alm.approval_seen;
      UPDATE alm.freezes SET began = 0, version = NULL;
      COMMIT`);
    await w.operatorStart();
    check("G8r", "The database refuses the new workspace's numbers, and its grants too", before, ["open", 600, "superseded"]);
    const now = approved({ approvalVersion: 2 });
    check("G8r", "After the statement: closed, then the open freeze gets a new number and is lifted, and the old grant stays refused", [await deploy(approved({ approvalVersion: 0 })), await note("f1", 1), await tell(2, "r1"), await deploy(now), await deploy(old)], ["approval_frozen", "open", 2, "committed", "issued_before_recovery"]);
  });

  it("keeps an agent's login away from the approvals", async () => {
    for (const [sql, expected] of [
      ["UPDATE alm.approvals SET open_freezes = '{}'", "permission denied for table approvals"],
      ["DELETE FROM alm.approvals", "permission denied for table approvals"],
      ["TRUNCATE alm.approvals", "permission denied for table approvals"],
      ["INSERT INTO alm.approvals VALUES ('x', 1, 'r2')", "permission denied for table approvals"],
      ["DO $$ BEGIN LOCK TABLE alm.approvals; END $$", "permission denied for table approvals"],
      ["DROP TABLE alm.approvals", "must be owner of table approvals"],
      ["DELETE FROM alm.freezes", "permission denied for table freezes"],
      ["UPDATE alm.marks SET needs_approval = false", "permission denied for table marks"],
      ["UPDATE alm.freezes SET ended = now()", "permission denied for table freezes"],
      ["DELETE FROM alm.approval_seen", "permission denied for table approval_seen"],
      ["SELECT alm.apply('deploy', 2, 'r2', '{}')", "permission denied for function apply"],
      ["SELECT alm.note_freeze('deploy', 'x', 2)", "permission denied for function note_freeze"],
      ["SELECT alm.waive_approval('deploy', 2)", "permission denied for function waive_approval"],
      ["SELECT alm.is_over(NULL)", "permission denied for function is_over"],
      ["CALL alm.freeze('deploy', 'x', 'y')", "permission denied for procedure freeze"],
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
    check("G8i", "This setup, approved and then frozen: neither is a problem", [await problems(), await freeze("f1"), await problems()], [[], "frozen", []]);
    await clean();
    const unchecked = "key deploy needs approval, but table public.deployments does not check the release";
    const cases: [string, string, string, string[]][] = [
      ["ALTER TABLE deployments DISABLE TRIGGER alm_release", "ALTER TABLE deployments ENABLE ALWAYS TRIGGER alm_release", "release_not_checked", [unchecked]],
      ["ALTER TABLE deployments ENABLE TRIGGER alm_release", "ALTER TABLE deployments ENABLE ALWAYS TRIGGER alm_release", "release_not_checked", [unchecked]],
      ["DELETE FROM alm.approvals WHERE key = 'deploy'", "INSERT INTO alm.approvals VALUES ('deploy', 1, 'r1')", "not_approved", ["key deploy needs approval, but its row in alm.approvals is gone"]],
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
    check("G8a", "Frozen before the first approval, which does not know of it", [await freeze("f1"), await tell(1, "r1"), await deploy(approved())], ["frozen", 1, "approval_frozen"]);
    check("G8a", "A freeze for a key that has no approval", await freeze("f1", person, "errors rise", "backfill"), "unknown_key");
  });
});

/** Runs something on a server of its own, which it may stop or replace. */
async function onItsOwnServer(run: () => Promise<void>): Promise<void> {
  const own = w;
  const other = await World.create();
  try {
    w = other;
    await w.admin.query(TABLES);
    person = await connectPerson(w);
    a = await w.server.connect("agent_a");
    await tell(1, "r1");
    await run();
  } finally {
    await other.destroy();
    w = own;
    person = await connectPerson(w);
    await w.readEpoch(); // the grants name this server again
  }
}

export const crashTests = () => describe("G8 a server that crashes, or is put back", () => {
  it("leaves the key closed after a crash between the two halves of a freeze, and the freeze can be finished", async () => {
    await onItsOwnServer(async () => {
      const other = await w.server.connect();
      await other.query("BEGIN; SELECT 1 FROM alm.approvals FOR UPDATE");
      const cut = freeze("f1");
      await blockedBy(w, await pidOfWaiting(), await pidOf(other));
      await w.server.stop("immediate");
      await cut;
      w.server.start();
      [w.admin, person, a] = [await w.server.connect(), await connectPerson(w), await w.server.connect("agent_a")];
      await w.restartOperator();
      check("G8m", "After the crash: what is pending, the approval, an agent, the freeze again, and the agent again", [await pending(), await approval(), await enter(a, approved()), await freeze("f1"), await deploy(approved())], [["f1"], FREE, "freeze_pending", "frozen", "approval_frozen"]);
      check("G8m", "Then its number, an approval, and the agent", [await note("f1", 2), await tell(3, "r1"), await deploy(approved({ approvalVersion: 3 }))], ["open", 3, "committed"]);
    });
  });

  it("takes no grant from before when the database is put back to an older approval", async () => {
    await onItsOwnServer(async () => {
      const [old, epoch] = [approved(), await w.readEpoch()];
      const restored = new Server(w.server.root, "restored");
      w.server.basebackup(restored, false);
      await freeze("f1");
      const before = [await note("f1", 2), await tell(3, "r2"), await deploy(old)];
      await w.server.stop();
      restored.start();
      await w.move(restored);
      [person, a] = [await connectPerson(w), await w.server.connect("agent_a")];
      await w.reopen();
      check("G8r", "Before, and after it was put back: the freeze and both later states are lost, and r1 is approved again", [before, await approval(), await pending()], [["open", 3, "approval_changed"], FREE, []]);
      const renewed = approved({ approvalVersion: 3, release: "r2" }); // what ALM signs now
      check("G8r", "The grant from before, and a new one, which names ALM's version", [await deploy(old), await deploy(renewed, insert("r2"))], ["issued_before_recovery", "approval_changed"]);
      const opened = await w.readEpoch();
      await w.admin.query("UPDATE alm.current_epoch SET epoch = $1", [epoch]);
      check("G8r", "CONTROL: without the new epoch, the grant from before lands r1", await deploy(old), "committed");
      await w.admin.query("UPDATE alm.current_epoch SET epoch = $1", [opened]);
      const lost = ids.at(-1);
      check("G8r", "Told again what ALM says: the new grant. The name of the lost freeze is free, and is another freeze for ALM", [await tell(3, "r2"), await deploy(renewed, insert("r2")), await freeze("f1"), ids.at(-1) !== lost], [3, "committed", "frozen", true]);
    });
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
    let version = 1; // ALM's
    let committed = 0;
    let afterTheFreeze = 0;
    const refusals = new Set<unknown>();
    const later = new Set<unknown>();
    for (let round = 0; round < ROUNDS; round++) {
      const release = `s${seed}-${round}`;
      if ((await tell(++version, release)) !== version) throw new Error("the approval was not stored"); // lifts the last freeze
      const token = approved({ approvalVersion: version, release });
      const steps: [string, string[]?][] = [["BEGIN"], ["SELECT alm.enter($1)", [token]], [insert(release)], ["COMMIT"]];
      const [at, arranged] = [int(0, 3), next() < 0.5];
      let atFreeze = -1; // what had landed once the freeze had answered. Answered means committed
      const freezing = async () => {
        const answer = await freeze(release);
        if (answer !== "frozen") throw new Error(answer);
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
      await note(release, ++version);
    }
    // The freeze is pending for a moment before it is there, so an agent can meet either.
    const other = [...refusals].filter((r) => r !== "approval_frozen" && r !== "freeze_pending");
    return { afterTheFreeze, both: committed > 0 && committed < ROUNDS, otherRefusals: other, later: [...later], ended: (await sessionsEnded()).length };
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

const CALLS = ["deployment", "write under another key", "alm.apply", "alm.freeze", "alm.note_freeze", "alm.waive_approval", "alm.require_approval"];
/**
 * Every call that locks more than one thing, from sessions of their own, all under one key and in any order. For at least 5 seconds and
 * until each has done what it is for 10 times, or until a deadlock. A slow machine only makes it take longer.
 */
async function everythingAtOnce(seed: number) {
  await w.admin.query("ALTER DATABASE postgres SET deadlock_timeout = '20ms'"); // so a circle is found before a wait is given up
  const sessions = await Promise.all([..."aabb"].map((x) => w.server.connect(`agent_${x}`)).concat(Array.from({ length: 7 }, () => connectPerson(w))));
  await w.admin.query("ALTER DATABASE postgres RESET deadlock_timeout");
  const [d1, d2, d3, d4, t1, t2, f1, f2, off, on1, on2] = sessions;
  let version = 1; // ALM's
  let current = { version: 1, release: "r1" };
  let names = 0;
  const done: Record<string, number> = {}; // how often each call did what it is for
  const answers = new Set<string>();
  const start = performance.now();
  const goesOn = () => {
    const ms = performance.now() - start;
    return !answers.has("deadlock detected") && ms < 30_000 && (ms < 5_000 || CALLS.some((c) => (done[c] ?? 0) < 10));
  };
  const count = (name: string, answer: string | number, good: string) => {
    const short = typeof answer === "number" ? "stored" : answer.split(":")[0];
    answers.add(short);
    if (short === good) done[name] = (done[name] ?? 0) + 1;
  };
  const loop = async (n: number, pause: number, call: (pick: ReturnType<typeof random>) => Promise<unknown>) => {
    const pick = random(seed * 100 + n);
    while (goesOn()) {
      if (pause > 0) await new Promise((r) => setTimeout(r, pick.int(0, pause)));
      await call(pick);
    }
  };
  const deploying = (c: pg.Client) => async ({ int }: ReturnType<typeof random>) => {
    const { version: v, release } = current;
    count("deployment", await deploy(approved({ approvalVersion: v, release }), int(0, 1) ? insert(release) : `UPDATE services SET release = '${release}'`, c), "committed");
  };
  const tellNext = async (c: pg.Client, open: boolean) => {
    const [v, release] = [++version, `s${version}`];
    const answer = await tell(v, open ? null : release, open ? [v] : [], "deploy", c);
    if (answer === v && !open) current = { version: v, release };
    count("alm.apply", answer, "stored");
  };
  const freezing = (c: pg.Client) => async () => {
    // As a person should: each call again until it has worked. A freeze that nobody finishes, or without its number, keeps the key closed.
    const name = `f${++names}`;
    const untilDone = async (what: string, call: () => Promise<string>, good: string[]) => {
      for (let answer = ""; !good.includes(answer) && goesOn(); await new Promise((r) => setTimeout(r, 5))) count(what, (answer = await call()), good[0]);
    };
    await untilDone("alm.freeze", () => freeze(name, c), ["frozen"]);
    await untilDone("alm.note_freeze", () => note(name, ++version, c), ["open", "lifted"]);
    await tellNext(c, false);
  };
  const requiring = (c: pg.Client, sql: string) => async () => count("alm.require_approval", await outcome(async () => (await c.query(sql), "set up")), "set up");
  await Promise.all([
    ...[d1, d2].map((c, i) => loop(i, 5, deploying(c))),
    ...[d3, d4].map((c, i) => loop(10 + i, 10, async () => count("write under another key", await write(c, grant("b", 1), "x"), "committed"))),
    ...[t1, t2].map((c, i) => loop(20 + i, 100, ({ int }) => tellNext(c, int(0, 4) === 0))), // sometimes a freeze that somebody made in ALM
    ...[f1, f2].map((c, i) => loop(30 + i, 200, freezing(c))),
    loop(50, 60, async () => count("alm.waive_approval", await waive(++version, off), "waived")),
    loop(60, 20, requiring(on1, "SELECT alm.require_approval('deployments', 'release', '{note,detail}', '{note,tag,detail}')")),
    loop(61, 20, requiring(on2, "SELECT alm.require_approval('services', 'release')")),
  ]);
  await Promise.all(sessions.map((c) => c.end().catch(() => {})));
  await requireAll();
  return { done, answers };
}
/** What each of those calls may answer. */
const EXPECTED = new Set(["committed", "stored", "frozen", "open", "lifted", "waived", "set up", "approval_frozen", "approval_changed", "not_approved", "wrong_release", "wrong_release_written",
  "approval_busy", "version_conflict", "version_not_newer", "freeze_open", "unknown_key", "unknown_freeze", "approval_not_checked", "release_not_checked", "freeze_not_done", "freeze_name_used", "freeze_pending", "number_too_old"]);

export const orderTests = () => describe("G8 everything that locks, at once", () => {
  for (const seed of [1, 2]) {
    it(`never ends in a deadlock (seed ${seed})`, async () => {
      const { done, answers } = await everythingAtOnce(seed);
      console.log(`seed ${seed}:`, done, [...answers].sort().join(", "));
      check("G8e", `11 sessions for at least 5 seconds, seed ${seed}: ${CALLS.join(", ")}. Those that did not succeed 10 times, and the answers nobody expects`, [CALLS.filter((c) => (done[c] ?? 0) < 10), [...answers].filter((x) => !EXPECTED.has(x))], [[], []]);
      await clean();
      const open = (await w.admin.query("SELECT request FROM alm.freezes")).rowCount;
      check("G8e", "Afterwards the key works as before", [open, await problems(), await deploy(approved())], [0, [], "committed"]);
    }, 60_000);
  }

  it("CONTROL: finds the deadlocks that two wrong orders make", async () => {
    const off = await without<Awaited<ReturnType<typeof everythingAtOnce>>>(WAIVE, "PERFORM 1 FROM alm.protected WHERE key = k ORDER BY relid FOR UPDATE;", "", () => everythingAtOnce(1));
    check("G8k", "CONTROL: alm.waive_approval does not lock the table's record first. The same test must catch it", off.answers.has("deadlock detected"), true);
    await clean();
    const told = await without<Awaited<ReturnType<typeof everythingAtOnce>>>(APPLY, SEEN, "UPDATE alm.marks SET issued = issued WHERE key = k;", () => everythingAtOnce(1));
    check("G8k", "CONTROL: alm.apply writes to the key's mark. The same test must catch it", told.answers.has("deadlock detected"), true);
  }, 90_000);
});
