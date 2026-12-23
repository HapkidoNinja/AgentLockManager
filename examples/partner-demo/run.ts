/// <reference types="node" />
// The partner demo (docs/partner-demo.md): an agent freezes halfway through a deployment, loses
// ownership of staging, and wakes up after another agent has taken over.
//   npm run demo:partner                          runs straight through; exits 0 only if every check passes
//   npm run demo:partner -- --present             waits for Enter before each part and keeps the audit page open
//   npm run demo:partner -- --present --live      adds a part where two real coding agents compete for staging

import { fork, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { AlmClient, type RefusedWriteReceipt } from "../../src/client/client.ts";
import { readLedger } from "../demo/lib.ts";
import { auditRows, keyStats, recovery, resourceKey, STAGING_KEY, type AuditRow, type Check, type DemoArgs } from "./lib.ts";
import { freePort, out, paint, ROOT, runDemo, Service, type Cleanup } from "./local-service.ts";
import { COMPONENTS, serveStaging, Staging } from "./staging.ts";

const WORKSPACE = "partner-demo";
const TTL_MS = 6000;
const A = "Agent A";
const B = "Agent B";
const COLORS: Record<string, string> = { [A]: "36", [B]: "33" };
const say = (who: string, text: string) => out(`  ${paint(COLORS[who] ?? "0", who)}  ${text}`);

/** One agent's run of the deploy command, as a process of its own. */
class Deployment {
  readonly done: Promise<number>;
  private readonly child: ChildProcess;
  private readonly lines: string[] = [];
  private watchers: (() => void)[] = [];
  private exited = false;

  constructor(who: string, args: string[], env: Record<string, string>) {
    this.child = fork(join(ROOT, "examples/partner-demo/deploy.ts"), args, { env: { ...process.env, ...env }, execArgv: ["--disable-warning=ExperimentalWarning"], stdio: ["ignore", "pipe", "pipe", "ipc"] });
    let rest = "";
    for (const stream of [this.child.stdout, this.child.stderr]) {
      stream?.on("data", (d: Buffer) => {
        const parts = (rest + d).split("\n");
        rest = parts.pop() ?? "";
        for (const line of parts) {
          this.lines.push(line);
          say(who, line.includes("REFUSED") ? paint("1;31", line) : line);
        }
        this.wake();
      });
    }
    this.done = new Promise((resolve, reject) => {
      this.child.on("error", reject);
      this.child.on("close", (code) => {
        this.exited = true;
        this.wake();
        resolve(code ?? 1);
      });
    });
    this.done.catch(() => {});
  }

  private wake() {
    for (const w of this.watchers.splice(0)) w();
  }

  async line(text: string): Promise<void> {
    while (!this.lines.some((l) => l.includes(text))) {
      if (this.exited) throw new Error(`a deployment ended before it printed "${text}"`);
      await new Promise<void>((r) => this.watchers.push(r));
    }
  }

  freeze() {
    this.child.send("freeze");
  }

  stop() {
    this.child.kill("SIGKILL");
  }
}

async function demo({ present, live }: DemoArgs, port: number, dir: string, cleanup: Cleanup): Promise<Check[]> {
  const checks: Check[] = [];
  const check = (ok: boolean, text: string) => {
    checks.push({ ok, text });
    out(`  ${ok ? paint("32", "PASS") : paint("31", "FAIL")}  ${text}`);
  };
  const rl = present && process.stdin.isTTY ? createInterface({ input: process.stdin, output: process.stdout }) : undefined;
  if (rl) {
    rl.on("SIGINT", () => process.kill(process.pid, "SIGINT"));
    cleanup.push(() => rl.close());
  }
  const enter = async (what = "") => void (rl && (await rl.question(paint("2", `\n  [Enter] ${what}`))));
  const part = async (title: string) => {
    await enter();
    out(`\n${paint("1", title)}\n`);
  };

  out("Starting a private copy of the service and a staging environment on this machine...");
  const secret = randomBytes(32).toString("base64url");
  const service = new Service(port, dir, secret);
  cleanup.push(() => service.stop());
  await service.ready();
  const operator = new AlmClient({ baseUrl: service.url, workspace: WORKSPACE, token: secret });
  await operator.defineResource({ key: STAGING_KEY, rank: 30, description: "demo: the shared staging environment" });

  const names: Record<string, string> = {};
  const tokens: Record<string, string> = {};
  for (const name of [A, B]) {
    const agent = await operator.registerAgent({ name });
    names[agent.id] = name;
    tokens[name] = agent.token;
  }
  const staging = new Staging(join(dir, "staging.db"));
  cleanup.push(() => staging.close());
  /** The page shows ownership after this ledger row, so the live part does not run into the next one. */
  let pageFrom = 0;
  const audit = async () => {
    const [all, state] = await Promise.all([readLedger(operator), operator.state()]);
    const ledger = all.filter((e) => (e.seq ?? 0) > pageFrom);
    const holder = state.leases.find((l) => l.key === STAGING_KEY);
    return { owner: holder ? `${names[holder.agentId]} (token ${holder.fencingToken})` : "nobody", components: staging.components(), rows: auditRows(ledger, staging.log(), names) };
  };
  const stagingPort = await freePort();
  const stagingUrl = `http://127.0.0.1:${stagingPort}`;
  // Staging is an agent too: a trusted resource, which may only tell ALM about writes it refused.
  // The report is evidence for people. Staging has already refused the write, whatever ALM answers.
  const resource = await operator.registerAgent({ name: "Staging", meta: { resource: "trusted" } });
  const stagingClient = new AlmClient({ baseUrl: service.url, workspace: WORKSPACE, token: resource.token });
  let report: Promise<RefusedWriteReceipt | undefined> = Promise.resolve(undefined);
  const server = await serveStaging(staging, stagingPort, audit, (e) => {
    report = stagingClient.reportRefusedWrite({ key: STAGING_KEY, fencingToken: e.token ?? null, reason: e.token === undefined ? "missing_token" : "stale_token" }).catch(() => undefined);
  });
  cleanup.push(() => {
    server.closeAllConnections();
    server.close();
  });

  const settings = (who: string) => ({ ALM_URL: service.url, ALM_WORKSPACE: WORKSPACE, ALM_TOKEN: tokens[who], STAGING_URL: stagingUrl, DEMO_AGENT: who });
  const start = (who: string, args: string[], env: Record<string, string> = {}) => {
    const d = new Deployment(who, args, { ...settings(who), DEMO_TTL_MS: String(TTL_MS), ...env });
    cleanup.push(() => d.stop());
    return d;
  };
  const shows = () => {
    const c = staging.components();
    out(`  Staging now:  ${COMPONENTS.map((n) => `${n} ${c[n]}`).join("   ")}`);
  };
  if (rl) {
    const viewer = await operator.registerAgent({ name: "Presenter" });
    out(`\nOpen these beside the terminal:`);
    out(`  Staging, as one timeline:  ${stagingUrl}/`);
    out(`  ALM's dashboard:           ${service.url}/dashboard/${WORKSPACE}`);
    out(`  The dashboard's token:     ${viewer.token}   (this run only, this machine only)`);
  }

  out(`\n${paint("1", "What happens when an AI agent freezes halfway through a deployment, loses its lock,\nand wakes up after another agent has taken control?")}`);

  // The failure, briefly
  await part("Without ALM");
  staging.reset(false);
  const thaw0 = join(dir, "thaw-0");
  const a0 = start(A, ["release-a", "--without-alm"], { DEMO_THAW_FILE: thaw0 });
  await a0.line("database");
  a0.freeze();
  say(A, "freezes halfway through");
  await start(B, ["release-b", "--without-alm"]).done;
  writeFileSync(thaw0, "");
  await a0.done;
  out();
  shows();
  const mixed = new Set(Object.values(staging.components())).size > 1;
  out();
  check(mixed, "Staging is a mix of two releases that nobody deployed, and neither agent saw an error.");
  staging.reset(true);

  // Real agents, for the normal workflow
  if (live && rl) {
    await part("Two real agents, one staging environment");
    printLiveSetup(settings);
    const since = (await readLedger(operator)).at(-1)?.seq ?? 0;
    await enter("when both agents have finished ");
    const rows = (await readLedger(operator)).filter((e) => (e.seq ?? 0) > since);
    const s = keyStats(rows, STAGING_KEY);
    const pairs = COMPONENTS.map((n) => staging.components()[n]);
    out(`\n  The ledger shows ${s.granted} deployments granted and ${s.refused} attempts refused. At most one agent held staging: ${s.overlaps === 0 ? "yes" : "NO"}.`);
    if (s.granted > 0) check(s.overlaps === 0 && new Set(pairs).size === 1, "Staging holds one complete release.");
    // Start the next part with an empty page.
    pageFrom = (await readLedger(operator)).at(-1)?.seq ?? 0;
    staging.reset(true);
  }

  // 1. Ownership
  await part("1. Agent A takes ownership of staging and starts deploying");
  const before = (await readLedger(operator)).at(-1)?.seq ?? 0;
  const mine = async () => (await readLedger(operator)).filter((e) => (e.seq ?? 0) > before);
  const thaw = join(dir, "thaw");
  const a = start(A, ["release-a"], { DEMO_THAW_FILE: thaw });
  await a.line("database");
  const refusedB = await start(B, ["release-b"]).done;
  out();
  check(refusedB === 3, "While Agent A owned staging, Agent B was refused and told who owns it.");

  // 2. Expiry and the next owner
  await part("2. Agent A freezes. Its ownership runs out, and Agent B takes over");
  a.freeze();
  say(A, paint("31", "FROZEN: the process has stopped responding. Nothing was released"));
  say(B, `asks for staging and waits. A lease lasts ${TTL_MS / 1000} s without a heartbeat`);
  const doneB = await start(B, ["release-b", "--wait", "120"]).done;
  const grantA = (await mine()).find((e) => e.event === "claim_granted" && names[e.agentId ?? ""] === A);
  const taken = recovery(await mine(), grantA?.leaseId ?? "");
  out();
  shows();
  out();
  check(doneB === 0 && !!taken && names[taken.regrant.agentId ?? ""] === B, "Agent A's lease expired by itself, and Agent B became the owner. Nobody cleaned up.");
  check((taken?.regrant.fencingToken ?? 0) > (grantA?.fencingToken ?? Infinity), `Agent B's token (${taken?.regrant.fencingToken}) is higher than Agent A's (${grantA?.fencingToken}).`);

  // 3. The stale owner
  await part("3. Agent A wakes up and tries to finish its deployment");
  const good = JSON.stringify(staging.components());
  writeFileSync(thaw, "");
  const doneA = await a.done;
  const late = staging.log().at(-1);
  out();
  shows();
  out();
  check(doneA === 4 && late?.accepted === false && late.token === grantA?.fencingToken, "Staging itself refused the old token, inside the same transaction as the write.");
  check(JSON.stringify(staging.components()) === good, "Agent B's release is untouched.");
  const receipt = await report;
  const shown = (await operator.refusedWrites()).reports.find((r) => r.id === receipt?.id);
  check(
    receipt?.confidence === "verified" && shown?.fencingToken === grantA?.fencingToken && names[shown?.attemptedBy?.agentId ?? ""] === A,
    "Staging reported the refusal. ALM's dashboard names Agent A, and its records confirm the token was no longer valid.",
  );

  // 4. The record
  await part("4. The record: who owned staging, and what it accepted");
  const ledger = await mine();
  for (const r of auditRows(ledger, staging.log(), names)) out(`  ${formatRow(r)}`);
  if (rl) out(`\n  ALM's dashboard shows the same refusal under "Refused writes".`);
  out();
  const response = await fetch(`${service.url}/v1/workspaces/${WORKSPACE}/verify`, { headers: { authorization: `Bearer ${secret}` } });
  const s = keyStats(ledger, STAGING_KEY);
  check(s.overlaps === 0 && s.tokensRise, "Staging never had two owners, and every new owner got a higher token.");
  check(((await response.json()) as { ok?: boolean }).ok === true, "The service's own invariant check found nothing wrong.");

  out(`\n  ${paint("1", "An agent that has lost ownership must never be allowed to act as though it still owns the resource.")}`);

  // Theirs
  if (rl) {
    await part("What do your agents fight over?");
    const answer = await rl.question("  Name it (Enter to skip): ");
    const key = resourceKey(answer);
    if (key) {
      await operator.defineResource({ key, rank: 40 });
      const clients = [A, B].map((who) => new AlmClient({ baseUrl: service.url, workspace: WORKSPACE, token: tokens[who] }));
      const first = await clients[0].claim(key);
      const second = await clients[1].claim(key);
      say(A, `claims ${key}: ${first.status}${first.status === "granted" ? `, token ${first.lease.fencingToken}` : ""}`);
      say(B, `claims ${key}: ${second.status}`);
      if (first.status === "granted") await clients[0].release(first.lease.id);
      out("\n  It is a lock from the first claim. Refusing late writes needs one check in the system that does the writing.");
    } else if (answer.trim()) out("  That name has no letters or digits to make a key from.");
    await enter("stops the service and deletes everything ");
  }
  return checks;
}

function formatRow(r: AuditRow): string {
  const text = r.kind === "refused" ? paint("1;31", r.text) : r.kind === "owner" ? paint("1", r.text) : r.text;
  return `${new Date(r.ts).toLocaleTimeString("en-GB")}  ${r.agent.padEnd(8)} ${`token ${r.token ?? "-"}`.padEnd(9)} ${text}`;
}

/** What to paste into two terminals. The tokens are for this run only, on this machine. */
function printLiveSetup(settings: (who: string) => Record<string, string>) {
  const windows = process.platform === "win32";
  out("  Open two terminals in this folder. Paste one block into each, then start a coding agent there.");
  for (const who of [A, B]) {
    out(`\n  ${paint("1", who)}\n`);
    for (const [k, v] of Object.entries(settings(who))) out(windows ? `$env:${k} = "${v}"` : `export ${k}="${v}"`);
  }
  out(`\n  Give both agents this task, at about the same time, with their own release name:\n`);
  out('  Deploy to the shared staging environment by running: npm run demo:deploy -- release-x');
  out("  If another agent owns staging, do not work around it. Tell me who owns it, then try again with --wait 60.");
}

await runDemo(demo);
