// Pure checks for the partner demo (docs/partner-demo.md). No Node or Cloudflare imports, so the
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

export interface DemoArgs {
  present: boolean;
  port?: number;
}

/** `--present` and `--port N`. Anything else is refused, not ignored. */
export function parseDemoArgs(argv: string[]): DemoArgs {
  const args: DemoArgs = { present: false };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--present") args.present = true;
    else if (argv[i] === "--port") {
      const port = Number(argv[++i]);
      if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error("--port needs a number from 1024 to 65535.");
      args.port = port;
    } else throw new Error(`Unknown option ${argv[i]}. Use --present or --port N.`);
  }
  return args;
}
