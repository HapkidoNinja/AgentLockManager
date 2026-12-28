#!/usr/bin/env node
// Node entry point for the `alm` CLI: wires process I/O, child processes and signals into runCli.
// From a clone: `node src/client/bin.ts` (Node 22.18 or newer runs TypeScript directly) or `npm run alm -- ...`.
// Released: `npm run build:cli` compiles it to plain JavaScript (dist/client/bin.js), which runs on Node 20 or newer.
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { runCli } from "./cli.ts";

// `alm hook pretooluse` must fail closed: Claude Code lets a tool call through when a hook exits
// with anything but 0 or 2, so any crash in this process becomes exit 2 with the reason on stderr.
// `alm hook sessionend` must never fail the end of a session, so there a crash becomes exit 0.
const hook = process.argv[2] === "hook";
const sessionEnd = hook && process.argv[3] === "sessionend";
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
// Closing the terminal window sends this, and without a listener it ends the process at once: before the sign-off is sent.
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
