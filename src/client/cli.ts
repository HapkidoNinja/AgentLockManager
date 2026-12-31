// The `alm` command line (docs/issues/012, docs/client.md). Pure logic with injected I/O, so it
// is tested without a terminal or child processes. src/client/bin.ts wires in Node's process.
//
//   alm claim migrations --ttl 10m -- npm run migrate    hold a lease while a command runs
//   alm claim path:src/api/ --purpose "refactor"          one claim, no command (prints the lease)
//   alm claim migrations --wait 20m --ping-after 2m       keeps asking while it is held, and says it is waiting
//   alm claim path:README.md path:docs/design.md          several keys: one batch claim, all or none (--wait works too)
//   alm sort path:README.md path:docs/design.md           the keys in the service's acquisition order
//   alm heartbeat [--eta 10m] | release <leaseId> | takeover <leaseId> [--probe-confirmed-free]
//   alm state | ledger [--since N]
//   alm line                                              who waits, in the order in which they go
//   alm agents [<agentId>]                                who is active, quiet, dark, unseen or signed off
//   alm sign-off [<leaseId>...]                           done for now; releases the leases named, and no other
//   alm metrics [--days N]                                pilot metrics per week (admin token)
//   alm fence [<key> [<token>]]                           may a write go ahead under this token?
//   alm report-refused <key> --reason stale_token --fencing-token 41   a resource reports a write it refused
//   alm refused-writes [--limit N] [--before SEQ]         those reports, newest first
//   alm escalate --reason "drop legacy tables" --wait 5m -- npm run migrate:destructive
//   alm doctor [--json]                                   check settings, service, token, MCP, GitHub; claim a canary
//   alm hook pretooluse                                   Claude Code PreToolUse hook: blocks edits outside a lease
//   alm hook sessionend                                   Claude Code SessionEnd hook: signs off if nothing is held
//
// Settings: ALM_URL, ALM_WORKSPACE, ALM_TENANT (optional; the default tenant when unset), ALM_TOKEN (or --url, --workspace, --tenant). The token is read only from
// the environment, so it never shows up in a process list.
//
// Exit codes: the wrapped command's own code; 0 ok; 1 error; 2 usage; 3 lease not granted;
// 4 lease lost while the command ran; 5 rate limited (after the client's own waits); 6 fence refused;
// 130 interrupted.

import { DOCTOR_CHECKS, formatDoctor, runDoctor } from "./doctor.ts";
import { runPreToolUseHook, runSessionEndHook } from "./hook.ts";
import { markedKey, visibleJson } from "../core/visible.ts";
import { AlmClient, AlmError, AlmNetworkError, EscalationDeniedError, InvalidInputError, LeaseDeniedError, LeaseLostError, PayloadTooLargeError, RateLimitedError, type BatchClaimResult, type ClaimOptions, type ClaimResult, type EscalationResult, type FenceValidation, type LeaseHolder, type LeaseMode, type RefusalReason, type TakeoverResult, type WaitNotRecorded, type WaitReply, type WaitUnknown, type WaitView } from "./client.ts";

export interface CliIo {
  env: Record<string, string | undefined>;
  stdout(text: string): void;
  stderr(text: string): void;
  /** Runs the wrapped command with the given extra environment and resolves to its exit code. Kill it when the signal aborts. */
  runCommand(command: string, args: string[], env: Record<string, string>, signal: AbortSignal): Promise<number>;
  fetch?: (input: string, init?: RequestInit) => Promise<Response>;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** Aborts on Ctrl-C or SIGTERM. */
  signal?: AbortSignal;
  /** The release version, printed by `alm --version`. The entry point reads it from package.json. */
  version?: string;
  /** Reads stdin whole. `alm hook` reads Claude Code's input from it. */
  stdin?: () => Promise<string>;
  /** Starts the process that signs off after `alm hook sessionend` has answered (sendSignOff in hook.ts). */
  startSender?: () => Promise<void>;
}

export const USAGE = `alm: client for Agent Lock Manager

Usage:
  alm --version
  alm claim <key> [--ttl 10m] [--eta 25m] [--mode exclusive|shared] [--purpose text] [--wait 30s [--ping-after 2m]] [--heartbeat 30s] [-- command args...]
  alm claim <key> <key>... [--ttl 10m] [--eta 25m] [--mode exclusive|shared] [--purpose text] [--wait 30s [--ping-after 2m]]
  alm sort <key>...
  alm heartbeat [--eta 10m]
  alm release <leaseId>
  alm takeover <leaseId> [--probe-confirmed-free]
  alm state
  alm line
  alm ledger [--since N]
  alm agents [<agentId>]
  alm sign-off [<leaseId>...]
  alm metrics [--days N]
  alm fence [<key> [<token>]]
  alm report-refused <key> --reason code (--fencing-token N | --no-token) [--attempted-by agentId] [--nonce id]
  alm refused-writes [--limit N] [--before SEQ]
  alm escalate --reason text [--ttl 5m] [--eta 2m] [--wait 5m] [--heartbeat 30s] [-- command args...]
  alm doctor [--json]
  alm hook pretooluse | sessionend

With "-- command", claim holds the lease while the command runs, heartbeats in the background,
and releases afterwards. The command gets ALM_RESOURCE_KEY, ALM_LEASE_ID and ALM_FENCING_TOKEN.
--wait keeps asking while the key is held, and tells the service that you are waiting: others see it
in state, and a person may be told. It is withdrawn when the time is up or on Ctrl-C. --ping-after
is how long you may be kept waiting before that (the workspace's setting when left out). Your place
in line, and when you may be served, is printed on stderr when it changes.
line lists the agents that wait, in the order in which they go: how long each has waited, what is in
its way, and when it may be served, as far as the holders said when they will be done.
--eta is how much longer you expect to need, for agents that wait for you. It is only an estimate:
it never ends a lease. heartbeat --eta changes it, for all your leases; one that cannot be used
is ignored, with a note on stderr, and the leases are refreshed all the same.
claim with several keys (and no command) is one batch claim: the service sorts the keys into its
acquisition order and grants all or none, also with --wait: one wait for all of them. sort prints keys in that order, one per line.
fence asks the service whether a write to <key> may go ahead under <token>. Inside such a
command, the key defaults to ALM_RESOURCE_KEY and the token to ALM_FENCING_TOKEN.
report-refused is for a resource that refused a write: it reports the token the writer presented, for
people to see. It changes no lease. The code is missing_token, expired_lease, stale_token,
conflicting_exclusive_lease or other. refused-writes lists the reports.
takeover needs the holder's heartbeat to be stale and the resource confirmed free. Where the
workspace has a probe for the resource, the service asks it and ignores --probe-confirmed-free.
Elsewhere, pass --probe-confirmed-free only after checking yourself (it is recorded as client-asserted).
escalate stops the whole workspace for a destructive operation (force-push, destructive migration,
production deploy). Hold no other lease. It waits up to --wait for other agents' leases to drain;
with "-- command" it runs the command once active, heartbeats, and releases afterwards. The command
gets ALM_LEASE_ID and ALM_FENCING_TOKEN (valid for writes to every key) and ALM_ESCALATION=1.
Without a command, it prints one attempt's result (granted or pending); release the lease when done.
agents shows which agents are active, quiet, dark, unseen or signed off, from their last request.
Information only: a dark agent keeps its leases until they are released, expire or are taken over.
sign-off says that this agent is done for now, so that nobody takes it for a crashed one. It ends its
waits. While it holds a lease you did not name, nothing changes, the leases are printed, and it exits
1. Any later call with the same token brings the agent back.
doctor checks the URL, TLS, token kind and role, workspace, MCP endpoint and GitHub App, then
claims and releases a canary key. Each failure is one line with its fix; any failure exits 1.
hook pretooluse is a Claude Code PreToolUse hook (docs/client.md): it reads the tool call on stdin
and exits 0 only if this agent holds a live exclusive lease covering the file; otherwise, and on any
error or timeout, it exits 2 with the reason on stderr (fail closed).
hook sessionend is a Claude Code SessionEnd hook: it signs off, unless a lease is held or the session
was only cleared or switched. It exits 0 at once; a second process sends the request, tries it once,
and is gone after 5 seconds.

metrics prints claims, refused conflicts, takeovers, escalations, merge checks and active agents for
the last N UTC days (default 7, at most 90), by week. It needs an admin token in ALM_TOKEN.

Settings: ALM_URL, ALM_WORKSPACE, ALM_TOKEN (agent token), or --url and --workspace.
ALM_TENANT or --tenant names the tenant that owns the workspace; leave it unset for a workspace that predates tenants.
Durations: 500ms, 30s, 10m, 1h (a bare number is seconds).
Exit codes: the command's own; 1 error; 2 usage; 3 lease not granted; 4 lease lost; 5 rate limited;
6 fence refused; 130 interrupted.
`;

class UsageError extends Error {}

const DURATION = /^(\d+(?:\.\d+)?)(ms|s|m|h)?$/;

/** "10m" -> 600000. A bare number is seconds. */
export function parseDuration(text: string): number {
  const m = DURATION.exec(text.trim());
  if (!m) throw new UsageError(`Not a duration: ${text}. Use forms like 500ms, 30s, 10m, 1h.`);
  const unit = { ms: 1, s: 1000, m: 60_000, h: 3_600_000 }[m[2] ?? "s"]!;
  return Math.round(Number(m[1]) * unit);
}

interface Parsed {
  command: string;
  positional: string[];
  flags: Map<string, string | true>;
  rest: string[] | undefined;
}

const VALUE_FLAGS = new Set(["url", "workspace", "tenant", "ttl", "eta", "mode", "purpose", "wait", "ping-after", "heartbeat", "since", "reason", "days", "fencing-token", "attempted-by", "nonce", "limit", "before"]);
const BOOLEAN_FLAGS = new Set(["probe-confirmed-free", "no-token", "help", "version", "json"]);

function parseArgs(argv: string[]): Parsed {
  const flags = new Map<string, string | true>();
  const positional: string[] = [];
  let rest: string[] | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--") {
      rest = argv.slice(i + 1);
      break;
    }
    if (arg.startsWith("--")) {
      const [name, inline] = arg.slice(2).split(/=(.*)/s, 2);
      if (BOOLEAN_FLAGS.has(name)) flags.set(name, true);
      else if (VALUE_FLAGS.has(name)) {
        // An estimate is never worth more than the leases, so "--eta $X" with an empty X must not stop a heartbeat, nor take
        // the next option for its value. Each command says what a missing one means (duration).
        const missing = name === "eta" && inline === undefined && (argv[i + 1] ?? "--").startsWith("--");
        const value = missing ? true : (inline ?? argv[++i]);
        if (value === undefined) throw new UsageError(`--${name} needs a value.`);
        flags.set(name, value);
      } else throw new UsageError(`Unknown option --${name}.`);
    } else positional.push(arg);
  }
  return { command: positional[0] ?? "", positional: positional.slice(1), flags, rest };
}

/** Text for a person or an agent to read. A key in it can have characters that people do not see: those show as codes. */
function readable(text: string): string {
  const shown = text.split("\n").map(markedKey).join("\n");
  // On a line of its own, which no key can write.
  return shown === text ? text : `${shown}alm: characters that people cannot see are shown as codes, such as <U+00AD>\n`;
}

export async function runCli(argv: string[], given: CliIo): Promise<number> {
  const io: CliIo = { ...given, stderr: (text) => given.stderr(readable(text)) };
  const out = (value: unknown) => io.stdout(`${visibleJson(value, 2)}\n`);
  // The hook answers Claude Code, never the terminal: it decides from the environment, and every
  // failure, a usage mistake included, exits 2 (block) with the reason on stderr. The exception is the
  // hook for the end of a session: there is nothing to block, so it always exits 0.
  if (argv[0] === "hook") {
    if (argv[1] === "sessionend") {
      const startSender = io.startSender ?? (() => Promise.reject(new Error("no second process can be started here")));
      return runSessionEndHook({ env: io.env, stdin: io.stdin ?? (async () => ""), stderr: io.stderr, startSender });
    }
    if (argv[1] !== "pretooluse" || argv.length !== 2) {
      io.stderr(`alm: hook takes one argument, pretooluse or sessionend. Blocking (exit 2).\n`);
      return 2;
    }
    return runPreToolUseHook({ env: io.env, stdin: io.stdin ?? (async () => ""), stderr: io.stderr, fetch: io.fetch });
  }
  try {
    const p = parseArgs(argv);
    if (p.flags.has("version") || p.command === "version") {
      io.stdout(`${io.version ?? "unknown"}\n`);
      return 0;
    }
    if (!p.command || p.flags.has("help") || p.command === "help") {
      io.stdout(USAGE);
      return p.command || p.flags.has("help") ? 0 : 2;
    }

    const baseUrl = str(p.flags.get("url")) ?? io.env.ALM_URL;
    const workspace = str(p.flags.get("workspace")) ?? io.env.ALM_WORKSPACE;
    if (p.command === "doctor") {
      if (p.positional.length > 0) throw new UsageError("doctor takes no arguments.");
      const checks = await runDoctor({ baseUrl, workspace, tenant: str(p.flags.get("tenant")) ?? io.env.ALM_TENANT, token: io.env.ALM_TOKEN }, { fetch: io.fetch });
      if (p.flags.get("json") === true) out({ checks, failed: checks.filter((c) => c.status === "fail").map((c) => c.name), order: DOCTOR_CHECKS });
      else io.stdout(readable(formatDoctor(checks))); // a check can name a key that the agent holds
      return checks.some((c) => c.status === "fail") ? 1 : 0;
    }
    if (!baseUrl) throw new UsageError("Set ALM_URL or pass --url.");
    if (!workspace) throw new UsageError("Set ALM_WORKSPACE or pass --workspace.");
    const tenant = str(p.flags.get("tenant")) ?? (io.env.ALM_TENANT || undefined);
    const client = new AlmClient({ baseUrl, workspace, tenant, token: io.env.ALM_TOKEN, fetch: io.fetch, sleep: io.sleep });

    switch (p.command) {
      case "claim": {
        const key = need(p.positional[0], "a resource key");
        const options = claimOptions(p.flags);
        const batch = p.positional.length > 1;
        if (batch) {
          if (p.rest !== undefined) throw new UsageError("With -- command, claim one key. To hold several keys, claim them without a command (all or none) and release each lease when done.");
          if (p.flags.has("heartbeat")) throw new UsageError("--heartbeat is for one key, held while a command runs.");
        }
        const wait = str(p.flags.get("wait"));
        const waitMs = wait ? parseDuration(wait) : undefined;
        const pingAfter = str(p.flags.get("ping-after"));
        if (pingAfter !== undefined && !waitMs) throw new UsageError("--ping-after needs --wait: without it no wait is declared.");
        let place: number | undefined;
        // The service checks the bounds of the ping limit.
        const waiting = {
          waitMs,
          pingAfterMs: pingAfter === undefined ? undefined : parseDuration(pingAfter),
          signal: io.signal,
          onNotified: () => io.stderr(`alm: a person was notified about what is blocking ${batch ? "these keys" : key}\n`),
          onWaiting: (wait: Extract<WaitReply, { id: string }>) => {
            if (wait.place === undefined || wait.place === place) return;
            place = wait.place;
            io.stderr(`alm: waiting for ${batch ? "these keys" : key}: place ${place} in line${wait.estimate ? `, ${chance(wait.estimate)}` : ""}\n`);
          },
          onNotRecorded: (reason: WaitNotRecorded) =>
            io.stderr(`alm: your wait for ${batch ? "these keys" : key} is not on record, so it has no place in line, and nobody sees it or is told: ${NOT_RECORDED[reason] ?? "the service gave no known reason"}. alm keeps asking until the time is up.\n`),
        };
        // The wait is over once there is an answer to print, so what is printed is the same as without one.
        const print = (result: ClaimResult | BatchClaimResult) => out({ ...result, wait: undefined, alreadyHeld: undefined });
        if (batch) {
          const result = await client.claimBatchAndWait(p.positional, { ...options, ...waiting });
          print(result);
          if (result.status === "granted") return 0;
          if (result.status !== "unknown_agent") io.stderr(`alm: nothing claimed: ${result.failedKey}: ${describeRefusal(result)}\n`);
          return 3;
        }
        if (p.rest === undefined) {
          const result = await client.claimAndWait(key, { ...options, ...waiting });
          print(result);
          return result.status === "granted" ? 0 : 3;
        }
        if (p.rest.length === 0) throw new UsageError("Give a command after --.");
        const [command, ...args] = p.rest;
        const beat = str(p.flags.get("heartbeat"));
        let exit = 0;
        await client.withLease(
          key,
          async ({ lease, fencingToken, signal }) => {
            io.stderr(`alm: holding ${key} (fencing token ${fencingToken})\n`);
            exit = await io.runCommand(
              command,
              args,
              { ALM_RESOURCE_KEY: key, ALM_LEASE_ID: lease.id, ALM_FENCING_TOKEN: String(fencingToken) },
              signal,
            );
          },
          {
            ...options,
            ...waiting,
            heartbeatIntervalMs: beat ? parseDuration(beat) : undefined,
            onHeartbeatError: (e) => io.stderr(`alm: heartbeat failed: ${message(e)}\n`),
          },
        );
        return exit;
      }
      case "sort": {
        if (p.positional.length === 0) throw new UsageError("Give one or more resource keys.");
        const { order, invalid } = await client.sortKeys(p.positional, io.signal);
        for (const o of order) io.stdout(`${o.key}\n`);
        for (const i of invalid) io.stderr(`alm: cannot claim ${i.key}: ${i.status}${i.reason ? ` (${i.reason})` : ""}\n`);
        return invalid.length > 0 ? 1 : 0;
      }
      case "heartbeat": {
        // Whatever is wrong with the estimate, the leases are refreshed.
        let etaMs: number | undefined;
        let ignored: string | undefined;
        try {
          etaMs = duration(p.flags, "eta");
        } catch (e) {
          if (!(e instanceof UsageError)) throw e;
          ignored = e.message;
        }
        const leases = await client.heartbeat(etaMs, io.signal);
        ignored ??= leases[0]?.etaIgnored?.message;
        if (ignored) io.stderr(`alm: --eta was ignored: ${ignored}\n`);
        out(leases);
        return 0;
      }
      case "release": {
        const released = await client.release(need(p.positional[0], "a lease id"), io.signal);
        out({ released });
        return released ? 0 : 1;
      }
      case "takeover": {
        const result = await client.takeover(
          { leaseId: need(p.positional[0], "a lease id"), probeConfirmedFree: p.flags.get("probe-confirmed-free") === true },
          io.signal,
        );
        out(result);
        const note = describeTakeoverProbe(result);
        if (note) io.stderr(`alm: ${note}\n`);
        return result.status === "granted" ? 0 : 3;
      }
      case "state":
        out(await client.state(io.signal));
        return 0;
      case "line":
        if (p.positional.length > 0) throw new UsageError("line takes no arguments.");
        io.stdout(readable(describeLine(await client.state(io.signal))));
        return 0;
      case "ledger":
        out(await client.ledger(Number(str(p.flags.get("since")) ?? 0), io.signal));
        return 0;
      case "agents":
        if (p.positional.length > 1) throw new UsageError("agents takes at most one agent id.");
        out(await client.reachability(p.positional[0], io.signal));
        return 0;
      case "sign-off": {
        const result = await client.signOff({ releaseLeaseIds: p.positional }, io.signal);
        out(result);
        if (result.status === "signed_off") return 0;
        if (result.status === "holding") io.stderr(`alm: not signed off: you hold ${result.leases.map((l) => `${l.key} (${l.id})`).join(", ")}. Release what is finished, or name every lease id to release: alm sign-off <leaseId>...\n`);
        return 1;
      }
      case "metrics": {
        if (p.positional.length > 0) throw new UsageError("metrics takes no positional arguments.");
        const days = str(p.flags.get("days"));
        if (days !== undefined && !/^\d+$/.test(days)) throw new UsageError(`Not a number of days: ${days}.`);
        out(await client.metrics(days === undefined ? undefined : Number(days), io.signal));
        return 0;
      }
      case "fence": {
        if (p.positional.length > 2) throw new UsageError("fence takes at most a key and a token.");
        const key = need(p.positional[0] ?? io.env.ALM_RESOURCE_KEY, "a resource key (or run inside alm claim -- command, which sets ALM_RESOURCE_KEY)");
        const token = parseToken(need(p.positional[1] ?? io.env.ALM_FENCING_TOKEN, "a fencing token (or run inside alm claim -- command, which sets ALM_FENCING_TOKEN)"));
        const result = await client.fence(key, token, io.signal);
        out(result);
        if (result.valid) return 0;
        io.stderr(`alm: fence refused: ${describeFence(result)}\n`);
        return 6;
      }
      case "report-refused": {
        if (p.positional.length > 1) throw new UsageError("report-refused takes one resource key.");
        const key = need(p.positional[0], "the resource key that was being written");
        const reason = need(str(p.flags.get("reason")), "--reason: missing_token, expired_lease, stale_token, conflicting_exclusive_lease or other");
        const token = str(p.flags.get("fencing-token"));
        // Never taken from ALM_FENCING_TOKEN: that is this process's own token, not the writer's.
        if ((token === undefined) === !p.flags.has("no-token")) throw new UsageError("Give --fencing-token with the token the writer presented, or --no-token if it presented none.");
        out(
          await client.reportRefusedWrite(
            { key, fencingToken: token === undefined ? null : parseToken(token), reason: reason as RefusalReason, attemptedBy: str(p.flags.get("attempted-by")), nonce: str(p.flags.get("nonce")) },
            io.signal,
          ),
        );
        return 0;
      }
      case "refused-writes":
        if (p.positional.length > 0) throw new UsageError("refused-writes takes no positional arguments.");
        out(await client.refusedWrites({ limit: wholeNumber(p.flags, "limit"), before: wholeNumber(p.flags, "before") }, io.signal));
        return 0;
      case "escalate": {
        if (p.positional.length > 0) throw new UsageError("escalate takes no positional arguments. Give --reason.");
        const reason = need(str(p.flags.get("reason")), "--reason: what destructive operation needs the whole workspace");
        const ttl = str(p.flags.get("ttl"));
        const wait = str(p.flags.get("wait"));
        const beat = str(p.flags.get("heartbeat"));
        const ttlMs = ttl ? parseDuration(ttl) : undefined;
        const etaMs = duration(p.flags, "eta");
        if (p.rest === undefined) {
          const result = await client.escalate(reason, { ttlMs, etaMs }, io.signal);
          out(result);
          if (result.status !== "granted" && result.status !== "pending") io.stderr(`alm: escalation not granted: ${describeEscalation(result)}\n`);
          return result.status === "granted" || result.status === "pending" ? 0 : 3;
        }
        if (p.rest.length === 0) throw new UsageError("Give a command after --.");
        const [command, ...args] = p.rest;
        let exit = 0;
        await client.withEscalation(
          reason,
          async ({ lease, fencingToken, signal }) => {
            io.stderr(`alm: workspace escalated (fencing token ${fencingToken})\n`);
            exit = await io.runCommand(
              command,
              args,
              { ALM_RESOURCE_KEY: lease.key, ALM_LEASE_ID: lease.id, ALM_FENCING_TOKEN: String(fencingToken), ALM_ESCALATION: "1" },
              signal,
            );
          },
          {
            ttlMs,
            etaMs,
            waitMs: wait ? parseDuration(wait) : undefined,
            heartbeatIntervalMs: beat ? parseDuration(beat) : undefined,
            signal: io.signal,
            onHeartbeatError: (e) => io.stderr(`alm: heartbeat failed: ${message(e)}\n`),
          },
        );
        return exit;
      }
      default:
        throw new UsageError(`Unknown command: ${p.command}.`);
    }
  } catch (error) {
    if (error instanceof UsageError) {
      io.stderr(`alm: ${error.message}\n\n${USAGE}`);
      return 2;
    }
    if (error instanceof LeaseDeniedError) {
      io.stderr(`alm: lease not granted: ${describeDenied(error)}\n`);
      return 3;
    }
    if (error instanceof EscalationDeniedError) {
      io.stderr(`alm: escalation not granted: ${describeEscalation(error.result)}\n`);
      return 3;
    }
    if (error instanceof LeaseLostError) {
      if (io.signal?.aborted) {
        io.stderr("alm: interrupted; lease released\n");
        return 130;
      }
      io.stderr(`alm: ${error.message}\n`);
      return 4;
    }
    io.stderr(`alm: ${message(error)}\n`);
    return error instanceof RateLimitedError ? 5 : 1;
  }
}

function claimOptions(flags: Map<string, string | true>): ClaimOptions {
  const ttl = str(flags.get("ttl"));
  const mode = str(flags.get("mode"));
  if (mode !== undefined && mode !== "exclusive" && mode !== "shared") throw new UsageError("--mode must be exclusive or shared.");
  return { ttlMs: ttl ? parseDuration(ttl) : undefined, etaMs: duration(flags, "eta"), mode: mode as LeaseMode | undefined, purpose: str(flags.get("purpose")) };
}

function duration(flags: Map<string, string | true>, name: string): number | undefined {
  const text = flags.get(name);
  if (text === true || text === "") throw new UsageError(`--${name} needs a value.`);
  return text === undefined ? undefined : parseDuration(text);
}

/** A fencing token is a whole number. Whether it is valid for a write is the service's call. */
function parseToken(text: string): number {
  if (!/^\d+$/.test(text.trim())) throw new UsageError(`Not a fencing token: ${text}. Give a whole number.`);
  return Number(text.trim());
}

function wholeNumber(flags: Map<string, string | true>, name: string): number | undefined {
  const text = str(flags.get(name));
  if (text !== undefined && !/^\d+$/.test(text)) throw new UsageError(`--${name} must be a whole number.`);
  return text === undefined ? undefined : Number(text);
}

function describeFence(r: FenceValidation): string {
  const current = r.currentToken === undefined ? "" : ` (current token ${r.currentToken})`;
  if (r.problem === "superseded") return `token ${r.fencingToken} on ${r.key} is superseded${current}`;
  if (r.problem === "not_covering") return `token ${r.fencingToken} belongs to the lease on ${r.lease?.key}, which covers only part of ${r.key}${current}`;
  if (r.problem === "not_held") return `no live lease on ${r.key} has token ${r.fencingToken} (released or expired)${current}`;
  return `${r.problem ?? "invalid"}${current}`;
}

/**
 * One line on how "the resource is free" was established for a takeover (docs/issues/016), from
 * fields the service controls. A probe's own note is untrusted text: it stays in the JSON only.
 */
export function describeTakeoverProbe(r: TakeoverResult): string | undefined {
  if (!("probe" in r) || !r.probe) return undefined;
  const p = r.probe;
  if (p.source === "client") {
    return p.confirmed
      ? "no probe is configured for this resource; the takeover relied on your --probe-confirmed-free (client-asserted)."
      : "takeover refused: no probe is configured for this resource, so check it is free yourself, then pass --probe-confirmed-free.";
  }
  if (p.verdict === "free") return `the service's probe confirmed the resource free (${p.checks.map((c) => c.host).join(", ")}, ${p.latencyMs} ms).`;
  if (p.verdict === "busy") return `takeover refused: the service's probe says the resource is in use (${p.checks.filter((c) => c.verdict === "busy").map((c) => c.prefix).join(", ")}).`;
  const failed = p.checks.filter((c) => c.verdict === "error").map((c) => `${c.prefix} ${c.error}${c.status ? ` ${c.status}` : ""}`);
  return `takeover refused: the service's probe gave no usable answer (${failed.join(", ")}). Your --probe-confirmed-free does not count where a probe is configured.`;
}

function describeDenied(error: LeaseDeniedError): string {
  return describeRefusal(error.result);
}

/** What a holder said about when it will be done, as of the reply. Empty if it said nothing, or the service is older. */
function finish({ etaInMs }: Pick<LeaseHolder, "etaInMs">): string {
  if (typeof etaInMs !== "number") return "";
  const time = timeOf(etaInMs);
  return etaInMs >= 0 ? ` (expects to be done in ${time})` : ` (overdue: expected to be done ${time} ago)`;
}

function timeOf(ms: number): string {
  const s = Math.round(Math.abs(ms) / 1000);
  return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m` : `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
}

/** Who has the key, or, if nobody has it, for whom it is kept (docs/design.md "The queue"). A service without the queue sends no `ahead`. */
function describeConflict({ holders, ahead = [], moreAhead = 0 }: Extract<ClaimResult, { status: "conflict" }>): string {
  const count = ahead.length + moreAhead;
  const others = (n: number) => `${n} other waiting ${n === 1 ? "agent goes" : "agents go"} first`;
  if (holders.length > 0) return `held by ${holders.map((h) => `${h.agentId} on ${h.key}${finish(h)}`).join(", ")}${count > 0 ? `; ${others(count)}` : ""}`;
  if (count === 0) return "conflict";
  const [first] = ahead;
  return `free, but kept for ${first.agentId}, which has waited ${timeOf(first.waitedMs)} for ${first.key}${count > 1 ? `; then ${others(count - 1)}` : ""}`;
}

const NOT_KNOWN: Record<WaitUnknown, string> = {
  no_finish_time: "a holder did not say when it will be done",
  overdue: "a holder is overdue",
  others_first: "those that go first do not say how long they need",
};

/** When a wait may be served, `inMs` from now. It is never told as more than it is (docs/design.md "How long a wait may take"). */
function chance(estimate: { inMs: number; notBefore?: true } | { unknown: WaitUnknown }): string {
  if ("unknown" in estimate) return `when is not known: ${NOT_KNOWN[estimate.unknown] ?? "the service gave no known reason"}`;
  return estimate.notBefore ? `not before about ${timeOf(estimate.inMs)} from now` : `expected in about ${timeOf(estimate.inMs)}`;
}

/**
 * The waiting agents, a line for each, in the order in which they go: who has its turn, then the others in line, then who has
 * no place. All of it is the service's word, which lists the oldest first. Purposes stay in the JSON of `alm state`.
 */
function describeLine({ serverTime: now = Date.now(), waits, kept = [], leases }: Awaited<ReturnType<AlmClient["state"]>>): string {
  if (!waits) return "This service does not say who is waiting.\n";
  if (waits.length === 0) return "Nobody is waiting.\n";
  const byId = new Map(waits.map((w) => [w.id, w]));
  const until = new Map(leases.map((l) => [l.id, l.etaAt === undefined ? {} : { etaInMs: l.etaAt - now }]));
  const order = (w: WaitView) => (w.next ? 0 : w.noPlace ? 2 : 1);
  const some = (texts: string[]) => `${texts.slice(0, 3).join(", ")}${texts.length > 3 ? ` and ${texts.length - 3} more` : ""}`;
  const lines = [...waits].sort((a, b) => order(a) - order(b)).map((w) => {
    const where = w.next ? "next" : w.noPlace ? "no place" : w.place === undefined ? "waiting" : `place ${w.place}`;
    const facts = [`${where}: ${w.agentId} for ${some(w.keys ?? [w.key])} (${w.mode}), has waited ${timeOf(now - w.since)}`];
    if (w.next) facts.push("gets it when it asks again");
    if (w.noPlace === "quiet") facts.push(`others go first until it asks again, which it last did ${timeOf(now - w.askedAt)} ago`);
    if (w.noPlace === "refused") facts.push("it has none now, for example because of what it holds");
    if (w.blockedBy.length > 0) {
      facts.push(`in its way: ${some(w.blockedBy.map((b) => `${b.agentId} on ${b.key}${finish(until.get(b.leaseId) ?? {})}`))}`);
    }
    const first = w.behind === undefined ? undefined : byId.get(w.behind);
    if (first) facts.push(`behind ${first.agentId}${w.place !== undefined && w.place > 2 ? ` and ${w.place - 2} more` : ""}`);
    if (w.estimate) facts.push(chance("unknown" in w.estimate ? w.estimate : { inMs: w.estimate.at - now, notBefore: w.estimate.notBefore }));
    return facts.join("; ");
  });
  if (waits.every((w) => w.place === undefined && !w.noPlace)) lines.unshift("Nobody has a place in line: whoever claims first goes first.");
  const free = kept.map((k) =>
    `${k.key} is free, but kept for ${k.agentId} for ${timeOf(k.until - now)} more, unless it asks again${k.shareable ? "; others can share it" : ""}${
      byId.get(k.waitId)?.next ? "" : "; it is not its turn yet, so an agent that already holds something later in the order may get it first"}`);
  return `${[...lines, ...free].join("\n")}\n`;
}

/** Why a wait is not on record. The numbers are the service's (docs/design.md "Waiting limits"), and may change there. */
const NOT_RECORDED: Record<WaitNotRecorded, string> = {
  agent_limit: "this agent has too many open waits, or too many keys in them",
  workspace_limit: "the workspace has too many open waits, or too many keys in them",
  error: "the service had a fault with it",
};

/** One line on why a claim (single or batch) was refused, from fields the service controls. */
function describeRefusal(r: Exclude<ClaimResult, { status: "granted" }>): string {
  if (r.status === "conflict") return describeConflict(r);
  if (r.status === "upgrade_conflict") return `cannot upgrade ${r.key} to exclusive while ${r.holders.map((h) => h.agentId).join(", ")} also hold it. Release your shared lease, then claim exclusive.`;
  // The service's message names the key that should have come first (docs/issues/096); older services send none.
  if (r.status === "rank_violation") return `rank violation: ${r.message ?? `${r.requested.key} sorts before ${r.highestHeld.key}, which you hold. Release first.`}`;
  if (r.status === "escalated") return `the workspace is escalated (${r.escalation.escalation?.state ?? "active"}) by ${r.escalation.agentId}. Wait until it ends.`;
  return r.status;
}

/** One line on why an escalation is not active, from fields the service controls (the reason stays in the JSON). */
function describeEscalation(r: EscalationResult): string {
  if (r.status === "pending") return `still waiting for ${r.waitingOn.length} lease(s) of other agents: ${r.waitingOn.map((h) => `${h.agentId} on ${h.key}${finish(h)}`).join(", ")}. The pending escalation was released.`;
  if (r.status === "escalation_conflict") return `${r.escalation.agentId} already holds the workspace escalation (${r.escalation.escalation?.state ?? "active"}). Escalations are not queued; try again after it ends.`;
  if (r.status === "rank_violation") return `you hold ${r.highestHeld.key}. An escalation comes before every resource: release your leases first.`;
  return r.status;
}

function message(error: unknown): string {
  if (error instanceof RateLimitedError) {
    const wait = error.retryAfterMs === undefined ? "" : ` Retry in about ${Math.ceil(error.retryAfterMs / 1000)}s.`;
    return `rate limited${error.scope ? ` (${error.scope})` : ""}: the service is refusing requests for now.${wait}`;
  }
  if (error instanceof InvalidInputError) return `invalid input${error.field ? ` in ${error.field}` : ""}: ${error.message}`;
  if (error instanceof PayloadTooLargeError) return `request too large: ${error.message}`;
  if (error instanceof AlmError) return `${error.code}: ${error.message}`;
  if (error instanceof AlmNetworkError) return `${error.message} (${(error.cause as Error | undefined)?.message ?? "network error"})`;
  return error instanceof Error ? error.message : String(error);
}

const str = (v: string | true | undefined) => (typeof v === "string" ? v : undefined);

function need(value: string | undefined, what: string): string {
  if (!value) throw new UsageError(`Give ${what}.`);
  return value;
}
