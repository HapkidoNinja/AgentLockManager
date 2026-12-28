// Runs `alm hook sessionend` on Linux with a name server that never answers, and prints what happened as JSON
// (docs/issues/148, tests/cli-build.test.ts). Usage: node tests/silent-dns.mjs <bin.js>, as root or with sudo.
//
// It works in network and mount namespaces of its own, so the machine's own name lookups are never touched.
import { spawn, spawnSync } from "node:child_process";
import { createSocket } from "node:dgram";
import { mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const bin = process.argv[2];
const isolated = () => ["net", "mnt"].every((ns) => readlinkSync(`/proc/self/ns/${ns}`) !== readlinkSync(`/proc/1/ns/${ns}`));

if (process.argv[3] !== "inside") {
  const run = spawnSync("sudo", ["-n", "unshare", "--net", "--mount", process.execPath, fileURLToPath(import.meta.url), bin, "inside"], { stdio: "inherit" });
  process.exit(run.status ?? 1);
}
if (!isolated()) throw new Error("not in namespaces of its own: this would change the machine's name lookups");

const must = (command, ...args) => {
  const run = spawnSync(command, args, { encoding: "utf8" });
  if (run.status !== 0) throw new Error(`${command} ${args.join(" ")}: ${run.stderr}`);
};
const dir = mkdtempSync(join(tmpdir(), "alm-dns-"));
const replace = (file, text) => {
  const own = join(dir, file.replaceAll("/", "_"));
  writeFileSync(own, text);
  must("mount", "--bind", own, file);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** The command lines of the processes that send a sign-off now, by process id. */
const senders = () =>
  readdirSync("/proc").filter((p) => /^\d+$/.test(p)).flatMap((pid) => {
    try {
      const line = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").join(" ");
      return line.includes(`${bin} hook sessionend-send`) ? [line] : [];
    } catch {
      return []; // it ended meanwhile
    }
  });

try {
  must("ip", "link", "set", "lo", "up");
  replace("/etc/resolv.conf", "nameserver 127.0.0.1\n");
  replace("/etc/nsswitch.conf", "hosts: files dns\n"); // no other way to look up a name, such as systemd-resolved
  let lookups = 0;
  const server = createSocket("udp4").on("message", () => lookups++); // hears the question and never answers
  await new Promise((resolve, reject) => server.once("error", reject).bind(53, "127.0.0.1", resolve));

  const started = Date.now();
  const hook = spawn(process.execPath, [bin, "hook", "sessionend"], {
    env: { PATH: process.env.PATH, ALM_URL: "https://alm.silent.test", ALM_WORKSPACE: "ws", ALM_TOKEN: "alm_agent_secret" },
  });
  let output = "";
  for (const stream of [hook.stdout, hook.stderr]) stream.on("data", (c) => (output += c));
  hook.stdin.end(JSON.stringify({ hook_event_name: "SessionEnd", reason: "other" }));
  let ended;
  hook.on("close", (code) => (ended = { code, ms: Date.now() - started }));

  let commandLine;
  let gone;
  while (Date.now() - started < 20_000 && !(ended && gone)) {
    const [line] = senders();
    if (line) commandLine ??= line;
    else if (commandLine) gone ??= Date.now() - started;
    await sleep(20);
  }
  console.log(JSON.stringify({ hook: ended, output, sender: { commandLine, goneAfterMs: gone }, lookups }));
  server.close();
} finally {
  rmSync(dir, { recursive: true, force: true }); // the mounts end with the namespace
}
