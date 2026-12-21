// Builds the `alm` CLI to plain JavaScript and packs it (docs/issues/081, docs/client.md).
//   node scripts/pack-cli.mjs
// Output: build/alm-cli-<version>.tgz. The tarball holds dist/client/*.js, a package.json with
// no dependencies and a Node 20 floor, the licence and a short README. No TypeScript at runtime.
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const stage = join(root, "build", "alm-cli");
const rootPkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));

rmSync(join(root, "build"), { recursive: true, force: true });
mkdirSync(stage, { recursive: true });

execFileSync(process.execPath, [join(root, "node_modules", "typescript", "bin", "tsc"), "-p", join(root, "tsconfig.build.json")], {
  cwd: root,
  stdio: "inherit",
});

writeFileSync(
  join(stage, "package.json"),
  `${JSON.stringify(
    {
      name: "agent-lock-manager-cli",
      version: rootPkg.version,
      description: "The alm command line for Agent Lock Manager.",
      license: rootPkg.license,
      type: "module",
      bin: { alm: "dist/client/bin.js" },
      engines: { node: ">=20" },
      files: ["dist", "README.md", "LICENSE.md"],
    },
    null,
    2,
  )}\n`,
);
copyFileSync(join(root, "LICENSE.md"), join(stage, "LICENSE.md"));
writeFileSync(
  join(stage, "README.md"),
  "# alm\n\nThe command line for Agent Lock Manager (source-available, FSL-1.1-ALv2). Needs Node 20 or newer.\n\nSee https://github.com/HapkidoNinja/AgentLockManager/blob/main/docs/client.md\n",
);

execFileSync("npm", ["pack", "--pack-destination", join(root, "build")], { cwd: stage, stdio: "inherit", shell: process.platform === "win32" });
