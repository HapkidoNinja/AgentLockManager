#!/usr/bin/env node
// Node entry point for the `alm` CLI: wires process I/O, child processes and signals into runCli.
// From a clone: `node src/client/bin.ts` (Node 22.18 or newer runs TypeScript directly) or `npm run alm -- ...`.
// Released: `npm run build:cli` compiles it to plain JavaScript (dist/client/bin.js), which runs on Node 20 or newer.
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { parse } from "node:path";
import { fileURLToPath } from "node:url";
import { runCli } from "./cli.ts";
import { SENDER, SENDER_LIMIT_MS, sendSignOff } from "./hook.ts";

// `alm hook pretooluse` must fail closed: Claude Code lets a tool call through when a hook exits
// with anything but 0 or 2, so any crash in this process becomes exit 2 with the reason on stderr.
// `alm hook sessionend` must never fail the end of a session, so there a crash becomes exit 0.
const hook = process.argv[2] === "hook";
const sessionEnd = hook && process.argv[3] === "sessionend";
if (hook && process.argv[3] === SENDER) {
  // The process that `alm hook sessionend` leaves behind. It ends by a kill and not by process.exit, which would wait for a
  // name lookup that hangs. It has no output, and nobody reads how it ended.
  const end = () => process.kill(process.pid, "SIGKILL");
  process.on("uncaughtException", end);
  process.on("unhandledRejection", end);
  setTimeout(end, SENDER_LIMIT_MS);
  // It starts in the user's project, and Windows cannot delete a folder that a process works in. So it leaves, for the one folder
  // that is always there and in nobody's project. Not with spawn's `cwd`: execArgv may name a loader relative to the project.
  try {
    process.chdir(parse(process.execPath).root);
  } catch {
    // The sign-off matters more.
  }
  await sendSignOff(process.env);
  end();
}
if (hook) {
  const die = (error: unknown) => {
    if (sessionEnd) {
      process.stderr.write(`Agent Lock Manager did not sign this agent off: the hook crashed (${error instanceof Error ? error.message : String(error)}).\n`);
      process.exit(0);
    }
    process.stderr.write(`Agent Lock Manager blocked the tool call: the hook crashed (${error instanceof Error ? error.message : String(error)}). Fail closed.\n`);
    process.exit(2);
  };
  process.on("uncaughtException", die);
  process.on("unhandledRejection", die);
}

// package.json sits two levels above this file both in the repo (src/client) and in the built package (dist/client).
let version = "unknown";
try {
  version = (JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version: string }).version;
} catch {
  // Only `alm --version` needs it.
}

const interrupt = new AbortController();
for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, () => interrupt.abort());
// Closing the terminal window sends this, and without a listener it ends the process at once: before the sender runs.
if (sessionEnd) process.on("SIGHUP", () => undefined);

const readStdin = (): Promise<string> =>
  new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    process.stdin.on("data", (c: Buffer) => chunks.push(c));
    process.stdin.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    process.stdin.on("error", reject);
  });

const code = await runCli(process.argv.slice(2), {
  env: process.env,
  stdout: (text) => void process.stdout.write(text),
  stderr: (text) => void process.stderr.write(text),
  signal: interrupt.signal,
  version,
  stdin: readStdin,
  startSender: () =>
    new Promise<void>((resolve, reject) => {
      // Detached: it outlives this process and the terminal, and gets no signal when the window closes. The token goes with the
      // environment, never on the command line, which other users of the machine can read.
      const child = spawn(process.execPath, [...process.execArgv, fileURLToPath(import.meta.url), "hook", SENDER], { detached: true, windowsHide: true, stdio: "ignore" });
      child.once("spawn", resolve);
      child.once("error", reject);
      child.unref();
    }),
  runCommand: (command, args, extraEnv, signal) =>
    new Promise<number>((resolve, reject) => {
      // No shell: the arguments after `--` are passed through as they are.
      const child = spawn(command, args, { env: { ...process.env, ...extraEnv }, stdio: "inherit" });
      const stop = () => child.kill("SIGTERM");
      if (signal.aborted) stop();
      else signal.addEventListener("abort", stop, { once: true });
      child.on("error", reject);
      child.on("close", (exitCode, killedBy) => {
        signal.removeEventListener("abort", stop);
        resolve(exitCode ?? (killedBy ? 128 : 1));
      });
    }),
});
process.exitCode = code;
// The hook answers at once: a pending socket must not keep Claude Code waiting.
if (hook) process.exit(code);
