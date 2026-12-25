/// <reference types="node" />
// What the partner demos share (docs/partner-demo.md): a private copy of the service on this
// machine, and a runner that cleans up. The service is wrangler dev on 127.0.0.1 with a throwaway
// secret and an empty database in a temporary folder. It calls no deployment, needs no account and
// reads no settings from .dev.vars.

import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { meetsNodeRequirement } from "../demo/lib.ts";
import { parseDemoArgs, type Check, type DemoArgs } from "./lib.ts";

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export const color = process.stdout.isTTY && !process.env.NO_COLOR;
export const paint = (code: string, text: string) => (color ? `\x1b[${code}m${text}\x1b[0m` : text);
export const out = (text = "") => void process.stdout.write(`${text}\n`);
export type Cleanup = (() => void | Promise<void>)[];

export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.on("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address() as { port: number };
      s.close(() => resolve(port));
    });
  });
}

export class Service {
  readonly url: string;
  private readonly child: ChildProcess;
  private log = "";
  private ended = false;

  /** `config`: another wrangler configuration than the repository's own. */
  constructor(port: number, dir: string, secret: string, config?: string) {
    this.url = `http://127.0.0.1:${port}`;
    const envFile = join(dir, "service.env"); // given explicitly, so wrangler does not read .dev.vars
    writeFileSync(envFile, `API_TOKEN=${secret}\n`, { mode: 0o600 });
    const wrangler = join(dirname(createRequire(import.meta.url).resolve("wrangler/package.json")), "bin/wrangler.js");
    this.child = spawn(
      process.execPath,
      [wrangler, "dev", "--ip", "127.0.0.1", "--port", String(port), "--inspector-port", "0", "--persist-to", join(dir, "state"), "--env-file", envFile, "--show-interactive-dev-session=false", ...(config ? ["--config", config] : [])],
      // A process group of its own, so stop() can end wrangler and the runtime it starts.
      { cwd: ROOT, env: { ...process.env, WRANGLER_SEND_METRICS: "false" }, stdio: ["ignore", "pipe", "pipe"], detached: process.platform !== "win32" },
    );
    for (const s of [this.child.stdout, this.child.stderr]) s?.on("data", (d: Buffer) => (this.log = (this.log + d).slice(-8000)));
    this.child.on("exit", () => (this.ended = true));
  }

  async ready(timeoutMs = 90_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline && !this.ended) {
      const health = await fetch(`${this.url}/health`).then((r) => r.json() as Promise<{ secured?: boolean }>, () => undefined);
      if (health?.secured) return;
      await sleep(250);
    }
    throw new Error(`The local service did not start.\n${this.log}`);
  }

  async stop(): Promise<void> {
    if (this.ended || !this.child.pid) return;
    const gone = new Promise((r) => this.child.once("exit", r));
    if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(this.child.pid), "/T", "/F"], { stdio: "ignore" });
    else process.kill(-this.child.pid, "SIGTERM");
    await Promise.race([gone, sleep(5000)]);
  }
}

/** Deletes a demo's folder. A folder that can't be deleted is reported, and does not change the demo's result. */
export async function removeFolder(dir: string, remove: () => Promise<void> = () => rm(dir, { recursive: true, force: true }), waitMs = 10_000): Promise<void> {
  const deadline = Date.now() + waitMs; // Windows can hold a stopped program's files for a while
  for (;;) {
    try {
      return await remove();
    } catch (e) {
      if (Date.now() < deadline) {
        await sleep(250);
        continue;
      }
      console.error(`Could not delete the temporary folder (${(e as NodeJS.ErrnoException).code ?? String(e)}). You can delete it yourself: ${dir}`);
      return;
    }
  }
}

export type Demo = (args: DemoArgs, port: number, dir: string, cleanup: Cleanup) => Promise<Check[]>;

/** Runs a demo in a temporary folder and always cleans up. The exit code is 0 only if every check passed. */
export async function runDemo(demo: Demo): Promise<void> {
  try {
    process.exitCode = await run(demo);
  } catch (e) {
    console.error(`The demo stopped: ${e instanceof Error ? e.message : String(e)}`);
    process.exitCode = 1;
  }
}

async function run(demo: Demo): Promise<number> {
  if (!meetsNodeRequirement(process.version)) {
    console.error(`This demo needs Node 22.18 or newer. This is ${process.version}.`);
    return 2;
  }
  let args: ReturnType<typeof parseDemoArgs>;
  try {
    args = parseDemoArgs(process.argv.slice(2));
  } catch (e) {
    console.error((e as Error).message);
    return 2;
  }
  const dir = mkdtempSync(join(tmpdir(), "alm-partner-demo-"));
  const cleanup: Cleanup = [];
  let cleaned: Promise<void> | undefined;
  const clean = () =>
    (cleaned ??= (async () => {
      for (const step of cleanup.reverse()) await step();
      await removeFolder(dir);
    })());
  for (const sig of ["SIGINT", "SIGTERM"] as const) process.once(sig, () => void clean().finally(() => process.exit(130)));
  try {
    const checks = await demo(args, args.port ?? (await freePort()), dir, cleanup);
    const failed = checks.filter((c) => !c.ok).length;
    out(failed ? `\n${failed} of ${checks.length} checks FAILED.` : `\nAll ${checks.length} checks passed.`);
    return failed ? 1 : 0;
  } finally {
    await clean();
  }
}
