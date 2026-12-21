/// <reference types="node" />
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

  it("runCli prints the version it is given, without a URL or workspace", async () => {
    const out: string[] = [];
    const io = { env: {}, stdout: (t: string) => void out.push(t), stderr: () => undefined, runCommand: async () => 0, version: "9.9.9" };
    expect(await runCli(["--version"], io)).toBe(0);
    expect(await runCli(["version"], io)).toBe(0);
    expect(out.join("")).toBe("9.9.9\n9.9.9\n");
  });
});
