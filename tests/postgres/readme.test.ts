/// <reference types="node" />
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, it } from "vitest";
import { freePort, Service } from "../../examples/partner-demo/local-service";
import { signGrant } from "../../examples/postgres-enforcement/grant";
import { BIN, check, folder, outcome, Server, until } from "./harness";

// The README of examples/postgres-enforcement, followed by someone who knows nothing else: from an empty PostgreSQL server to the first
// release that is accepted and the first that is refused, and then a freeze. Its commands run exactly as they are written there, in
// order, and none is left out: the shell's with bash, the SQL with psql. Only what stands in <angle brackets> is filled in, and the
// address of the server. The ALM service, the operator process and the clock are real. After that, the README's ways out of a mistake,
// each with a control that shows the harm without it. The steps depend on each other.

const README = readFileSync("examples/postgres-enforcement/README.md", "utf8");
interface Block { lang: string; text: string; at: number }
const blocks: Block[] = [...README.matchAll(/^```(sh|sql)\n([\s\S]*?)^```$/gm)].map((m) => ({ lang: m[1], text: m[2], at: m.index }));
/** The one block of the README that has this text in it. */
function block(text: string): string {
  const found = blocks.filter((b) => b.text.includes(text));
  if (found.length !== 1) throw new Error(`${found.length} blocks of the README have: ${text}`);
  return found[0].text;
}

/** The last block that has it: the steps after a restore stand at the end. */
const last = (text: string) => blocks.filter((b) => b.text.includes(text)).at(-1)!.text;

let dir: string;
let port: number;
let service: Service;
let main: Server;
let registered: string; // the agent's id in ALM
let operator: ChildProcess | undefined;
let admin: pg.Client;
let agent: pg.Client;
const values: Record<string, string> = { password: "only-for-this-test" };
const env: Record<string, string | undefined> = { ...process.env };

/** Fills in what a person would. Comments may still have a place for an answer that is not known yet. */
const fill = (text: string): string => text.replace(/^(?!#).*$/gm, (line) => line.replace(/<([a-zA-Z ]+)>/g, (_, name: string) => {
  if (values[name] === undefined) throw new Error(`The README does not say where <${name}> comes from`);
  return values[name];
})).replace("localhost:5432", `127.0.0.1:${port}`);

function run(command: string, args: string[], input = ""): Promise<{ out: string; err: string; code: number | null }> {
  return new Promise((resolve, reject) => {
    const p = spawn(command, args, { env });
    const r = { out: "", err: "" };
    p.stdout.on("data", (d) => (r.out += d));
    p.stderr.on("data", (d) => (r.err += d));
    p.on("error", reject);
    p.on("close", (code) => resolve({ ...r, code }));
    p.stdin.end(input);
  });
}
/** A block of SQL, in psql: what it prints, line by line. */
async function psql(text: string): Promise<string[]> {
  const login = text.startsWith("-- As agent_a\n") ? "agent_a" : "postgres";
  const { out } = await run("bash", ["-c", `psql -X -A -t -v VERBOSITY=terse -d db1 -U ${login} 2>&1`], fill(text));
  return out.split("\n").filter((l) => l !== "").map((l) => l.replace(/^.*?ERROR: +/, "ERROR: "));
}
async function sh(text: string): Promise<string> {
  const { out, err, code } = await run("bash", ["-c", fill(text)]);
  if (code !== 0) throw new Error(err);
  return out.trim();
}
/** The answers of several calls, one after the other. */
const answers = (out: string) => out.split(/(?<=\})\s*(?=\{)/).map((x) => JSON.parse(x));

const OPERATOR = block("operator.ts --id");
/** The README's command. Answers once the process has opened the database, or has ended. */
async function startOperator(): Promise<string> {
  const p = spawn("bash", ["-c", fill(OPERATOR)], { env, detached: true }); // a group of its own, because bash may start another process for it
  let said = "";
  for (const s of [p.stdout, p.stderr]) s.on("data", (d) => (said += d));
  operator = p;
  await until("the operator process has opened the database, or has ended", async () => p.exitCode !== null || (await opened()));
  return p.exitCode === null ? "running" : `ended: ${said.trim()}`;
}
/** Whether an operator process has the database open. */
const opened = async () => (await admin.query("SELECT FROM alm.operators o JOIN pg_stat_activity a ON a.pid = o.session AND a.backend_start = o.session_start WHERE NOT o.reopened")).rowCount === 1;
async function stopOperator(): Promise<void> {
  const p = operator;
  operator = undefined;
  if (!p?.pid || p.exitCode !== null || p.signalCode !== null) return;
  const gone = new Promise((r) => p.once("close", r));
  process.kill(-p.pid, "SIGTERM");
  await gone;
}

const connect = async (server: Server, user = "postgres") => {
  const c = new pg.Client({ ...server.config(user), port, database: "db1" });
  c.on("error", () => {});
  await c.connect();
  return c;
};
const ask = (sql: string, c = admin) => outcome(async () => {
  const { rows } = await c.query(sql);
  return rows.length ? Object.values(rows[0] as object)[0] : "ok";
});
const problems = async () => (await admin.query("SELECT problem FROM alm.check_setup()")).rows.map((r) => r.problem as string);
const tell = async (version: number, release = "r42") => Number(await ask(`SELECT alm.apply('deploy:api', ${version}, '${release}', '{}')`));
const note = (name: string, number: number) => ask(`SELECT alm.note_freeze('deploy:api', '${name}', ${number})`);
const freeze = async (name: string) => (/^[0-9a-f-]{36}$/.test(String(await ask(`CALL alm.freeze('deploy:api', '${name}', 'errors rise')`))) ? "frozen" : "refused");

/** A grant that is valid now, as the README signs one. */
async function sign(version: number, release = "r42"): Promise<string> {
  const issued = Date.now();
  const epoch = String(await ask("SELECT alm.epoch()"));
  return signGrant({ workspace: "my-repo", resource: "db1", key: "deploy:api", agent: values["agent id in ALM"], generation: 1, issued, expires: issued + 300_000, epoch, approvalVersion: version, release }, values.kid, Buffer.from(values.secret));
}
/** One deployment, with a grant that is valid now. `between`: what others do after it has entered and before it writes. */
async function deploy(version: number, release = "r42", written = release, between?: () => Promise<unknown>): Promise<string> {
  const token = await sign(version, release);
  const result = await outcome(async () => {
    await agent.query("BEGIN");
    await agent.query("SELECT alm.enter($1)", [token]);
    await between?.();
    await agent.query("INSERT INTO deployments (release) VALUES ($1)", [written]);
    return (await agent.query("COMMIT")).command === "COMMIT" ? "landed" : "rolled back";
  });
  if (result !== "landed") await agent.query("ROLLBACK").catch(() => {});
  return result;
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "alm-readme-"));
  const operatorSecret = randomBytes(24).toString("hex");
  service = new Service(await freePort(), dir, operatorSecret);
  port = await freePort();
  process.env.PGPORT = String(port); // for the harness: its programs and its connections
  main = new Server(folder(), "main");
  main.initdb();
  main.start(`-c listen_addresses=127.0.0.1 -p ${port}`);
  await service.ready();
  Object.assign(env, { PATH: `${BIN}:${dirname(process.execPath)}:${process.env.PATH}`, HOME: dir, PGHOST: "127.0.0.1", PGPORT: String(port), PGUSER: "postgres", W: `${service.url}/v1/workspaces/my-repo` });
  // What the repository's README does before: the workspace's admin token.
  const minted = await fetch(`${env.W}/tokens`, { method: "POST", headers: { authorization: `Bearer ${operatorSecret}` }, body: JSON.stringify({ role: "admin", label: "setup" }) });
  values["admin token"] = ((await minted.json()) as { token: string }).token;
}, 120_000);

afterAll(async () => {
  await stopOperator();
  await Promise.all([admin, agent].map((c) => c?.end().catch(() => {})));
  await service?.stop();
  for (const name of ["main", "standby", "restored"]) await new Server(main.root, name).stop("immediate").catch(() => {});
  for (const d of [dir, main?.root]) if (d) rmSync(d, { recursive: true, force: true });
});

describe("the prototype's README", () => {
  it("leads from an empty server to the first release that is accepted, and the first that is refused", async () => {
    const [from, to] = [README.indexOf("\n## Set it up\n"), README.indexOf("\n### What the database checks\n")];
    const steps = blocks.filter((b) => b.at > from && b.at < to);
    /** The next block. So nothing is left out, and nothing comes in another order. */
    const next = (lang: string, has: string): string => {
      const b = steps.shift();
      if (b?.lang !== lang || !b.text.includes(has)) throw new Error(`The README's next step is not the one with: ${has}`);
      return b.text;
    };
    await sh(next("sh", "createdb db1"));
    admin = await connect(main);
    check("G8s", "The table and the logins", await psql(next("sql", "CREATE TABLE accounts")), ["CREATE TABLE", "INSERT 0 1", "CREATE ROLE", "GRANT", "CREATE ROLE"]);
    const [, , newAgent, target] = answers(await sh(next("sh", "$W/grant-targets")));
    registered = newAgent.id;
    Object.assign(values, { "agent id in ALM": registered, "agent token": newAgent.token, kid: target.target.kid, secret: target.secret });
    check("G8s", "Connect the database. The setup check finds nothing", [await psql(next("sql", "alm.setup(")), target.target.workspace], [["INSERT 0 1"], "my-repo"]);
    check("G8s", "The first start of the operator process", await startOperator().then((x) => [x.startsWith("ended: "), x.includes("recovery_required")]), [next("sh", "operator.ts") === OPERATOR, true]);
    check("G8s", "alm.reopen, and the same command again", [await psql(next("sql", "alm.reopen('operator-1')")), await startOperator()], [[], "running"]);

    [values.epoch] = await psql(next("sql", "SELECT alm.epoch()"));
    const claimed = JSON.parse(await sh(next("sh", "$W/claim")));
    values["lease id"] = claimed.lease.id;
    const granted = JSON.parse(await sh(next("sh", "$W/grant ")));
    values.grant = granted.grant;
    check("G8s", "ALM's answers", [claimed.status, granted.status], ["granted", "granted"]);
    check("G8s", "The first write, with a grant that ALM signed", await psql(next("sql", "UPDATE accounts")), ["BEGIN", "1", "UPDATE 1", "COMMIT"]);

    check("G8s", "The table for deployments", await psql(next("sql", "CREATE TABLE deployments")), ["CREATE TABLE", "GRANT"]);
    main.basebackup(new Server(main.root, "before"), false); // for a test below: protected, and no approval required yet
    check("G8s", "The approval. The setup check finds nothing", await psql(next("sql", "alm.require_approval(")), ["511"]);
    values.grant = await sh(next("sh", "signGrant"));
    check("G8s", "The approved release", await psql(next("sql", "'r42'")), ["BEGIN", "1", "INSERT 0 1", "COMMIT"]);
    check("G8s", "Another release", await psql(next("sql", "'r43'")), ["BEGIN", "1", "ERROR: ALM wrong_release_written", "ROLLBACK"]);
    check("G8s", "Steps of the README that were not followed, and what is there now", [steps.length, (await admin.query("SELECT release, note FROM deployments")).rows, (await admin.query("SELECT v FROM accounts")).rows], [0, [{ release: "r42", note: "first" }], [{ v: "new" }]]);
  }, 90_000);

  it("freezes and opens the key in five steps", async () => {
    agent = await connect(main, "agent_a");
    const made = await psql(block("CALL alm.freeze("));
    const [stillOpen, numbered] = [block("SELECT f.* FROM alm.freezes"), block("SELECT alm.note_freeze(")];
    const closed = [made.length, await deploy(511), (await psql(stillOpen)).length];
    check("G8s", "1. The freeze answers with an id. A deployment, and the query for what is still open", closed, [1, "approval_frozen", 1]);
    check("G8s", "3 to 5. The number, and ALM's approval. A deployment, and the query again", [await psql(numbered), await deploy(530), await psql(stillOpen)], [["open", "530"], "landed", []]);
  });

  it("says what a client without autocommit gets", async () => {
    await admin.query("BEGIN");
    const answer = await ask("CALL alm.freeze('deploy:api', 'in a transaction', 'errors rise')");
    await admin.query("ROLLBACK");
    check("G8s", "A freeze inside a transaction: PostgreSQL's message, whether the README names it, and a deployment afterwards", [answer, README.includes(`\`${answer}\``), await deploy(530)], ["invalid transaction termination", true, "landed"]);
  });

  it("has a way out when a version was typed too high", async () => {
    const both = block("UPDATE alm.freezes SET began = 0 WHERE");
    const at = both.indexOf("COMMIT;\n") + "COMMIT;\n".length;
    const [forget, tellAgain] = [both.slice(0, at), both.slice(at)];
    const every = async () => [await deploy(530), await deploy(540), await deploy(5400), await deploy(0)];

    await tell(5400);
    check("G8t", "CONTROL: 5400 was told instead of 540, and nothing is done about it. ALM's real state, a deployment with it, and the setup check", [await tell(540), await deploy(540), await problems()], [5400, "approval_changed", []]);
    let done: string[] = [];
    check("G8t", "The README's statement comes after a deployment has entered, with a grant for what is stored, and before it writes", [await deploy(5400, "r42", "r42", async () => (done = await psql(forget))), done], ["not_approved", ["BEGIN", "UPDATE 1", "DELETE 1", "UPDATE 0", "COMMIT"]]);
    check("G8t", "Between the statement and alm.apply, with grants that are valid: for the version before, ALM's, the wrong one, and none", await every(), Array(4).fill("not_approved"));
    check("G8t", "Told what ALM says: a deployment, and with the version before", [await psql(tellAgain), await deploy(540), await deploy(530)], [["540"], "landed", "approval_changed"]);

    await tell(5400);
    check("G8t", "CONTROL: the same mistake, and then a freeze, whose number is ALM's. Nothing is done about it", [await freeze("incident-8"), await note("incident-8", 541), await tell(550), await deploy(550)], ["frozen", "number_too_old: the database had version 5400 when this freeze began", 5400, "approval_frozen"]);
    check("G8t", "The statement, and deployments before alm.apply", [await psql(forget), await every()], [["BEGIN", "UPDATE 1", "DELETE 1", "UPDATE 1", "COMMIT"], Array(4).fill("approval_frozen")]);
    check("G8t", "Told what ALM says: the freeze stays. Then its number, and ALM's approval", [await psql(tellAgain), await deploy(540), await note("incident-8", 541), await deploy(540), await tell(550), await deploy(550)], [["540"], "approval_frozen", "open", "approval_frozen", 550, "landed"]);
  }, 60_000);

  it("says how to switch the check on again, also after a version that was typed too high", async () => {
    const withLists = `${last("alm.require_approval(").split("\n")[0]}\n`;
    await ask("SELECT alm.waive_approval('deploy:api', 5600)"); // instead of 560
    await ask("SELECT alm.require_approval('deployments', 'release')");
    check("G8t", "With the short call, which leaves the lists empty: the setup check, and a deployment", [await problems(), await deploy(5600)], [["table public.deployments: role agent_a may insert into column note, which is not listed"], "insert_not_limited"]);
    await psql(withLists);
    check("G8t", "With the lists: the setup check, ALM's next state, and a deployment", [await problems(), await tell(570), await deploy(570)], [[], 5600, "not_approved"]);
    await psql(block("UPDATE alm.freezes SET began = 0 WHERE").split("COMMIT;\n")[0] + "COMMIT;\n");
    check("G8t", "After the README's statement", [await deploy(570), await tell(570), await deploy(570)], ["not_approved", 570, "landed"]);
  });

  it("lets a workspace that was made again use the numbers of lifted freezes", async () => {
    const statement = block("UPDATE alm.marks SET generation = 0;");
    const LINE = "UPDATE alm.freezes SET began = 0, version = NULL;";
    if (!statement.includes(LINE)) throw new Error(`The README has no such line: ${LINE}`);
    /** As in a new workspace: its agents have new ids. */
    const again = async (sql: string) => {
      await psql(sql);
      await until("the running operator process has opened the database again by itself", opened);
      values["agent id in ALM"] = "new-id";
      return ask("UPDATE alm.agents SET agent_id = 'new-id' WHERE role_name = 'agent_a'");
    };
    const numbers = async () => (await admin.query("SELECT request, version::int, ended IS NOT NULL AS lifted FROM alm.freezes ORDER BY at")).rows;
    const before = await numbers();
    await again(statement.replace(LINE, "UPDATE alm.freezes SET began = 0, version = NULL WHERE ended IS NULL;"));
    check("G8t", "CONTROL: the lifted freezes keep their numbers. A new freeze gets one of them in the new workspace", [before, await freeze("new-1"), await note("new-1", 512)], [[{ request: "incident-7", version: 512, lifted: true }, { request: "incident-8", version: 541, lifted: true }], "frozen", "number_of_another_freeze"]);
    await again(statement);
    check("G8t", "With the README's statement: the numbers, and a deployment", [await numbers(), await deploy(0)], [["incident-7", "incident-8", "new-1"].map((request) => ({ request, version: null, lifted: request !== "new-1" })), "approval_frozen"]);
    check("G8t", "The number of the new freeze, ALM's approval, a deployment, and the name of a lifted freeze", [await note("new-1", 512), await tell(513), await deploy(513), await freeze("incident-7")], ["open", 513, "landed", "refused"]);
  });

  it("has the steps for a database that was put back to before alm.require_approval", async () => {
    await stopOperator();
    await Promise.all([admin.end(), agent.end()]);
    await main.stop();
    values["agent id in ALM"] = registered;
    const before = new Server(main.root, "before");
    /** Another copy of that database, started. The operator process then wants a person. */
    const putBack = async (name: string) => {
      const copy = new Server(main.root, name);
      before.copyData(copy.data);
      copy.start(`-c listen_addresses=127.0.0.1 -p ${port}`);
      [admin, agent] = [await connect(copy), await connect(copy, "agent_a")];
      return (await startOperator()).includes("recovery_required");
    };
    const open = async () => [await psql(last("SELECT alm.reopen('operator-1');")), await startOperator()];

    const first = await putBack("standby");
    check("G8t", "CONTROL: put back, and only reopened. A release that nobody approved, with a new grant, and the setup check", [first, await open(), await deploy(530, "r42", "r99"), await problems()], [true, [[], "running"], "landed", []]);
    await stopOperator();
    await Promise.all([admin.end(), agent.end()]);
    await new Server(main.root, "standby").stop();

    const second = await putBack("restored");
    check("G8t", "Put back, and the README's calls before alm.reopen: what they answer, a lost freeze that is made again, and a deployment meanwhile", [second, await psql(block("SELECT alm.apply('deploy:api', 530, 'r42', '{}');\n")), await freeze("lost"), await deploy(530)], [true, ["530"], "frozen", "instance_changed"]);
    check("G8t", "Reopened: a deployment, and the freeze's number and ALM's approval", [await open(), await deploy(530), await note("lost", 541), await tell(550)], [[[], "running"], "approval_frozen", "open", 550]);
    check("G8t", "Then the same release that nobody approved, the approved one, and the setup check", [await deploy(550, "r42", "r99"), await deploy(550), await problems()], ["wrong_release_written", "landed", []]);
  }, 60_000);
});
