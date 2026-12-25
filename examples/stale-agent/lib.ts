// Pure logic for the stale-agent demo: no Node or Cloudflare imports. It decides nothing. ALM has already granted or refused,
// and PostgreSQL has already accepted or refused. This reads ALM's ledger and PostgreSQL's log and rows, and says whether what
// they did is what the demo claims.

import type { LedgerEvent } from "../../src/client/client.ts";

/** ALM's normal interval is 60 seconds. Both count an agent as gone after three. */
export const DEMO_HEARTBEAT_MS = 2_000;

export const KEY = "production";
export const NOTES_KEY = "release-notes";

/** How far an agent is. It never says how a write went. */
export type Step = "waiting" | "owner" | "entered" | "wrote" | "working" | "ready" | "wrote_late" | "done";
export type AgentLine = { step: Step } | { error: string };

export interface Row {
  version: string;
  /** The database login that wrote it, filled in by the database. */
  written_by: string;
}
export const ROLE = { a: "agent_a", b: "agent_b" };

/** One message that PostgreSQL received from an agent, and its answer if that was an error. All of it from PostgreSQL's log. */
export interface Message {
  at: number;
  pid: number;
  sql: string;
  error?: { code: string; message: string };
  /** The log's own lines about it. */
  lines: string[];
}

/** The messages that one login sent to one database. The log is written with the prefix in postgres.ts. */
export function messages(log: string, role: string, database: string): Message[] {
  const found: Message[] = [];
  for (const l of log.split("\n")) {
    const m = /^(\S+) (\S+) UTC \[(\d+)\] (\S*)@(\S*) (\w{5}) (\w+): {2}(.*)$/.exec(l);
    if (!m || m[4] !== role || m[5] !== database) continue;
    const [pid, code, level, text] = [Number(m[3]), m[6], m[7], m[8]];
    if (level === "LOG" && text.startsWith("statement: ")) found.push({ at: Date.parse(`${m[1]}T${m[2]}Z`), pid, sql: text.slice(11), lines: [l] });
    const last = found.filter((f) => f.pid === pid).at(-1);
    if (level === "ERROR" && last) {
      last.error = { code, message: text };
      last.lines.push(l);
    }
  }
  return found;
}

/** A line or a message without the grant in it: its place is taken by the start of its signature, or by nothing. */
export const redact = (l: string, id = true) => l.replace(/alm1\.[^']*\.([0-9a-f]{8})[0-9a-f]*/g, id ? "<grant $1>" : "<grant>");

/** What the grant in a message says, as PostgreSQL received it. */
export function grantIn(m: Message | undefined): { id: string; agent: string; generation: number; expires: number } | undefined {
  const g = /alm1\.[^.']+\.([0-9a-f]+)\.([0-9a-f]{8})/.exec(m?.sql ?? "");
  if (!g) return undefined;
  const { agent, generation, expires } = JSON.parse(new TextDecoder().decode(Uint8Array.from(g[1].match(/../g)!, (h) => parseInt(h, 16))));
  return { id: g[2], agent, generation, expires: Date.parse(expires) };
}

/** The messages of one agent that write this value, first one first. */
export const writing = (ms: Message[], value: string) => ms.filter((m) => m.sql.includes(`'${value}'`));

/** Everything one run left behind. Nothing here is an agent's word for it. */
export interface Run {
  ids: { a: string; b: string };
  /** The operating system said that A's process was stopped. */
  frozen: boolean;
  /** From PostgreSQL's log: everything each agent sent. */
  sent: { a: Message[]; b: Message[] };
  /** The row, read by the database's administrator after each of the three writes. */
  after: { v41: Row; v43: Row; v42: Row };
  /** The newest generation the database has recorded for the key. */
  mark: number;
  ledger: LedgerEvent[];
}

export interface Check {
  ok: boolean;
  text: string;
}

/** The two generations, from ALM's ledger: B's takeover, and the claim of the lease that it ended. */
export function generations(run: Run): { a: number; b: number } | undefined {
  const t = run.ledger.find((e) => e.event === "takeover" && e.key === KEY && e.agentId === run.ids.b);
  const claim = run.ledger.find((e) => e.event === "claim_granted" && e.agentId === run.ids.a && e.leaseId === t?.previous?.leaseId);
  return t?.fencingToken !== undefined && claim?.fencingToken !== undefined ? { a: claim.fencingToken, b: t.fencingToken } : undefined;
}

export const landed = (row: Row, version: string, role: string) => row.version === version && row.written_by === role;

/** What the control database lacks. Everything else must be the same: tables, permissions, functions and logins. */
export const REMOVED = ["function alm.enter(text)", "trigger alm_guard on production", "trigger alm_guard on release_notes"];

/** The names of what differs between two databases, given a description of every object in each. */
export function differences(x: Record<string, string>, y: Record<string, string>): string[] {
  return [...new Set([...Object.keys(x), ...Object.keys(y)])].filter((k) => x[k] !== y[k]).sort();
}

/** What an agent sent, up to the end of the comparison. The grants differ, and so does how often B had to ask. */
const script = (ms: Message[], last: string) => {
  const end = ms.findIndex((m) => m.sql.includes(`'${last}'`));
  return ms.slice(0, end + 1).map((m) => redact(m.sql, false)).filter((sql, i, all) => sql !== all[i - 1]).join("\n");
};
const sameScript = (x: Run, y: Run) =>
  ([["a", "v42"], ["b", "v43: fixes checkout"]] as const).every(([who, last]) => script(x.sent[who], last) !== "" && script(x.sent[who], last) === script(y.sent[who], last));

/** Agent A was stopped, and went on by itself: one database session, after B's write, with no word from ALM since the takeover. */
function reallyResumed(run: Run): boolean {
  const [late, b] = [writing(run.sent.a, "v42")[0], writing(run.sent.b, "v43")[0]];
  const takeover = run.ledger.findIndex((e) => e.event === "takeover");
  if (!late || !b || takeover < 0) return false;
  const contact = run.ledger.slice(takeover).some((e) => e.agentId === run.ids.a && e.ts <= late.at);
  return run.frozen && landed(run.after.v41, "v41", ROLE.a) && late.at > b.at && new Set(run.sent.a.map((m) => m.pid)).size === 1 && !contact;
}

/** The grants that PostgreSQL received are those of the two owners in ALM's ledger. */
function rightGrants(run: Run): boolean {
  const [g, a, b] = [generations(run), grantIn(writing(run.sent.a, "v42")[0]), grantIn(writing(run.sent.b, "v43")[0])];
  return !!g && g.b > g.a && a?.generation === g.a && a.agent === run.ids.a && b?.generation === g.b && b.agent === run.ids.b;
}

const refusedAs = (m: Message | undefined, reason: string) => m?.error?.code === "ALM01" && m.error.message === `ALM ${reason}`;

export function verdict(control: Run, enforced: Run, differ: string[]): Check[] {
  const [first, late, bare] = [writing(enforced.sent.a, "v41")[0], ...writing(enforced.sent.a, "v42")];
  const [firstGrant, lateGrant] = [grantIn(first), grantIn(late)];
  const old = writing(enforced.sent.b, "late")[0];
  const renewal = enforced.ledger.filter((e) => e.agentId === enforced.ids.a && e.event.startsWith("grant_")).at(-1);
  return [
    { ok: JSON.stringify(differ) === JSON.stringify(REMOVED), text: "FAIR COMPARISON: the two databases differ in ALM's checks only. Tables, logins and permissions are the same." },
    { ok: sameScript(control, enforced), text: "FAIR COMPARISON: PostgreSQL received the same messages from both agents in both runs, every deployment with a signed grant." },
    { ok: rightGrants(control) && rightGrants(enforced), text: "In both runs ALM gave Agent B a higher generation, and each agent showed PostgreSQL its own grant." },
    { ok: reallyResumed(control) && reallyResumed(enforced), text: "In both runs Agent A was frozen by the operating system, resumed on the same connection, and heard nothing from ALM." },
    {
      ok: landed(control.after.v43, "v43", ROLE.b) && landed(control.after.v42, "v42", ROLE.a) && !control.sent.a.some((m) => m.error),
      text: "WITHOUT enforcement: Agent A's late write replaced Agent B's.",
    },
    { ok: enforced.mark === generations(enforced)?.b && landed(enforced.after.v43, "v43", ROLE.b), text: "WITH enforcement: PostgreSQL recorded Agent B's generation, and Agent B's write is there." },
    { ok: refusedAs(late, "superseded") && landed(enforced.after.v42, "v43", ROLE.b), text: "WITH enforcement: PostgreSQL refused Agent A's late write as superseded, and Agent B's data is still there." },
    {
      ok: !!late && !!lateGrant && lateGrant.id === firstGrant?.id && !first.error && lateGrant.expires - late.at > 7_000,
      text: "It was not an expiry: Agent A showed the grant it had from the start, with time left on it.",
    },
    {
      ok: !!bare && !grantIn(bare) && refusedAs(bare, "no_grant") && refusedAs(old, "expired") && old.at > (grantIn(old)?.expires ?? Infinity) && renewal?.event === "grant_denied" && !!renewal.detail?.startsWith("not_owner"),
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
