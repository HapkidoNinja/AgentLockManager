/// <reference types="node" />
// A throwaway PostgreSQL 16 for the demo: from the server programs on this machine, or from Docker's official image. It listens
// on 127.0.0.1 only, every login needs a password made for this run, and it is deleted afterwards.
import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFileSync, chownSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { freePort, sleep, type Cleanup } from "../partner-demo/local-service.ts";

const PLACES = ["/usr/lib/postgresql/16/bin", "/opt/homebrew/opt/postgresql@16/bin", "/usr/local/opt/postgresql@16/bin", "/usr/pgsql-16/bin", "/Applications/Postgres.app/Contents/Versions/16/bin"];
const HELP = `This demo needs PostgreSQL 16 (free), in one of these forms:
  Debian, Ubuntu   sudo apt-get install postgresql-16
  macOS            brew install postgresql@16
  Docker           start Docker, and the demo uses the postgres:16 image
If the programs are somewhere else, set ALM_PG_BIN to their folder.`;

const SETTINGS = { log_line_prefix: "%m [%p] %u@%d %e ", log_timezone: "UTC", max_prepared_transactions: "0" };

export interface Postgres {
  what: string;
  url: (user: string, password: string, database: string) => string;
  password: string;
  log: () => string;
}

function localPrograms(): string | undefined {
  const bin = [process.env.ALM_PG_BIN, ...PLACES].find((p) => p && existsSync(join(p, "initdb")));
  if (!bin) return undefined;
  const version = execFileSync(join(bin, "postgres"), ["--version"], { encoding: "utf8" });
  return / 16[.\s]/.test(version) ? bin : undefined; // the enforcement is tested on 16 only
}

const url = (port: number) => (user: string, password: string, database: string) => `postgres://${user}:${password}@127.0.0.1:${port}/${database}`;

async function local(bin: string, cleanup: Cleanup): Promise<Postgres> {
  // PostgreSQL refuses to run as root, so a root shell (a container) runs it as the postgres user.
  const account = process.getuid?.() === 0 ? { uid: Number(execFileSync("id", ["-u", "postgres"])), gid: Number(execFileSync("id", ["-g", "postgres"])) } : undefined;
  const root = mkdtempSync(join(tmpdir(), "alm-demo-pg-"));
  const [data, log, secret] = [join(root, "data"), join(root, "server.log"), join(root, "password")];
  const password = randomBytes(16).toString("hex");
  writeFileSync(secret, password, { mode: 0o600 });
  if (account) for (const p of [root, secret]) chownSync(p, account.uid, account.gid);
  const run = (name: string, args: string[]) => execFileSync(join(bin, name), args, { ...account, cwd: "/", env: { ...process.env, LC_ALL: "C" }, stdio: ["ignore", "ignore", "pipe"] });
  const stop = () => {
    if (existsSync(join(data, "postmaster.pid"))) spawnSync(join(bin, "pg_ctl"), ["-D", data, "-m", "immediate", "-w", "stop"], { ...account, cwd: "/", stdio: "ignore" });
    rmSync(root, { recursive: true, force: true });
  };
  cleanup.push(stop); // before it starts, so that an interrupted demo leaves nothing behind
  run("initdb", ["-D", data, "-U", "postgres", "-A", "scram-sha-256", `--pwfile=${secret}`]);
  const port = await freePort();
  const settings = { ...SETTINGS, listen_addresses: "127.0.0.1", port: String(port), unix_socket_directories: "" };
  appendFileSync(join(data, "postgresql.conf"), Object.entries(settings).map(([k, v]) => `\n${k} = '${v}'`).join(""));
  run("pg_ctl", ["-D", data, "-l", log, "-w", "start"]);
  return { what: "from this machine's programs", url: url(port), password, log: () => readFileSync(log, "utf8") };
}

async function docker(cleanup: Cleanup): Promise<Postgres> {
  const password = randomBytes(16).toString("hex");
  const settings = Object.entries(SETTINGS).flatMap(([k, v]) => ["-c", `${k}=${v}`]);
  const id = execFileSync("docker", ["run", "--detach", "--rm", "--publish", "127.0.0.1::5432", "--env", "POSTGRES_PASSWORD", "postgres:16", ...settings], {
    encoding: "utf8", env: { ...process.env, POSTGRES_PASSWORD: password }, stdio: ["ignore", "pipe", "inherit"],
  }).trim();
  cleanup.push(() => void spawnSync("docker", ["rm", "--force", "--volumes", id], { stdio: "ignore" }));
  const port = Number(execFileSync("docker", ["port", id, "5432/tcp"], { encoding: "utf8" }).trim().split("\n")[0].split(":").pop());
  const log = () => {
    const r = spawnSync("docker", ["logs", id], { encoding: "utf8" });
    return r.stdout + r.stderr;
  };
  return { what: "in Docker", url: url(port), password, log };
}

/** Adds to `cleanup` what stops and deletes it. */
export async function startPostgres(cleanup: Cleanup, where?: "local" | "docker"): Promise<Postgres> {
  const bin = where === "docker" ? undefined : localPrograms();
  const hasDocker = () => spawnSync("docker", ["info"], { stdio: "ignore" }).status === 0;
  if (!bin && (where === "local" || !hasDocker())) throw new Error(HELP);
  const server = bin ? await local(bin, cleanup) : await docker(cleanup);
  const deadline = Date.now() + 60_000;
  for (;;) {
    const c = new pg.Client({ connectionString: server.url("postgres", server.password, "postgres") });
    c.on("error", () => {});
    try {
      await c.connect();
      await c.end();
      return server;
    } catch (e) {
      if (Date.now() > deadline) throw e;
      await sleep(200);
    }
  }
}
