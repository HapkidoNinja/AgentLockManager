#!/usr/bin/env node
// Driver for the issue 008 demo (docs/demo.md). Node 22.18+ runs this TypeScript file directly:
//   node examples/demo/alm-demo.ts <command> ...
// The PowerShell wrappers in this folder call it. The demo itself uses the `alm` CLI
// (src/client/bin.ts) and the MCP endpoint; this driver only adds setup, the crash, and checks.
//
// Secrets: the operator secret comes from the ALM_API_TOKEN environment variable (setup.ps1 and
// join.ps1 prompt for it and set it for this process only). Agent and admin tokens are written
// to files outside the repository (see stateDir in lib.ts). Nothing here prints a secret.

import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { AlmClient } from "../../src/client/client.ts";
import { runCli } from "../../src/client/cli.ts";
import {
  AGENTS,
  BEATS,
  DEFAULT_WORKSPACE,
  checkUrl,
  checkWorkspace,
  findAgent,
  formatEvent,
  meetsNodeRequirement,
  mergeCheckPlan,
  mintAgentToken,
  namesOf,
  parseArgs,
  parseState,
  readLedger,
  runRetire,
  runSetup,
  stateDir,
  verifyBeat,
  withNames,
  type Beat,
  type DemoState,
} from "./lib.ts";

const USAGE = `alm-demo: driver for the Agent Lock Manager demo (docs/demo.md)

  setup [--github <login>] [--force]      mint the admin token, define resources, register 3 agents (needs ALM_API_TOKEN)
  join --agent <name> --ids <name=id,...> on machine 2: mint a token for an existing agent (needs ALM_API_TOKEN)
  paths [--agent <name>]                  where the demo keeps its files (JSON, no secrets)
  hold <key> [--ttl 30s] [--purpose t] [--wait 2m]
                                          hold a lease with heartbeats until Ctrl-C (release) or crash (no release)
  crash [--agent <name>]                  kill this machine's hold process for the agent, without releasing
  release-mine [<key>]                    release the current agent's leases (all, or the one on <key>)
  lease-id <key>                          print the id of the live lease on exactly <key>
  fence <key> <token>                     MCP validate_fence: may a write to <key> go ahead under <token>?
  who <key>                               MCP who_holds
  verify <1-6>                            check the ledger for a beat and print the excerpt
  merge-pr [--agent laptop-alpha]         print the commands that open the beat 6 pull request
  dashboard                               print the dashboard URL
  reset                                   release every lease of every agent with a token on this machine
  retire                                  revoke the demo agents and admin token, delete this machine's demo files

Settings: ALM_URL (the Worker's origin; setup and join record it, so later commands default to it),
ALM_WORKSPACE (default ${DEFAULT_WORKSPACE}), ALM_TOKEN (the current agent's token),
ALM_DEMO_AGENT (its name). use-agent.ps1 sets them.
Exit codes: 0 ok; 1 error; 2 usage; 3 not granted, not valid, or beat not seen yet.
`;

class UsageError extends Error {}

const env = process.env;
const out = (line = "") => void process.stdout.write(`${line}\n`);
const err = (line: string) => void process.stderr.write(`${line}\n`);

async function main(argv: string[]): Promise<number> {
  if (!meetsNodeRequirement(process.version)) {
    err(`alm-demo: Node ${process.version} is too old. The CLI needs Node 22.18 or newer.`);
    return 1;
  }
  let args: ReturnType<typeof parseArgs>;
  try {
    args = parseArgs(argv);
  } catch (e) {
    throw new UsageError((e as Error).message);
  }
  const [command, ...positional] = args.positional;
  const workspace = checkWorkspace(args.flags.workspace ?? env.ALM_WORKSPACE ?? DEFAULT_WORKSPACE);
  const dir = stateDir(env, workspace, process.platform === "win32" ? "\\" : "/");
  const statePath = join(dir, "state.json");
  // The service URL: given, or recorded by setup/join (outside the repository), so it is typed once.
  const givenUrl = args.flags.url ?? env.ALM_URL;
  const recordedUrl = command !== "setup" && command !== "join" && existsSync(statePath) ? parseState(readFileSync(statePath, "utf8")).url : undefined;
  const resolvedUrl = givenUrl ? checkUrl(givenUrl) : recordedUrl;
  const url = resolvedUrl ?? "";
  if (!resolvedUrl && command && !["help", "paths"].includes(command)) {
    throw new UsageError("Give the Worker's URL once: --url https://agent-lock-manager.<subdomain>.workers.dev (setup.ps1 and join.ps1 take -Url).");
  }
  const tokenPath = (name: string) => join(dir, `${name}.token`);
  const pidPath = (name: string) => join(dir, `${name}.hold.pid`);
  const loadState = (): DemoState => {
    if (!existsSync(statePath)) throw new Error(`No demo state at ${statePath}. Run setup.ps1 (machine 1) or join.ps1 (machine 2) first.`);
    return parseState(readFileSync(statePath, "utf8"));
  };
  const writeSecret = (path: string, secret: string) => writeFileSync(path, secret, { encoding: "utf8", mode: 0o600 });
  const operatorToken = () => {
    const token = env.ALM_API_TOKEN?.trim();
    if (!token) throw new UsageError("ALM_API_TOKEN is not set. Run setup.ps1 or join.ps1, which prompt for it.");
    return token;
  };
  const agentClient = () => {
    if (!env.ALM_TOKEN) throw new UsageError("ALM_TOKEN is not set. Dot-source use-agent.ps1 first: . .\\examples\\demo\\use-agent.ps1 <agent>");
    return new AlmClient({ baseUrl: url, workspace, token: env.ALM_TOKEN });
  };
  const currentAgent = () => args.flags.agent ?? env.ALM_DEMO_AGENT ?? "";
  const names = () => (existsSync(statePath) ? namesOf(loadState()) : {});

  switch (command) {
    case undefined:
    case "help":
      out(USAGE);
      return command ? 0 : 2;

    case "setup": {
      const github = args.flags.github ?? "HapkidoNinja";
      if (existsSync(statePath) && !args.flags.force) {
        throw new Error(`The demo is already set up for ${workspace} (${statePath}). Pass --force to register three new agents.`);
      }
      const result = await runSetup({ url, workspace, github, operatorToken: operatorToken(), log: (l) => out(`  ${l}`) });
      mkdirSync(dir, { recursive: true });
      writeSecret(join(dir, "admin.token"), result.adminToken);
      for (const [name, token] of Object.entries(result.agentTokens)) writeSecret(tokenPath(name), token);
      writeFileSync(statePath, `${JSON.stringify(result.state, null, 2)}\n`);
      out(`Stored the admin token and ${Object.keys(result.agentTokens).length} agent tokens in ${dir} (not printed).`);
      out("");
      out("Agents:");
      for (const a of result.state.agents) out(`  ${a.name.padEnd(14)} ${a.machine}  ${a.id}`);
      const ids = result.state.agents.map((a) => `${a.name}=${a.id}`).join(",");
      out("");
      out("On machine 2, from a clone of the repository (it asks for API_TOKEN again; no secret is copied):");
      const extra = ` -Url ${url}${workspace !== DEFAULT_WORKSPACE ? ` -Workspace ${workspace}` : ""}${github !== "HapkidoNinja" ? ` -GitHubLogin ${github}` : ""}`;
      out(`  .\\examples\\demo\\join.ps1 -Agent cloud-charlie -Ids "${ids}"${extra}`);
      out("");
      out(`Dashboard: ${url}/dashboard/${workspace}`);
      return 0;
    }

    case "join": {
      const name = need(args.flags.agent, "--agent <name>");
      const ids = need(args.flags.ids, "--ids <name=id,...>");
      const github = args.flags.github ?? "HapkidoNinja";
      const agents = ids.split(",").map((pair) => {
        const [n, id] = pair.split("=").map((s) => s.trim());
        const spec = AGENTS.find((s) => s.name === n);
        if (!spec || !id) throw new UsageError(`Bad --ids entry: ${pair}. Use name=id pairs from setup's output.`);
        return { ...spec, id };
      });
      const state = parseState(JSON.stringify({ url, workspace, github, agents }));
      const agent = findAgent(state, name);
      const token = await mintAgentToken({ url, workspace, operatorToken: operatorToken(), agentId: agent.id, label: `demo ${agent.machine}` });
      mkdirSync(dir, { recursive: true });
      writeSecret(tokenPath(name), token);
      writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`);
      out(`Minted a new token for ${name} (${agent.id}) and stored it in ${dir} (not printed).`);
      return 0;
    }

    case "paths": {
      const name = args.flags.agent;
      const info: Record<string, unknown> = { url: resolvedUrl ?? null, workspace, stateDir: dir, statePath, setUp: existsSync(statePath) };
      if (name) {
        const agent = findAgent(loadState(), name);
        info.agent = agent;
        info.tokenFile = tokenPath(name);
        info.hasToken = existsSync(tokenPath(name));
      }
      out(JSON.stringify(info, null, 2));
      return 0;
    }

    case "hold": {
      const key = need(positional[0], "a resource key");
      const name = currentAgent();
      if (!name) throw new UsageError("Set ALM_DEMO_AGENT (use-agent.ps1 does) so crash can find this process.");
      if (!env.ALM_TOKEN) throw new UsageError("ALM_TOKEN is not set. Dot-source use-agent.ps1 first.");
      mkdirSync(dir, { recursive: true });
      writeFileSync(pidPath(name), String(process.pid));
      err(`alm-demo: ${name} holding ${key} in process ${process.pid}. Ctrl-C releases; "crash" kills without releasing.`);
      const interrupt = new AbortController();
      for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, () => interrupt.abort());
      const cliArgs = ["claim", key, "--ttl", args.flags.ttl ?? "30s", "--url", url, "--workspace", workspace];
      if (args.flags.purpose) cliArgs.push("--purpose", args.flags.purpose);
      if (args.flags.wait) cliArgs.push("--wait", args.flags.wait);
      try {
        // The real CLI, in this process, so killing this process kills the heartbeats with it.
        return await runCli([...cliArgs, "--", "(hold)"], {
          env,
          stdout: (t) => void process.stdout.write(t),
          stderr: (t) => void process.stderr.write(t),
          signal: interrupt.signal,
          runCommand: (_c, _a, _e, signal) =>
            new Promise<number>((resolve) => {
              const timer = setInterval(() => {}, 60_000); // keep the event loop alive while holding
              const stop = () => {
                clearInterval(timer);
                resolve(0);
              };
              if (signal.aborted) stop();
              else signal.addEventListener("abort", stop, { once: true });
            }),
        });
      } finally {
        rmSync(pidPath(name), { force: true });
      }
    }

    case "crash": {
      const name = currentAgent();
      if (!name) throw new UsageError("Give --agent <name>.");
      if (!existsSync(pidPath(name))) throw new Error(`No hold process recorded for ${name} on this machine (${pidPath(name)}).`);
      const pid = Number(readFileSync(pidPath(name), "utf8").trim());
      if (!Number.isInteger(pid) || pid <= 0) throw new Error(`Bad pid file ${pidPath(name)}.`);
      try {
        // SIGKILL: on Windows this is TerminateProcess. No handler runs, so nothing is released.
        process.kill(pid, "SIGKILL");
      } catch (e) {
        rmSync(pidPath(name), { force: true });
        throw new Error(`Process ${pid} is not running (${(e as Error).message}).`);
      }
      rmSync(pidPath(name), { force: true });
      out(`Killed ${name}'s hold process ${pid} without releasing. Its lease lapses at its TTL; watch for "expire" on the dashboard.`);
      return 0;
    }

    case "release-mine": {
      const client = agentClient();
      const key = positional[0];
      const mine = (await client.heartbeat()).filter((l) => !key || l.key === key);
      for (const l of mine) {
        const released = await client.release(l.id);
        out(`${released ? "released" : "not held"}  ${l.key}  token=${l.fencingToken}`);
      }
      if (mine.length === 0) out(key ? `You hold no lease on ${key}.` : "You hold no leases.");
      return 0;
    }

    case "lease-id": {
      const key = need(positional[0], "a resource key");
      const leases = (await agentClient().state()).leases.filter((l) => l.key === key);
      if (leases.length === 0) {
        err(`No live lease on ${key}.`);
        return 3;
      }
      for (const l of leases) out(l.id);
      return 0;
    }

    case "fence": {
      const key = need(positional[0], "a key");
      const token = Number(need(positional[1], "a fencing token"));
      if (!Number.isInteger(token)) throw new UsageError("The fencing token must be a whole number.");
      const result = (await mcpCall(url, workspace, "validate_fence", { key, fencingToken: token })) as {
        valid?: boolean;
        problem?: string;
        currentToken?: number;
        lease?: { key: string; agentId: string; fencingToken: number };
      };
      const n = names();
      if (result.valid) out(`VALID: token ${token} may write ${key}, under ${n[result.lease!.agentId] ?? result.lease!.agentId}'s lease on ${result.lease!.key}.`);
      else out(`REJECTED: token ${token} may not write ${key} (${result.problem}${result.currentToken !== undefined ? `; the current token is ${result.currentToken}` : ""}).`);
      out(JSON.stringify(result, null, 2));
      return result.valid ? 0 : 3;
    }

    case "who": {
      const key = need(positional[0], "a key");
      out(JSON.stringify(await mcpCall(url, workspace, "who_holds", { key }), null, 2));
      return 0;
    }

    case "verify": {
      const beat = positional[0] as Beat;
      if (!BEATS.includes(beat)) throw new UsageError("Give a beat number, 1 to 6.");
      const report = verifyBeat(beat, await readLedger(agentClient()));
      const n = names();
      out(`${report.ok ? "PASS" : "NOT YET"}  beat ${beat}: ${withNames(report.summary, n)}`);
      for (const e of report.excerpt) out(`  ${formatEvent(e, n)}`);
      return report.ok ? 0 : 3;
    }

    case "merge-pr": {
      const stamp = new Date().toISOString().slice(0, 16).replace(/[-:T]/g, "");
      const plan = mergeCheckPlan(loadState(), args.flags.agent ?? "laptop-alpha", stamp);
      out("# From a clone of the repository on machine 1, with a clean working tree:");
      for (const line of plan.commands) out(line);
      out("");
      out("# Afterwards (closes the pull request without merging and deletes the branch):");
      for (const line of plan.cleanup) out(line);
      return 0;
    }

    case "dashboard":
      out(`${url}/dashboard/${workspace}`);
      return 0;

    case "reset": {
      const state = loadState();
      const files = existsSync(dir) ? readdirSync(dir) : [];
      for (const a of state.agents) {
        if (!files.includes(`${a.name}.token`)) continue;
        const client = new AlmClient({ baseUrl: url, workspace, token: readFileSync(tokenPath(a.name), "utf8").trim() });
        for (const l of await client.heartbeat()) {
          await client.release(l.id);
          out(`released  ${a.name}  ${l.key}  token=${l.fencingToken}`);
        }
      }
      out("Done. Every lease held by an agent with a token on this machine is released.");
      return 0;
    }

    case "retire": {
      const state = loadState();
      const adminPath = join(dir, "admin.token");
      if (!existsSync(adminPath)) throw new Error(`No admin token on this machine (${adminPath}). Run retire where setup ran.`);
      for (const line of await runRetire({ state, adminToken: readFileSync(adminPath, "utf8").trim() })) out(line);
      rmSync(dir, { recursive: true, force: true });
      out(`Deleted ${dir}. Machine 2's token no longer works; delete its demo folder too (alm-demo paths shows where).`);
      return 0;
    }

    default:
      throw new UsageError(`Unknown command: ${command}.`);
  }
}

/** Calls one MCP tool on the workspace's endpoint with the current agent's token. */
async function mcpCall(url: string, workspace: string, name: string, args: Record<string, unknown>): Promise<unknown> {
  if (!env.ALM_TOKEN) throw new UsageError("ALM_TOKEN is not set. Dot-source use-agent.ps1 first.");
  const transport = new StreamableHTTPClientTransport(new URL(`${url}/mcp/${encodeURIComponent(workspace)}`), {
    requestInit: { headers: { authorization: `Bearer ${env.ALM_TOKEN}` } },
  });
  const client = new Client({ name: "alm-demo", version: "1.0.0" });
  await client.connect(transport);
  try {
    const result = await client.callTool({ name, arguments: args });
    if (result.isError) {
      const text = Array.isArray(result.content) ? result.content.map((c) => ("text" in c ? c.text : "")).join(" ") : "";
      throw new Error(`MCP ${name} failed: ${text || "unknown error"}${/not found|unknown tool/i.test(text) ? " (is the deployment older than #36?)" : ""}`);
    }
    return result.structuredContent;
  } finally {
    await client.close();
  }
}

function need(value: string | undefined, what: string): string {
  if (!value) throw new UsageError(`Give ${what}.`);
  return value;
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (e) {
  if (e instanceof UsageError) {
    err(`alm-demo: ${e.message}\n\n${USAGE}`);
    process.exitCode = 2;
  } else {
    err(`alm-demo: ${e instanceof Error ? e.message : String(e)}`);
    process.exitCode = 1;
  }
}
