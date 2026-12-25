// Pure logic for the stale-agent demo: no Node or Cloudflare imports. It decides nothing. ALM has already granted or refused,
// and PostgreSQL has already accepted or refused. This only says whether what they did is what the demo claims.

import type { LedgerEvent } from "../../src/client/client.ts";

/** ALM's normal interval is 60 seconds. Both count an agent as gone after three. */
export const DEMO_HEARTBEAT_MS = 2_000;

export const KEY = "production";
export const NOTES_KEY = "release-notes";

/** What a database answered to one write. `code` is the SQLSTATE and `message` PostgreSQL's own text. */
export type WriteResult = { accepted: true } | { accepted: false; code: string; message: string };

/** What an agent prints: one JSON object a line, dated by its own clock. */
export type AgentEvent = { at: number } & (
  | { type: "waiting"; reason: string }
  | { type: "owner"; generation: number; how: "claim" | "takeover"; leaseId: string }
  /** `id` is the start of the grant's signature: enough to see that it is the same grant, useless to anyone else. */
  | { type: "grant"; id: string; generation: number; issuedAt: number; expiresAt: number }
  | { type: "entered"; generation: number }
  | { type: "write"; version: string; generation: number; grantId?: string; backendPid: number; result: WriteResult }
  | { type: "working"; version: string }
  | { type: "asked_alm"; answer: string }
  | { type: "no_grant"; result: WriteResult }
  | { type: "own_expired"; result: WriteResult; expiredAgoMs: number }
  | { type: "error"; message: string }
);
export type EventOf<T extends AgentEvent["type"]> = Extract<AgentEvent, { type: T }>;

export interface Row {
  version: string;
  written_by: string;
}

/** Everything one run left behind: from the two agents, from PostgreSQL and from ALM. */
export interface Run {
  a: { id: string; owner: EventOf<"owner">; first: EventOf<"write">; late: EventOf<"write"> };
  b: { id: string; owner: EventOf<"owner">; write: EventOf<"write"> };
  /** The operating system said that A's process was stopped. */
  frozen: boolean;
  /** Read by the database's administrator at the end, not reported by an agent. */
  production: Row;
  ledger: LedgerEvent[];
}
export interface EnforcedRun extends Run {
  grants: { first: EventOf<"grant">; late: EventOf<"grant"> };
  entered: EventOf<"entered">;
  /** The newest generation the database has for the key. */
  mark: number;
  /** PostgreSQL's own log: the errors of A's session, each with the statement that caused it. */
  log: string[];
  others: { noGrant: WriteResult; expired: WriteResult; askedAlm: string };
}

export interface Check {
  ok: boolean;
  text: string;
}

const refusedAs = (r: WriteResult, reason: string) => !r.accepted && r.code === "ALM01" && r.message === `ALM ${reason}`;

/** PostgreSQL logged the refusal together with the message it had received: A's grant, and the UPDATE to v42. */
const reachedPostgres = (log: string[], grantId: string | undefined, version: string) =>
  log.some((l, i) => l.includes("ERROR:  ALM superseded") && !!grantId && !!log[i + 1]?.includes(`.${grantId}`) && log[i + 1].includes(`UPDATE production SET version = '${version}'`));

/** A log line without the grant in it: its place is taken by the start of its signature. */
export const redact = (l: string) => l.replace(/alm1\.[^']*\.([0-9a-f]{8})[0-9a-f]*/g, "<grant $1>");

/** The rows between B's takeover and A's late write in which ALM dealt with A. There must be none: ALM did not warn it. */
function contactAfterTakeover(run: Run): LedgerEvent[] {
  const at = run.ledger.findIndex((e) => e.event === "takeover" && e.agentId === run.b.id);
  return at < 0 ? run.ledger : run.ledger.slice(at).filter((e) => e.agentId === run.a.id && e.ts <= run.a.late.at);
}

const tookOver = (run: Run) =>
  run.ledger.some((e) => e.event === "takeover" && e.agentId === run.b.id && e.fencingToken === run.b.owner.generation && e.previous?.fencingToken === run.a.owner.generation) &&
  run.b.owner.generation > run.a.owner.generation;

/** Agent A was stopped, and went on by itself: the same database session, after B's write, with no word from ALM. */
const reallyResumed = (run: Run) =>
  run.frozen && run.a.first.result.accepted && run.a.late.at > run.b.write.at && run.a.late.backendPid === run.a.first.backendPid && contactAfterTakeover(run).length === 0;

export function verdict(control: Run, enforced: EnforcedRun): Check[] {
  const { grants, others } = enforced;
  const late = enforced.a.late;
  return [
    { ok: tookOver(control) && tookOver(enforced), text: "In both runs ALM gave Agent B a higher generation than Agent A." },
    { ok: reallyResumed(control) && reallyResumed(enforced), text: "In both runs Agent A was frozen by the operating system, resumed on the same database connection, and got no warning from ALM." },
    {
      ok: control.b.write.result.accepted && control.a.late.result.accepted && control.production.version === control.a.late.version,
      text: "WITHOUT enforcement: Agent A's late write was accepted, and replaced Agent B's.",
    },
    {
      ok: enforced.entered.generation === enforced.b.owner.generation && enforced.b.write.result.accepted && enforced.mark === enforced.b.owner.generation,
      text: "WITH enforcement: PostgreSQL recorded Agent B's generation and accepted its write.",
    },
    {
      ok: refusedAs(late.result, "superseded") && enforced.production.version === enforced.b.write.version,
      text: "WITH enforcement: Agent A's late write was refused as superseded, and Agent B's data is still there.",
    },
    {
      ok: reachedPostgres(enforced.log, late.grantId, late.version),
      text: "The refusal came from PostgreSQL: its own log has Agent A's grant, the UPDATE to v42, and the reason.",
    },
    {
      ok: late.grantId === grants.first.id && grants.late.id === grants.first.id && grants.first.generation === enforced.a.owner.generation && grants.first.expiresAt - late.at > 7_000,
      text: "It was not an expiry: Agent A used the grant it had from the start, unchanged, with time left on it.",
    },
    {
      ok: refusedAs(others.noGrant, "no_grant") && refusedAs(others.expired, "expired") && others.askedAlm === "not_owner",
      text: "The reasons differ: no_grant for a bare UPDATE, expired for the owner's own old grant, and ALM does not renew for Agent A.",
    },
  ];
}

export interface Args {
  /** Waits for Enter between the parts. */
  present: boolean;
  /** No pauses for reading. */
  fast: boolean;
  postgres?: "local" | "docker";
}

export function parseArgs(argv: string[]): Args {
  const args: Args = { present: false, fast: false };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--present") args.present = true;
    else if (argv[i] === "--fast") args.fast = true;
    else if (argv[i] === "--postgres") {
      const v = argv[++i];
      if (v !== "local" && v !== "docker") throw new Error("--postgres needs local or docker.");
      args.postgres = v;
    } else throw new Error(`Unknown option ${argv[i]}. Use --present, --fast or --postgres local|docker.`);
  }
  if (args.present && args.fast) throw new Error("Use --present or --fast, not both.");
  return args;
}

/** One line for each thing ALM decided, oldest first. Repeats are counted. */
export function ledgerLines(ledger: LedgerEvent[], names: Record<string, string>): string[] {
  const text: Partial<Record<LedgerEvent["event"], (e: LedgerEvent) => string>> = {
    claim_granted: (e) => `is the owner, generation ${e.fencingToken}`,
    claim_denied: () => "refused: someone else is the owner",
    grant_issued: (e) => `gets a signed grant for generation ${e.fencingToken}`,
    grant_denied: (e) => `gets no grant: ${e.detail?.split(":")[0]}`,
    heartbeat: () => "heartbeat",
    takeover_denied: () => "takeover refused: the owner's heartbeat is too recent",
    takeover: (e) => `TAKES OVER, generation ${e.previous?.fencingToken} -> ${e.fencingToken}`,
  };
  const lines: { line: string; seq: number; n: number }[] = [];
  for (const e of ledger) {
    const say = text[e.event];
    if (!say || !e.agentId || (e.key !== undefined && e.key !== KEY)) continue;
    const line = `${(names[e.agentId] ?? e.agentId).padEnd(8)} ${say(e)}`;
    const last = lines.at(-1);
    if (last?.line === line) last.n++;
    else lines.push({ line, seq: e.seq ?? 0, n: 1 });
  }
  return lines.map(({ line, seq, n }) => `#${String(seq).padEnd(3)} ${line}${n > 1 ? ` (${n} times)` : ""}`);
}
