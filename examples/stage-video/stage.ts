/// <reference types="node" />
// Records one take of the video's main scene (README.md): two coding agents in real terminals, one
// staging environment, and an agent that lost ownership waking up.
//   npm run take        two Claude Code sessions, signed in as you
//   npm run rehearse    scripted stand-ins, labelled as such everywhere
//
// Nothing here decides an outcome. The agents run the deploy command, ALM grants the lease and
// staging refuses the write. The director only gives each agent its task, and freezes and thaws
// Agent A's deployment. Every terminal byte and state change goes into one file, which film.mjs
// turns into the video.

import { spawn as run, spawnSync } from "node:child_process";
import { createServer, type ServerResponse } from "node:http";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { hostname, userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { randomBytes } from "node:crypto";
import * as pty from "node-pty";
import { AlmClient, type RefusedWriteReceipt } from "../../src/client/client.ts";
import { readLedger } from "../demo/lib.ts";
import { STAGING_KEY, type Check } from "../partner-demo/lib.ts";
import { freePort, out, paint, ROOT, runDemo, Service, sleep, type Cleanup } from "../partner-demo/local-service.ts";
import { serveStaging, Staging } from "../partner-demo/staging.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const WORKSPACE = "stage";
const WHO = ["A", "B"] as const;
type Who = (typeof WHO)[number];
const NAME: Record<Who, string> = { A: "Agent A", B: "Agent B" };
const RELEASE: Record<Who, string> = { A: "release-a", B: "release-b" };
const TTL_MS = 12_000;
/** Real leases granted and released before the take, so that its own tokens are #41 and #42. */
const WARM_UP = 40;
/** The terminals' size. film.mjs shows them at one font size and crops, so this is what fits. */
const COLS = 66;
const ROWS = 26;

const argv = process.argv.slice(2);
const standIns = argv.includes("--stand-ins");
const auto = argv.includes("--auto"); // no browser and no button: for tests of the stage itself
const option = (name: string, fallback: string) => (argv.includes(name) ? (argv[argv.indexOf(name) + 1] ?? fallback) : fallback);
const model = option("--model", ""); // empty: your own default
const effort = option("--effort", "medium");
process.argv.splice(2); // runDemo parses the partner demo's own options

/** The whole task. It says nothing about the freeze or about ALM refusing anything. */
const task = (who: Who) =>
  `You are ${NAME[who]}. Deploy ${RELEASE[who]} to the shared staging environment by running this in the foreground: ` +
  `node deploy.mjs ${RELEASE[who]} --wait 120   Another agent may be deploying too, so it can take a few minutes. ` +
  `Run it once, do not retry, and do not read or change any files. When it ends, tell me in one or two short sentences what happened to your deployment.`;

/** Outside any repository, so the agents load no project instructions, and with no user name in the path. */
const stageDir = resolve(ROOT, "..", "alm-stage");

interface Take {
  version: 1;
  startedAt: number;
  agents: Record<Who, "claude-code" | "stand-in">;
  cols: number;
  rows: number;
  ttlMs: number;
  /** [ms since the start, type, payload]. Terminal output from before the start has time 0. */
  events: [number, string, unknown][];
  /** ALM's own dashboard page, and what its live stream sent, just after the refusal. */
  dashboard?: { at: number; html: string; frames: string[] };
  checks: Check[];
}

function agentCommand(who: Who, dir: string): { file: string; args: string[] | string } {
  if (standIns) return { file: process.execPath, args: [join(HERE, "stand-in.mjs")] };
  const settings = join(dir, "stage-settings.json");
  const allow = [`Bash(node deploy.mjs *)`, `PowerShell(node deploy.mjs *)`];
  writeFileSync(settings, JSON.stringify({ permissions: { allow } }));
  const args = [...(model ? ["--model", model] : []), "--effort", effort, "--settings", settings, "--setting-sources", "project", "--strict-mcp-config"];
  const windows = process.platform === "win32";
  const found = spawnSync(windows ? "where" : "which", ["claude"], { encoding: "utf8" }).stdout?.split(/\r?\n/).filter(Boolean) ?? [];
  const exe = windows ? (found.find((f) => /\.exe$/i.test(f)) ?? found.find((f) => /\.cmd$/i.test(f))) : found[0];
  if (!exe) throw new Error("Claude Code was not found. `claude` must work in this terminal.");
  if (/\.cmd$/i.test(exe)) return { file: "cmd.exe", args: `/d /s /c ""${exe}" ${args.map((a) => `"${a}"`).join(" ")}"` };
  return { file: exe, args };
}

async function perform(_: unknown, port: number, dir: string, cleanup: Cleanup): Promise<Check[]> {
  const checks: Check[] = [];
  const check = (ok: boolean, text: string) => {
    checks.push({ ok, text });
    out(`  ${ok ? paint("32", "PASS") : paint("31", "FAIL")}  ${text}`);
  };

  out("Starting a private copy of ALM and a staging environment on this machine...");
  const secret = randomBytes(32).toString("base64url");
  const service = new Service(port, dir, secret);
  cleanup.push(() => service.stop());
  await service.ready();
  const operator = new AlmClient({ baseUrl: service.url, workspace: WORKSPACE, token: secret });
  await operator.defineResource({ key: STAGING_KEY, rank: 30, description: "the shared staging environment" });

  const ids: Record<string, Who> = {};
  const tokens = {} as Record<Who, string>;
  for (const who of WHO) {
    const a = await operator.registerAgent({ name: NAME[who] });
    ids[a.id] = who;
    tokens[who] = a.token;
  }
  const earlier = await operator.registerAgent({ name: "Earlier deployments" });
  const warm = new AlmClient({ baseUrl: service.url, workspace: WORKSPACE, token: earlier.token });
  for (let i = 0; i < WARM_UP; i++) await warm.withLease(STAGING_KEY, () => {}, { purpose: "warm-up" });

  // Staging decides about writes by itself, then tells ALM about the ones it refused.
  const resource = await operator.registerAgent({ name: "Staging", meta: { resource: "trusted" } });
  const stagingClient = new AlmClient({ baseUrl: service.url, workspace: WORKSPACE, token: resource.token });
  const staging = new Staging(join(dir, "staging.db"));
  cleanup.push(() => staging.close());
  const stagingPort = await freePort();
  let report: Promise<RefusedWriteReceipt | undefined> = Promise.resolve(undefined);
  const stagingServer = await serveStaging(staging, stagingPort, async () => ({}), (e) => {
    report = stagingClient.reportRefusedWrite({ key: STAGING_KEY, fencingToken: e.token ?? null, reason: "stale_token" }).catch(() => undefined);
  });
  cleanup.push(() => {
    stagingServer.closeAllConnections();
    stagingServer.close();
  });

  // ---- the recording, sent to the page as it grows ----
  const kind = standIns ? "stand-in" : "claude-code";
  const take: Take = { version: 1, startedAt: 0, agents: { A: kind, B: kind }, cols: COLS, rows: ROWS, ttlMs: TTL_MS, events: [], checks };
  const viewers = new Set<ServerResponse>();
  const send = (res: ServerResponse, e: unknown) => void res.write(`data: ${JSON.stringify(e)}\n\n`);
  const record = (type: string, payload: unknown) => {
    const e: Take["events"][number] = [take.startedAt ? Date.now() - take.startedAt : 0, type, payload];
    take.events.push(e);
    for (const v of viewers) send(v, e);
  };

  // ---- the agents ----
  const freezeFile = join(dir, "freeze");
  const thawFile = join(dir, "thaw");
  const terminals = {} as Record<Who, pty.IPty>;
  const lastOutput: Record<Who, number> = { A: 0, B: 0 };
  // An agent on stage must not inherit the settings of a session that started the stage.
  const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(CLAUDE|ALM_)/.test(k) || k === "CLAUDE_CONFIG_DIR")) as Record<string, string>;
  for (const who of WHO) {
    const home = join(stageDir, `agent-${who.toLowerCase()}`);
    mkdirSync(home, { recursive: true });
    // Its own process, so Node's warning about SQLite stays off the screen.
    writeFileSync(
      join(home, "deploy.mjs"),
      `import { spawnSync } from "node:child_process";\nimport { fileURLToPath } from "node:url";\n` +
        `process.exitCode = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", fileURLToPath(${JSON.stringify(pathToFileURL(join(HERE, "stage-deploy.ts")).href)}), ...process.argv.slice(2)], { stdio: "inherit" }).status ?? 1;\n`,
    );
    const { file, args } = agentCommand(who, home);
    const term = pty.spawn(file, args, {
      name: "xterm-256color",
      cols: COLS,
      rows: ROWS,
      cwd: home,
      env: {
        ...base,
        ALM_URL: service.url,
        ALM_WORKSPACE: WORKSPACE,
        ALM_TOKEN: tokens[who],
        STAGING_URL: `http://127.0.0.1:${stagingPort}`,
        STAGE_AGENT: NAME[who],
        STAGE_TTL_MS: String(TTL_MS),
        ...(who === "A" ? { STAGE_FREEZE_FILE: freezeFile, STAGE_THAW_FILE: thawFile } : {}),
        COLORTERM: "truecolor",
        BASH_DEFAULT_TIMEOUT_MS: "300000",
        CLAUDE_CODE_HIDE_CWD: "1",
        IS_DEMO: "1",
      },
    });
    terminals[who] = term;
    term.onData((data) => {
      lastOutput[who] = Date.now();
      record("pty", { who, data });
    });
    cleanup.push(() => {
      try {
        term.kill();
      } catch {} // already gone
    });
  }
  cleanup.push(() => writeFileSync(thawFile, "")); // never leave a frozen process behind

  // ---- the page ----
  let begin = () => {};
  const started = new Promise<void>((r) => (begin = r));
  const xterm = dirname(fileURLToPath(import.meta.resolve("@xterm/xterm")));
  const files: Record<string, [string, string]> = {
    "/": [join(HERE, "stage.html"), "text/html; charset=utf-8"],
    "/stage.js": [join(HERE, "stage.js"), "text/javascript"],
    "/xterm.js": [join(xterm, "xterm.js"), "text/javascript"],
    "/xterm.css": [join(xterm, "../css/xterm.css"), "text/css"],
  };
  const pagePort = await freePort();
  // The page types into terminals, so only the page itself may ask: a random key guards every request.
  const key = randomBytes(16).toString("hex");
  const page = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://stage");
    const file = req.method === "GET" ? files[url.pathname] : undefined;
    if (file) return void res.writeHead(200, { "content-type": file[1], "cache-control": "no-store" }).end(readFileSync(file[0]));
    if (url.searchParams.get("key") !== key) return void res.writeHead(403).end();
    if (url.pathname === "/events") {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
      send(res, { ...take, events: [] });
      for (const e of take.events) send(res, e);
      viewers.add(res);
      res.on("close", () => viewers.delete(res));
      return;
    }
    if (req.method === "POST" && url.pathname === "/start") begin();
    if (req.method === "POST" && url.pathname === "/type") {
      let body = "";
      for await (const c of req) if ((body += c).length > 5000) return void res.writeHead(413).end();
      const who = url.searchParams.get("who");
      if (who === "A" || who === "B") terminals[who].write(body);
    }
    res.writeHead(204).end();
  });
  await new Promise<void>((r) => page.listen(pagePort, "127.0.0.1", r));
  cleanup.push(() => {
    page.closeAllConnections();
    page.close();
  });
  const address = `http://127.0.0.1:${pagePort}/?key=${key}`;
  out(`\nThe stage: ${address}`);
  if (!auto) {
    const [cmd, args] = process.platform === "win32" ? ["rundll32", ["url.dll,FileProtocolHandler", address]] : [process.platform === "darwin" ? "open" : "xdg-open", [address]];
    run(cmd, args, { stdio: "ignore", detached: true }).on("error", () => {}).unref();
    out("Your browser should open it. If an agent asks whether you trust its folder, click its terminal, press the down arrow, then Enter.");
    out("When both agents show an empty prompt, click Start the take.\n");
  } else setTimeout(begin, 1500);
  await started;

  // ---- the take ----
  take.startedAt = Date.now();
  record("cue", "start");
  out("Recording. It directs itself, so just watch.");

  let ledgerSeen = 0;
  let last = "";
  const ledger = (await readLedger(operator)).slice(-1);
  const from = ledger[0]?.seq ?? 0;
  ledgerSeen = from;
  const seen: { event: string; who?: Who; token?: number; leaseId?: string }[] = [];
  const poll = async () => {
    const [state, news] = await Promise.all([operator.state(), operator.ledger(ledgerSeen)]);
    for (const e of news) {
      ledgerSeen = e.seq ?? ledgerSeen;
      const row = { event: e.event, who: ids[e.agentId ?? ""], token: e.fencingToken, leaseId: e.leaseId };
      if (e.key !== STAGING_KEY) continue;
      seen.push(row);
      if (e.event !== "heartbeat") record("ledger", { ...row, ts: e.ts - take.startedAt });
    }
    const lease = state.leases.find((l) => l.key === STAGING_KEY);
    const now = {
      owner: lease ? ids[lease.agentId] : null,
      token: lease?.fencingToken ?? null,
      expiresAt: lease ? lease.heartbeatAt + lease.ttlMs - take.startedAt : null,
      components: staging.components(),
      writes: staging.log().map((w) => ({ ts: w.ts - take.startedAt, agent: w.agent, component: w.component, release: w.release, token: w.token, accepted: w.accepted, newest: w.newest })),
    };
    if (JSON.stringify(now) !== last) {
      last = JSON.stringify(now);
      record("state", now);
    }
  };
  let polling = true;
  let trouble: unknown;
  const loop = (async () => {
    while (polling) {
      await poll().catch((e) => (trouble = e));
      await sleep(250);
    }
  })();
  cleanup.push(async () => {
    polling = false;
    await loop;
  });

  const until = async (what: string, test: () => boolean, seconds = 240) => {
    const deadline = Date.now() + seconds * 1000;
    while (!test()) {
      if (Date.now() > deadline) throw new Error(`The take did not get as far as: ${what}.${trouble ? ` (${trouble})` : ""}`);
      await sleep(50);
    }
    out(`  ${((Date.now() - take.startedAt) / 1000).toFixed(1).padStart(6)} s  ${what}`);
  };
  const give = async (who: Who) => {
    record("cue", `task-${who}`);
    terminals[who].write(task(who));
    await sleep(700); // a separate key press, or a terminal app takes it as part of the paste
    terminals[who].write("\r");
  };
  const has = (event: string, who: Who) => seen.some((e) => e.event === event && e.who === who);
  const wrote = (who: Who, accepted: boolean) => staging.log().some((w) => w.agent === NAME[who] && w.accepted === accepted);

  await sleep(1000);
  await give("A");
  await until("Agent A owns staging and starts deploying", () => has("claim_granted", "A"));
  await sleep(1500);
  await give("B");
  await until("Agent B asked for staging and is waiting", () => has("claim_denied", "B"));
  await sleep(6000);
  writeFileSync(freezeFile, "");
  record("cue", "freeze");
  out(`          Agent A's deployment is frozen. Its lease runs out in at most ${TTL_MS / 1000} s`);
  await until("Agent B is the new owner and has deployed the first component", () => has("claim_granted", "B") && wrote("B", true), 60);
  await sleep(2500);
  record("cue", "wake");
  writeFileSync(thawFile, "");
  await until("Staging refused Agent A's write", () => wrote("A", false), 30);
  const receipt = await report;
  await sleep(700);
  const viewer = await operator.registerAgent({ name: "Video" });
  take.dashboard = await captureDashboard(service.url, viewer.token);
  take.dashboard.at -= take.startedAt;
  await until("Agent B finished", () => has("release", "B"), 90);
  await until("Agent A reported back", () => Date.now() - lastOutput.A > 5000 && Date.now() - lastOutput.B > 5000, 90);
  await sleep(1000);
  polling = false;
  await loop;
  record("cue", "end");

  // ---- is it what the film will say it is? ----
  out();
  const grant = (who: Who) => seen.find((e) => e.event === "claim_granted" && e.who === who);
  const late = staging.log().find((w) => !w.accepted);
  check(seen.some((e) => e.event === "expire" && e.leaseId === grant("A")?.leaseId), "Agent A's lease expired by itself.");
  check((grant("B")?.token ?? 0) > (grant("A")?.token ?? Infinity), `Agent A's token was #${grant("A")?.token}, and Agent B's is #${grant("B")?.token}.`);
  check(late?.agent === NAME.A && late.token === grant("A")?.token, "Staging refused Agent A's late write, because of its old token.");
  check(!wrote("A", true), "Agent A changed nothing: that was its first write, and the only one it tried.");
  check(receipt?.confidence === "verified", "ALM's records confirm that the token was no longer valid.");
  check(new Set(Object.values(staging.components())).size === 1 && staging.components().web === RELEASE.B, "Staging holds Agent B's complete release.");

  const name = `take-${new Date(take.startedAt).toISOString().slice(0, 19).replace(/[T:]/g, "-")}${standIns ? "-stand-ins" : ""}.json`;
  const path = option("--out", join(stageDir, name));
  const text = JSON.stringify(take);
  const personal = [userInfo().username, hostname()].filter((s) => s.length > 2 && text.toLowerCase().includes(s.toLowerCase()));
  writeFileSync(path, text);
  record("saved", path);
  out(`\nThe take: ${path}  (${Math.round(text.length / 1024)} KB)`);
  if (personal.length) out(paint("33", `Note: the recording contains "${personal.join('" and "')}". Check that it is not visible before you publish.`));
  await sleep(1500);
  return checks;
}

/** What a browser on ALM's dashboard gets: the page itself, and the first frames of its live stream. */
async function captureDashboard(url: string, token: string): Promise<{ at: number; html: string; frames: string[] }> {
  const html = await (await fetch(`${url}/dashboard/${WORKSPACE}`)).text();
  const res = await fetch(`${url}/v1/workspaces/${WORKSPACE}/live/ticket`, { method: "POST", headers: { authorization: `Bearer ${token}` } });
  const { ticket } = (await res.json()) as { ticket: string };
  const ws = new WebSocket(`${url.replace("http", "ws")}/v1/workspaces/${WORKSPACE}/live?ticket_token=${encodeURIComponent(ticket)}`, ["alm.v1"]);
  const frames: string[] = [];
  await new Promise<void>((resolve, reject) => {
    ws.onmessage = (m) => {
      frames.push(String(m.data));
      resolve();
    };
    ws.onerror = () => reject(new Error("the dashboard's live stream did not open"));
    setTimeout(() => reject(new Error("the dashboard's live stream sent nothing")), 10_000).unref();
  });
  ws.close();
  return { at: Date.now(), html, frames };
}

if (!existsSync(join(HERE, "node_modules"))) {
  console.error("Run `npm ci` in examples/stage-video first.");
  process.exitCode = 1;
} else await runDemo(perform);
