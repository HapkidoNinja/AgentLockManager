#!/usr/bin/env node
// Node entry point for the `alm` CLI: wires process I/O, child processes and signals into runCli.
// Run with `node src/client/bin.ts` (Node 22.18 or newer runs TypeScript directly) or `npm run alm -- ...`.
import { spawn } from "node:child_process";
import { runCli } from "./cli.ts";

const interrupt = new AbortController();
for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, () => interrupt.abort());

const code = await runCli(process.argv.slice(2), {
  env: process.env,
  stdout: (text) => void process.stdout.write(text),
  stderr: (text) => void process.stderr.write(text),
  signal: interrupt.signal,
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
