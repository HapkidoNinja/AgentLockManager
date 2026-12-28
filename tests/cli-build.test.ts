/// <reference types="node" />
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runCli } from "../src/client/cli";

// docs/issues/081: the alm CLI ships as plain JavaScript. This packs it with scripts/pack-cli.mjs, as a
// release does, and runs the result with no TypeScript support.

const pkg = JSON.parse(readFileSync("package.json", "utf8")) as { version: string };

describe("built alm CLI", () => {
  let dir: string;
  let pkgDir: string;
  let bin: string;

  // One build for every test here. 60 s: it runs the real TypeScript compiler and npm pack, a few seconds alone and more on a busy machine.
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "alm build ")); // a space in the path must not break packing
    execFileSync(process.execPath, ["scripts/pack-cli.mjs", dir], { stdio: "pipe" });
    pkgDir = join(dir, "alm-cli");
    bin = join(pkgDir, "dist", "client", "bin.js");
  }, 60_000);
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("compiles to JavaScript that answers --version", () => {
    expect(readFileSync(bin, "utf8").startsWith("#!/usr/bin/env node")).toBe(true);
    for (const f of ["bin.js", "cli.js", "client.js"]) {
      expect(readFileSync(join(pkgDir, "dist", "client", f), "utf8")).not.toMatch(/from "\.[^"]*\.ts"/);
    }
    // --no-experimental-strip-types: prove the built file needs no TypeScript support.
    const run = spawnSync(process.execPath, ["--no-experimental-strip-types", bin, "--version"], { encoding: "utf8" });
    expect(run.status).toBe(0);
    expect(run.stdout.trim()).toBe(pkg.version);
  });

  // The same check CI runs on Linux, macOS and Windows: file list, contents, then a claim through the installed `alm`.
  it("installs from the tarball in an empty folder and runs", () => {
    const run = spawnSync(process.execPath, ["scripts/smoke-cli.mjs", join(dir, `agent-lock-manager-cli-${pkg.version}.tgz`)], { encoding: "utf8" });
    expect(run.stderr).toBe("");
    expect(run.status).toBe(0);
    expect(run.stdout).toContain(`ok: alm ${pkg.version}, 11 files`);
    expect(run.stdout).toContain("ok: the sign-off does not keep the project folder in use");
  }, 60_000); // npm install and about ten real node processes

  // docs/issues/082: the Claude Code hook must work from the built package, not only from sources.
  // A real `node dist/client/bin.js hook pretooluse` process, fed Claude Code's JSON on stdin,
  // against a local HTTP service that plays the heartbeat route.
  it("runs the PreToolUse hook from the built JavaScript: blocks outside a lease and when unreachable, passes under a lease", async () => {
    const leases: { key: string; mode: string }[] = [];
    const server = createServer((req, res) => {
      res.setHeader("content-type", "application/json");
      if (req.method === "POST" && req.url === "/v1/workspaces/ws/heartbeat" && req.headers.authorization === "Bearer alm_agent") res.end(JSON.stringify(leases));
      else {
        res.statusCode = 401;
        res.end(JSON.stringify({ error: "unauthorized" }));
      }
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    try {
      // The path rules ship as JavaScript too.
      expect(readFileSync(join(pkgDir, "dist", "core", "paths.js"), "utf8")).toContain("export function coversPath");
      const root = join(dir, "project");
      const run = (file: string, url = `http://127.0.0.1:${port}`) =>
        new Promise<{ code: number | null; stderr: string; stdout: string }>((resolve, reject) => {
          const child = spawn(process.execPath, ["--no-experimental-strip-types", bin, "hook", "pretooluse"], {
            env: { PATH: process.env.PATH ?? "", ALM_URL: url, ALM_WORKSPACE: "ws", ALM_TOKEN: "alm_agent", CLAUDE_PROJECT_DIR: root },
          });
          let stderr = "";
          let stdout = "";
          child.stderr.on("data", (c) => (stderr += c));
          child.stdout.on("data", (c) => (stdout += c));
          child.on("error", reject);
          child.on("close", (code) => resolve({ code, stderr, stdout }));
          child.stdin.end(JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Write", tool_input: { file_path: join(root, file), content: "x" }, cwd: root }));
        });

      const outside = await run(join("src", "a.ts"));
      expect(outside.code).toBe(2);
      expect(outside.stderr).toContain('no live lease covering "path:src/a.ts"');

      leases.push({ key: "path:src/", mode: "exclusive" });
      const held = await run(join("src", "a.ts"));
      expect(held).toEqual({ code: 0, stderr: "", stdout: "" });

      // Port 9 (discard) is closed on test machines: the service is unreachable.
      const down = await run(join("src", "a.ts"), "http://127.0.0.1:9");
      expect(down.code).toBe(2);
      expect(down.stderr).toContain("did not answer");
    } finally {
      server.close();
    }
  }, 20_000); // starts three real node processes in turn, each slow to start on a busy machine

  // docs/issues/148: real processes, because the hook must end by itself, at once and with exit 0, and its sender must outlive it but not for long.
  it("runs the SessionEnd hook from the built JavaScript: ends at once with exit 0, and a second process signs off", async () => {
    interface Sent { line: string; res: ServerResponse; closed: Promise<{ ms: number; answered: boolean }> }
    const sent: Sent[] = [];
    let onRequest: () => void = () => undefined;
    const server = createServer((req: IncomingMessage, res) => {
      const at = Date.now();
      const closed = new Promise<{ ms: number; answered: boolean }>((resolve) => res.on("close", () => resolve({ ms: Date.now() - at, answered: res.writableFinished })));
      let body = "";
      req.on("data", (c) => (body += c)).on("end", () => {
        sent.push({ line: `${req.method} ${req.url} ${body} ${req.headers.authorization}`, res, closed });
        onRequest();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const nextRequest = () => new Promise<Sent>((resolve) => (onRequest = () => resolve(sent.at(-1)!)));
    const answer = ({ res }: Sent, status = 200) => void res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify({ status: "signed_off", signedOffAt: 1, released: [] }));
    const input = JSON.stringify({ hook_event_name: "SessionEnd", reason: "other" });
    const start = (opts: { url?: string; keepStdinOpen?: boolean; preload?: string; hook?: string; group?: boolean; cwd?: string; nodeArgs?: string[] } = {}) => {
      const started = Date.now();
      const child = spawn(process.execPath, ["--no-experimental-strip-types", ...(opts.nodeArgs ?? []), ...(opts.preload ? ["--import", `data:text/javascript,${encodeURIComponent(opts.preload)}`] : []), bin, "hook", opts.hook ?? "sessionend"], {
        cwd: opts.cwd,
        detached: opts.group ?? false,
        env: { PATH: process.env.PATH ?? "", ALM_URL: opts.url ?? url, ALM_WORKSPACE: "ws", ALM_TOKEN: "alm_agent" },
      });
      let output = "";
      child.stderr.on("data", (c) => (output += c));
      child.stdout.on("data", (c) => (output += c));
      const ended = new Promise<{ code: number | null; signal: string | null; output: string; ms: number }>((resolve, reject) => {
        child.on("error", reject);
        child.on("close", (code, signal) => resolve({ code, signal, output, ms: Date.now() - started }));
      });
      if (!opts.keepStdinOpen) child.stdin.end(input);
      return { child, ended };
    };
    const quiet = { code: 0, signal: null, output: "" };
    try {
      // The hook is gone before the service has answered, and one request is made, whatever the answer.
      for (const status of [200, 503]) {
        const request = nextRequest();
        expect(await start().ended).toMatchObject(quiet);
        const r = await request;
        answer(r, status);
        expect((await r.closed).answered).toBe(true);
      }
      // A service that never answers: the sender gives up at its limit, and does not try again.
      const silent = nextRequest();
      expect(await start().ended).toMatchObject(quiet);
      const gaveUp = await (await silent).closed;
      expect(gaveUp.answered).toBe(false);
      expect(gaveUp.ms).toBeGreaterThan(3_000);
      expect(gaveUp.ms).toBeLessThan(10_000); // the limit is 5 s from its start; the rest is for a busy machine
      expect(await start({ url: "http://127.0.0.1:9" }).ended).toMatchObject(quiet);
      expect(sent.map((s) => s.line)).toEqual(Array(3).fill("POST /v1/workspaces/ws/sign-off {} Bearer alm_agent"));

      // The sender leaves the project folder (scripts/smoke-cli.mjs checks that), but only once node has found what its own arguments name there.
      const project = join(dir, "sessionend project");
      mkdirSync(project);
      writeFileSync(join(project, "loader.mjs"), "");
      const loaded = nextRequest();
      expect(await start({ cwd: project, nodeArgs: ["--import", "./loader.mjs"] }).ended).toMatchObject(quiet);
      answer(await loaded);

      // The hook's own faults: one line, exit 0, and nothing sent. The same crash still blocks an edit.
      const crash = 'setTimeout(() => { throw new Error("boom"); }, 300)';
      for (const [opts, says] of [[{ keepStdinOpen: true }, /input did not arrive within 1000 ms/], [{ keepStdinOpen: true, preload: crash }, /the hook crashed \(boom\)/]] as const) {
        const r = await start(opts).ended;
        expect(r).toMatchObject({ code: 0, output: expect.stringMatching(says) });
        expect(r.output.trimEnd().split("\n")).toHaveLength(1);
        expect(r.ms).toBeLessThan(5_000); // the time the documented setup gives it
      }
      expect(await start({ keepStdinOpen: true, preload: crash, hook: "pretooluse" }).ended).toMatchObject({ code: 2 });
      expect(sent).toHaveLength(4);

      // A closed terminal window: SIGHUP to the whole group stops neither the hook nor, later, its sender. Windows has no such signal.
      if (process.platform !== "win32") {
        const listens = 'const t = setInterval(() => { if (process.listenerCount("SIGHUP")) { clearInterval(t); process.stdout.write("ready"); } }, 5)';
        const { child, ended } = start({ group: true, keepStdinOpen: true, preload: listens });
        const request = nextRequest();
        await new Promise((resolve) => child.stdout.once("data", resolve));
        process.kill(-child.pid!, "SIGHUP");
        child.stdin.end(input);
        const r = await request;
        try {
          process.kill(-child.pid!, "SIGHUP");
        } catch {
          // The hook has ended and its sender is in a group of its own, so the group is empty.
        }
        expect(await ended).toMatchObject({ code: 0, signal: null, output: "ready" });
        await new Promise((resolve) => setTimeout(resolve, 200));
        answer(r);
        expect((await r.closed).answered).toBe(true);
      }
    } finally {
      server.closeAllConnections();
      server.close();
    }
  }, 60_000); // about ten real node processes in turn, one of which waits for the sender's limit

  // Node cannot cancel a name lookup, and process.exit waits for it. CI must run this one, so there it is never skipped.
  const canIsolate = process.platform === "linux" && (process.env.CI !== undefined || spawnSync("sudo", ["-n", "unshare", "--net", "--mount", "true"]).status === 0);
  it.skipIf(!canIsolate)("ends the SessionEnd hook at once, and its sender within its limit, when the name server never answers", () => {
    const run = spawnSync(process.execPath, ["tests/silent-dns.mjs", bin], { encoding: "utf8" });
    expect(run.stderr).toBe("");
    const seen = JSON.parse(run.stdout);
    expect(seen.lookups).toBeGreaterThan(0); // the lookup was made, and hung
    expect(seen).toMatchObject({ hook: { code: 0 }, output: "" });
    expect(seen.hook.ms).toBeLessThan(1_500); // starting node included, which the hook's own limit is not
    expect(seen.sender.goneAfterMs).toBeGreaterThan(3_000);
    expect(seen.sender.goneAfterMs).toBeLessThan(9_000); // Linux gives up on the lookup after 10 s
    expect(seen.sender.commandLine).toContain("hook sessionend-send");
    expect(seen.sender.commandLine).not.toContain("alm_agent");
  }, 40_000);

  it("runCli prints the version it is given, without a URL or workspace", async () => {
    const out: string[] = [];
    const io = { env: {}, stdout: (t: string) => void out.push(t), stderr: () => undefined, runCommand: async () => 0, version: "9.9.9" };
    expect(await runCli(["--version"], io)).toBe(0);
    expect(await runCli(["version"], io)).toBe(0);
    expect(out.join("")).toBe("9.9.9\n9.9.9\n");
  });
});
