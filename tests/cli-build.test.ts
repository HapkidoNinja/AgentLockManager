/// <reference types="node" />
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runCli } from "../src/client/cli";

// docs/issues/081: the alm CLI ships as plain JavaScript. This compiles it exactly as
// scripts/pack-cli.mjs does (tsconfig.build.json) and runs the result with no TypeScript support.

const pkg = JSON.parse(readFileSync("package.json", "utf8")) as { version: string };

describe("built alm CLI", () => {
  it("compiles to JavaScript that answers --version", () => {
    const dir = mkdtempSync(join(tmpdir(), "alm-build-"));
    try {
      execFileSync(process.execPath, ["node_modules/typescript/bin/tsc", "-p", "tsconfig.build.json", "--outDir", join(dir, "dist")], { stdio: "pipe" });
      writeFileSync(join(dir, "package.json"), JSON.stringify({ version: pkg.version, type: "module" }));
      const bin = join(dir, "dist", "client", "bin.js");
      expect(readFileSync(bin, "utf8").startsWith("#!/usr/bin/env node")).toBe(true);
      for (const f of ["bin.js", "cli.js", "client.js"]) {
        expect(readFileSync(join(dir, "dist", "client", f), "utf8")).not.toMatch(/from "\.[^"]*\.ts"/);
      }
      // --no-experimental-strip-types: prove the built file needs no TypeScript support.
      const run = spawnSync(process.execPath, ["--no-experimental-strip-types", bin, "--version"], { encoding: "utf8" });
      expect(run.status).toBe(0);
      expect(run.stdout.trim()).toBe(pkg.version);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  // docs/issues/082: the Claude Code hook must work from the built package, not only from sources.
  // A real `node dist/client/bin.js hook pretooluse` process, fed Claude Code's JSON on stdin,
  // against a local HTTP service that plays the heartbeat route.
  it("runs the PreToolUse hook from the built JavaScript: blocks outside a lease and when unreachable, passes under a lease", async () => {
    const dir = mkdtempSync(join(tmpdir(), "alm-hook-"));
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
      execFileSync(process.execPath, ["node_modules/typescript/bin/tsc", "-p", "tsconfig.build.json", "--outDir", join(dir, "dist")], { stdio: "pipe" });
      writeFileSync(join(dir, "package.json"), JSON.stringify({ version: pkg.version, type: "module" }));
      const bin = join(dir, "dist", "client", "bin.js");
      // The path rules ship as JavaScript too.
      expect(readFileSync(join(dir, "dist", "core", "paths.js"), "utf8")).toContain("export function coversPath");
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
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it("runCli prints the version it is given, without a URL or workspace", async () => {
    const out: string[] = [];
    const io = { env: {}, stdout: (t: string) => void out.push(t), stderr: () => undefined, runCommand: async () => 0, version: "9.9.9" };
    expect(await runCli(["--version"], io)).toBe(0);
    expect(await runCli(["version"], io)).toBe(0);
    expect(out.join("")).toBe("9.9.9\n9.9.9\n");
  });
});
