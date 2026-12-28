/// <reference types="node" />
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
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
  }, 60_000); // npm install and four real node processes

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

  // docs/issues/148: real processes, because this hook must end by itself, with exit 0, in every one of these cases.
  it("runs the SessionEnd hook from the built JavaScript: signs off, and always ends soon with exit 0", async () => {
    let answer: (res: ServerResponse) => void = () => undefined;
    const requests: string[] = [];
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c)).on("end", () => {
        requests.push(`${req.method} ${req.url} ${body}`);
        answer(res);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const json = (status: number, body: unknown) => (res: ServerResponse) => void res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    const run = (opts: { answer?: typeof answer; url?: string; keepStdinOpen?: boolean; preload?: string; hook?: string } = {}) => {
      answer = opts.answer ?? json(200, { status: "signed_off", signedOffAt: 1, released: [] });
      return new Promise<{ code: number | null; signal: string | null; stderr: string; ms: number }>((resolve, reject) => {
        const started = Date.now();
        const child = spawn(process.execPath, ["--no-experimental-strip-types", ...(opts.preload ? ["--import", `data:text/javascript,${encodeURIComponent(opts.preload)}`] : []), bin, "hook", opts.hook ?? "sessionend"], {
          env: { PATH: process.env.PATH ?? "", ALM_URL: opts.url ?? url, ALM_WORKSPACE: "ws", ALM_TOKEN: "alm_agent" },
        });
        hangUp = () => child.kill("SIGHUP");
        let stderr = "";
        child.stderr.on("data", (c) => (stderr += c));
        child.on("error", reject);
        child.on("close", (code, signal) => resolve({ code, signal, stderr, ms: Date.now() - started }));
        if (!opts.keepStdinOpen) child.stdin.end(JSON.stringify({ hook_event_name: "SessionEnd", reason: "other" }));
      });
    };
    let hangUp: () => void = () => undefined;
    const crash = 'setTimeout(() => { throw new Error("boom"); }, 300)';
    try {
      expect(await run()).toMatchObject({ code: 0, stderr: "" });
      expect(requests).toEqual(["POST /v1/workspaces/ws/sign-off {}"]);

      const failures: [Parameters<typeof run>[0], RegExp][] = [
        [{ url: "http://127.0.0.1:9" }, /could not be reached/],
        [{ answer: json(401, { error: "unauthorized" }) }, /HTTP 401/],
        [{ answer: json(404, { error: "not_found" }) }, /HTTP 404/],
        [{ answer: json(200, { status: "holding", leases: [{}] }) }, /still holds 1 lease/],
        [{ answer: () => undefined }, /no answer within 1000 ms/],
        [{ keepStdinOpen: true }, /no answer within 1000 ms/],
        [{ answer: () => undefined, preload: crash }, /the hook crashed \(boom\)/],
      ];
      for (const [opts, says] of failures) {
        const r = await run(opts);
        expect(r).toMatchObject({ code: 0, stderr: expect.stringMatching(says) });
        expect(r.stderr.trimEnd().split("\n")).toHaveLength(1);
        expect(r.ms).toBeLessThan(5_000); // the time the documented setup gives it
      }
      // The same crash still blocks an edit.
      expect(await run({ keepStdinOpen: true, preload: crash, hook: "pretooluse" })).toMatchObject({ code: 2 });

      // A closed terminal window: the sign-off that is on its way is still finished. Windows cannot send this signal to one process.
      if (process.platform !== "win32") {
        const closed = await run({ answer: (res) => (hangUp(), void setTimeout(() => json(200, { status: "signed_off", signedOffAt: 1, released: [] })(res), 200)) });
        expect(closed).toMatchObject({ code: 0, signal: null, stderr: "" });
      }
    } finally {
      server.closeAllConnections();
      server.close();
    }
  }, 60_000); // about ten real node processes in turn, three of which wait for the hook's own limit

  it("runCli prints the version it is given, without a URL or workspace", async () => {
    const out: string[] = [];
    const io = { env: {}, stdout: (t: string) => void out.push(t), stderr: () => undefined, runCommand: async () => 0, version: "9.9.9" };
    expect(await runCli(["--version"], io)).toBe(0);
    expect(await runCli(["version"], io)).toBe(0);
    expect(out.join("")).toBe("9.9.9\n9.9.9\n");
  });
});
