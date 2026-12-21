#!/usr/bin/env node
// Node entry point for the `alm` CLI: wires process I/O, child processes and signals into runCli.
// From a clone: `node src/client/bin.ts` (Node 22.18 or newer runs TypeScript directly) or `npm run alm -- ...`.
// Released: `npm run build:cli` compiles it to plain JavaScript (dist/client/bin.js), which runs on Node 20 or newer.
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { runCli } from "./cli.ts";

// package.json sits two levels above this file both in the repo (src/client) and in the built package (dist/client).
const { version } = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version: string };

const interrupt = new AbortController();
for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, () => interrupt.abort());

const code = await runCli(process.argv.slice(2), {
  env: process.env,
  stdout: (text) => void process.stdout.write(text),
  stderr: (text) => void process.stderr.write(text),
  signal: interrupt.signal,
  version,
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
