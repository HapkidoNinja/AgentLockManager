// Builds the `alm` CLI to plain JavaScript and packs it (docs/issues/081, docs/client.md).
//   node scripts/pack-cli.mjs [outDir]      outDir defaults to build/
// Output: <outDir>/agent-lock-manager-cli-<version>.tgz, packed from <outDir>/alm-cli. The tarball holds
// dist/**/*.js without source comments, a package.json with no dependencies and a Node 20 floor, the licence
// and a short README. Nothing is published. scripts/smoke-cli.mjs checks the result.
import { execFileSync, execSync } from "node:child_process";
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const out = resolve(process.argv[2] ?? join(root, "build"));
const stage = join(out, "alm-cli");
const rootPkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const repo = "https://github.com/HapkidoNinja/AgentLockManager";

rmSync(stage, { recursive: true, force: true });
mkdirSync(stage, { recursive: true });

execFileSync(
  process.execPath,
  [join(root, "node_modules", "typescript", "bin", "tsc"), "-p", join(root, "tsconfig.build.json"), "--outDir", join(stage, "dist")],
  { cwd: root, stdio: "inherit" },
);

writeFileSync(
  join(stage, "package.json"),
  `${JSON.stringify(
    {
      name: "agent-lock-manager-cli",
      version: rootPkg.version,
      description: "The alm command line for Agent Lock Manager.",
      license: rootPkg.license,
      // Released as a GitHub Release asset, not on npm. `private` makes a real `npm publish` refuse the package
      // (a --dry-run does not show that). Installing the tarball still works.
      private: true,
      homepage: `${repo}#readme`,
      repository: { type: "git", url: `git+${repo}.git` },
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
  `# alm

The command line for Agent Lock Manager. Needs Node 20 or newer, on Windows, macOS or Linux. No dependencies.

\`\`\`
npm install -g ./agent-lock-manager-cli-${rootPkg.version}.tgz
alm --version
alm --help
\`\`\`

Set \`ALM_URL\`, \`ALM_WORKSPACE\` and \`ALM_TOKEN\` (and \`ALM_TENANT\` if a tenant owns the workspace), then:

\`\`\`
alm doctor
alm claim path:src/api/ --ttl 10m -- npm test
\`\`\`

On Windows, run npm scripts as \`-- cmd /c npm test\` (in Git Bash, \`cmd //c\`). In PowerShell, quote the separator: \`'--'\`.

Guide: ${repo}/blob/main/docs/client.md. Files named \`docs/...\` in the command's messages are in that repository.

Source-available under FSL-1.1-ALv2; see LICENSE.md.
`,
);

// npm is a .cmd file on Windows, which needs a shell. A relative path keeps spaces in the checkout's path out of the command.
execSync("npm pack ./alm-cli", { cwd: out, stdio: "inherit" });
