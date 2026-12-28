// Checks a packed `alm` CLI the way a user meets it (docs/issues/081): installs the tarball in an empty
// folder, checks exactly which files it holds and what is in them, then runs the installed `alm`.
//   node scripts/smoke-cli.mjs <tarball>          claims against a small local stand-in for the service
//   node scripts/smoke-cli.mjs <tarball> --live   claims against ALM_URL, ALM_WORKSPACE, ALM_TOKEN (and ALM_TENANT)
// --live claims and releases one key, path:.alm-smoke/<random>. Needs Node 20 or newer and npm, no `npm ci`.
import assert from "node:assert/strict";
import { execSync, spawn } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";

const tarball = process.argv[2];
const live = process.argv.includes("--live");
if (!tarball || tarball.startsWith("--")) {
  console.error("Usage: node scripts/smoke-cli.mjs <tarball> [--live]");
  process.exit(2);
}

/** Everything the package may hold. A new file here is a decision, not an accident. */
const FILES = [
  "LICENSE.md",
  "README.md",
  "dist/client/bin.js",
  "dist/client/cli.js",
  "dist/client/client.js",
  "dist/client/doctor.js",
  "dist/client/hook.js",
  "dist/core/names.js",
  "dist/core/paths.js",
  "dist/core/types.js",
  "dist/core/visible.js",
  "package.json",
];
const FORBIDDEN = {
  "an email address": /[\w.+-]+@[\w-]+\.[a-z]{2,}/i,
  "a token": /\b(?:alm_[\w-]{16,}|gh[pousr]_\w{16,}|github_pat_\w+)/,
  "a private key": /BEGIN [A-Z ]*PRIVATE KEY/,
  "a local path": /[A-Z]:\\{1,2}(?:Users|dev)\b|\/(?:home|Users)\/\w/i,
  "an internal issue file": /docs\/issues\//,
  "a source map": /sourceMappingURL/,
  "the words open source": /open[- ]source/i,
};

const dir = mkdtempSync(join(tmpdir(), "alm smoke ")); // a space, as in many Windows user folders
const key = `path:.alm-smoke/${randomBytes(6).toString("hex")}`;
const calls = [];
let held = [];
let unanswered; // set to a function: the next sign-off is given to it, and gets no answer

// Just enough of the service for one claim: grant, release, state.
const server = createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    const route = req.url.replace("/v1/workspaces/smoke/", "");
    calls.push(route);
    if (route === "sign-off" && unanswered) return unanswered(res);
    const input = body ? JSON.parse(body) : {};
    let answer = { error: "not_found" };
    if (req.headers.authorization !== "Bearer smoke") res.statusCode = 401;
    else if (route === "claim") {
      const now = Date.now();
      const lease = { id: "lease-1", key: input.key, agentId: "smoke", mode: "exclusive", rank: 0, fencingToken: 41, grantedAt: now, heartbeatAt: now, ttlMs: 60_000 };
      held = [lease];
      answer = { status: "granted", lease };
    } else if (route === "release") {
      answer = { released: held.some((l) => l.id === input.leaseId) };
      held = [];
    } else if (route === "heartbeat") answer = held;
    else if (route === "sign-off") answer = { status: "signed_off", signedOffAt: Date.now(), released: [] };
    else if (route === "state") answer = { resources: [], leases: held };
    else res.statusCode = 404;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(answer));
  });
});

try {
  // Install, in a folder with nothing else in it.
  copyFileSync(tarball, join(dir, "alm-cli.tgz"));
  execSync("npm install --offline --no-audit --no-fund ./alm-cli.tgz", { cwd: dir, stdio: "pipe" });

  // Contents.
  const installed = join(dir, "node_modules", "agent-lock-manager-cli");
  const files = readdirSync(installed, { recursive: true, withFileTypes: true })
    .filter((e) => !e.isDirectory())
    .map((e) => relative(installed, join(e.parentPath ?? e.path, e.name)).replaceAll("\\", "/"));
  assert.deepEqual(files.sort(), FILES, "the package holds exactly the expected files");
  for (const file of files) {
    const text = readFileSync(join(installed, file), "utf8");
    for (const [what, pattern] of Object.entries(FORBIDDEN)) assert.ok(!pattern.test(text), `${file} contains ${what}: ${pattern.exec(text)?.[0]}`);
  }
  const pkg = JSON.parse(readFileSync(join(installed, "package.json"), "utf8"));
  assert.equal(pkg.license, "FSL-1.1-ALv2");
  assert.equal(pkg.dependencies, undefined);
  assert.deepEqual(readdirSync(join(dir, "node_modules")).filter((n) => !n.startsWith(".")), ["agent-lock-manager-cli"]);

  // Run it through the shim npm made (alm.cmd on Windows), as a user's shell does.
  let env = process.env;
  if (!live) {
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    env = { ...process.env, ALM_URL: `http://127.0.0.1:${server.address().port}`, ALM_WORKSPACE: "smoke", ALM_TOKEN: "smoke", ALM_TENANT: "" };
  }
  const shim = process.platform === "win32" ? "alm.cmd" : "alm";
  const alm = (args, input, cwd = dir) =>
    new Promise((resolve, reject) => {
      const child = spawn(`"${join(dir, "node_modules", ".bin", shim)}" ${args}`, { cwd, env, shell: true, stdio: ["pipe", "pipe", "pipe"] });
      child.stdin.on("error", () => {}); // a command that ends without reading it
      child.stdin.end(input && JSON.stringify(input));
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (c) => (stdout += c));
      child.stderr.on("data", (c) => (stderr += c));
      child.on("error", reject);
      child.on("close", (code) => resolve({ code, stdout, stderr }));
    });

  const version = await alm("--version");
  assert.deepEqual([version.code, version.stdout.trim()], [0, pkg.version], version.stderr);
  const help = await alm("--help");
  assert.equal(help.code, 0, help.stderr);
  assert.match(help.stdout, /alm claim <key>/);

  // Claim, run a command under the lease, release. Exit code 7 shows the command's own code comes back.
  writeFileSync(
    join(dir, "under-lease.mjs"),
    "console.log(JSON.stringify([process.env.ALM_RESOURCE_KEY, process.env.ALM_LEASE_ID, process.env.ALM_FENCING_TOKEN]));\nprocess.exit(7);\n",
  );
  const claim = await alm(`claim ${key} --ttl 1m -- node under-lease.mjs`);
  assert.equal(claim.code, 7, `claim: ${claim.stderr}`);
  const [gotKey, leaseId, token] = JSON.parse(claim.stdout);
  assert.equal(gotKey, key);
  assert.ok(leaseId);
  assert.match(token, /^[1-9]\d*$/);
  const state = await alm("state");
  assert.equal(state.code, 0, state.stderr);
  assert.ok(!JSON.parse(state.stdout).leases.some((l) => l.key === key), "the lease was released");
  if (!live) {
    assert.deepEqual(calls, ["claim", "release", "state"]);

    // Both Claude Code hooks, against the stand-in: an edit passes only under a lease, and the end of a session signs off.
    const edit = (file) => alm("hook pretooluse", { hook_event_name: "PreToolUse", tool_name: "Edit", tool_input: { file_path: join(dir, file) }, cwd: dir });
    env.CLAUDE_PROJECT_DIR = dir;
    held = [{ id: "lease-2", key: "path:src/", mode: "exclusive" }];
    const covered = await edit("src/a.ts");
    assert.equal(covered.code, 0, covered.stderr);
    const blocked = await edit("README.md");
    assert.equal(blocked.code, 2, "an edit without a lease is blocked");
    assert.match(blocked.stderr, /path:README\.md/);
    const end = await alm("hook sessionend", { hook_event_name: "SessionEnd", reason: "other" });
    assert.deepEqual([end.code, end.stderr], [0, ""]);
    for (let i = 0; i < 100 && !calls.includes("sign-off"); i++) await new Promise((r) => setTimeout(r, 100)); // a second process sends it
    assert.deepEqual(calls.slice(3), ["heartbeat", "heartbeat", "sign-off"]);
    console.log("ok: both Claude Code hooks");

    // The process that signs off outlives the session, for seconds if the service does not answer. Windows cannot delete a
    // folder that a process works in, so it must have left the project by the time it asks. No retry here: that would hide it.
    const project = mkdtempSync(join(tmpdir(), "alm project "));
    const asked = new Promise((resolve) => (unanswered = resolve));
    const ended = await alm("hook sessionend", { hook_event_name: "SessionEnd", reason: "other" }, project);
    assert.deepEqual([ended.code, ended.stderr], [0, ""]);
    const waiting = await Promise.race([asked, new Promise((r) => setTimeout(r, 10_000))]);
    assert.ok(waiting, "the second process asked to sign off");
    let refused;
    try {
      rmSync(project, { recursive: true });
    } catch (error) {
      refused = error.code;
    }
    assert.equal(refused, undefined, "the project folder can be deleted while the sign-off waits for an answer");
    assert.equal(waiting.closed, false, "the second process was still waiting");
    console.log("ok: the sign-off does not keep the project folder in use");
  }

  console.log(`ok: alm ${pkg.version}, ${files.length} files, on ${process.platform} with Node ${process.version}`);
  console.log(`ok: claimed and released ${key} (fencing token ${token}) on ${live ? new URL(env.ALM_URL).origin : "the local stand-in"}`);
} finally {
  server.close();
  server.closeAllConnections();
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
