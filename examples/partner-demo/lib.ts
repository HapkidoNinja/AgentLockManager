// Pure logic for the partner demos (docs/partner-demo.md). No Node or Cloudflare imports, so the
// unit tests run them on made-up ledgers. They decide nothing: the service has already granted or
// refused, and these only read the ledger it wrote and say whether the demo's claims hold.

import type { LedgerEvent } from "../../src/client/client.ts";

export interface Check {
  ok: boolean;
  text: string;
}

const ENDS = new Set(["release", "expire", "takeover"]);

export interface KeyStats {
  granted: number;
  refused: number;
  released: number;
  expired: number;
  /** Grants made while another lease on the key had not ended. Must be 0. */
  overlaps: number;
  /** Every grant's token is higher than the one before it. */
  tokensRise: boolean;
}

/** Replays one exclusively held key's rows, oldest first. */
export function keyStats(events: LedgerEvent[], key: string): KeyStats {
  const stats: KeyStats = { granted: 0, refused: 0, released: 0, expired: 0, overlaps: 0, tokensRise: true };
  const live = new Set<string>();
  let lastToken = 0;
  for (const e of events) {
    if (e.key !== key) continue;
    if (ENDS.has(e.event) && e.leaseId) live.delete(e.leaseId);
    if (e.event === "release") stats.released++;
    if (e.event === "expire") stats.expired++;
    if (e.event === "claim_denied") stats.refused++;
    if (e.event !== "claim_granted" && e.event !== "takeover") continue;
    stats.granted++;
    if (live.size > 0) stats.overlaps++;
    if (e.leaseId) live.add(e.leaseId);
    const token = e.fencingToken ?? 0;
    if (token <= lastToken) stats.tokensRise = false;
    lastToken = token;
  }
  return stats;
}

/** A lease that lapsed (never released), then the next grant on its key: who got it and with which token. */
export function recovery(events: LedgerEvent[], leaseId: string): { expire: LedgerEvent; regrant: LedgerEvent } | undefined {
  const at = events.findIndex((e) => e.event === "expire" && e.leaseId === leaseId);
  if (at < 0) return undefined;
  const expire = events[at];
  const regrant = events.slice(at + 1).find((e) => e.event === "claim_granted" && e.key === expire.key);
  return regrant ? { expire, regrant } : undefined;
}

/** The demo's shared resource: a named one, not a file. */
export const STAGING_KEY = "deploy:staging";

export interface AuditRow {
  ts: number;
  agent: string;
  token?: number;
  kind: "owner" | "accepted" | "refused" | "info";
  text: string;
}

/** What staging logged about one write (staging.ts). */
export interface WriteRecord {
  ts: number;
  agent: string;
  release: string;
  component: string;
  token?: number;
  accepted: boolean;
  newest: number;
}

/** One timeline from two sources: ownership from the service's ledger, writes from staging's own log. Oldest first. */
export function auditRows(ledger: LedgerEvent[], writes: WriteRecord[], names: Record<string, string>): AuditRow[] {
  const rows: AuditRow[] = [];
  let waiting = "";
  for (const e of ledger) {
    if (e.key !== STAGING_KEY) continue;
    const agent = names[e.agentId ?? ""] ?? "?";
    const row = (kind: AuditRow["kind"], text: string) => rows.push({ ts: e.ts, agent, token: e.fencingToken, kind, text });
    if (e.event === "claim_granted") row("owner", "becomes the owner");
    else if (e.event === "expire") row("owner", "loses ownership: the lease expired without a heartbeat");
    else if (e.event === "release") row("info", "releases ownership");
    // An agent that waits asks again and again. One row says it.
    else if (e.event === "claim_denied" && waiting !== agent) row("info", "is refused ownership: another agent has it");
    waiting = e.event === "claim_denied" ? agent : e.event === "heartbeat" ? waiting : "";
  }
  for (const w of writes) {
    const text = w.accepted
      ? `deploys ${w.component} ${w.release}`
      : w.token === undefined
        ? `REFUSED: ${w.component} ${w.release} came without a token`
        : `REFUSED: ${w.component} ${w.release}. Token ${w.token} was superseded by ${w.newest}`;
    rows.push({ ts: w.ts, agent: w.agent, token: w.token, kind: w.accepted ? "accepted" : "refused", text });
  }
  return rows.sort((a, b) => a.ts - b.ts);
}

/** A partner's own words as a resource key: "Our GPU cluster!" becomes `shared:our-gpu-cluster`. */
export function resourceKey(answer: string): string | undefined {
  const slug = answer.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
  return slug ? `shared:${slug}` : undefined;
}

export interface Usage {
  from?: number;
  to?: number;
  /** Agents granted at least one lease. */
  agents: number;
  /** Distinct keys granted: files and directories, and everything else by the part before the colon. */
  paths: number;
  named: Record<string, number>;
  counts: Record<string, number>;
  /** Older rows were deleted by retention, so the counts are a minimum. */
  pruned: boolean;
}

export function usage(events: LedgerEvent[]): Usage {
  const agents = new Set<string>();
  const keys = new Set<string>();
  const counts: Record<string, number> = {};
  for (const e of events) {
    counts[e.event] = (counts[e.event] ?? 0) + 1;
    if (e.event !== "claim_granted") continue;
    if (e.agentId) agents.add(e.agentId);
    if (e.key) keys.add(e.key);
  }
  const named: Record<string, number> = {};
  let paths = 0;
  for (const key of keys) {
    if (key.startsWith("path:")) paths++;
    else named[key.split(":")[0]] = (named[key.split(":")[0]] ?? 0) + 1;
  }
  return { from: events[0]?.ts, to: events.at(-1)?.ts, agents: agents.size, paths, named, counts, pruned: (counts.ledger_pruned ?? 0) > 0 };
}

/** How sure ALM is of each report of a refused write (docs/design.md, "Refused writes"). */
export function refusalCounts(reports: { confidence: string }[]): string {
  if (reports.length === 0) return "0";
  const verified = reports.filter((r) => r.confidence === "verified").length;
  return `${reports.length} (${verified} verified by ALM)`;
}

export function formatUsage(u: Usage, refusals = "unknown"): string[] {
  if (u.from === undefined || u.to === undefined) return ["The ledger is empty."];
  const day = (ts: number) => new Date(ts).toISOString().slice(0, 16).replace("T", " ");
  const n = (event: string) => u.counts[event] ?? 0;
  const line = (label: string, value: number | string) => `  ${label.padEnd(34)} ${value}`;
  return [
    `Ledger from ${day(u.from)} to ${day(u.to)} UTC${u.pruned ? " (older rows were deleted, so counts are a minimum)" : ""}`,
    line("Agents that held a lease", u.agents),
    line("Files and directories leased", u.paths),
    line("Other resources leased", Object.entries(u.named).map(([k, c]) => `${k} (${c})`).join(", ") || 0),
    line("Leases granted", n("claim_granted")),
    line("Claims refused", n("claim_denied")),
    line("Leases released", n("release")),
    line("Leases expired", n("expire")),
    line("Takeovers of a stale lease", n("takeover")),
    line("Takeovers refused", n("takeover_denied")),
    line("Refused writes reported", refusals),
    "",
    "A refused claim is evidence of contention, not of a prevented incident.",
    "Refused writes are counted only for resources that report them, and kept for 30 days.",
  ];
}

export interface DemoArgs {
  present: boolean;
  /** Adds a part with two real coding agents. Needs --present. */
  live: boolean;
  port?: number;
}

/** `--present`, `--live` and `--port N`. Anything else is refused, not ignored. */
export function parseDemoArgs(argv: string[]): DemoArgs {
  const args: DemoArgs = { present: false, live: false };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--present") args.present = true;
    else if (argv[i] === "--live") args.live = true;
    else if (argv[i] === "--port") {
      const port = Number(argv[++i]);
      if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error("--port needs a number from 1024 to 65535.");
      args.port = port;
    } else throw new Error(`Unknown option ${argv[i]}. Use --present, --live or --port N.`);
  }
  if (args.live && !args.present) throw new Error("--live needs --present.");
  return args;
}
