import { describe, expect, it } from "vitest";
import { DEMO_HEARTBEAT_MS, differences, grantIn, KEY, ledgerLines, messages, parseArgs, redact, REMOVED, ROLE, verdict, writing, type Run } from "../examples/stale-agent/lib";
import { DEFAULT_CONFIG, type LedgerEvent } from "../src/core/types";

// The stale-agent demo's checks (docs/stale-agent-demo.md). Each must be able to fail: a demo that always says PASS proves
// nothing. The demo itself runs in CI, against a real service and a real PostgreSQL.

const T0 = Date.parse("2026-01-01T10:00:00Z");
const hex = (s: string) => [...new TextEncoder().encode(s)].map((b) => b.toString(16).padStart(2, "0")).join("");
const grant = (agent: string, generation: number, expiresIn: number, id: string) => `alm1.k1.${hex(JSON.stringify({ agent, generation, expires: new Date(T0 + expiresIn).toISOString() }))}.${id}${"0".repeat(56)}`;
const A = grant("a", 1, 300_000, "aaaa0001");
const B = grant("b", 2, 307_000, "bbbb0002");
const NOTES = grant("b", 3, 17_500, "bbbb0003");
const tx = (g: string | undefined, write?: string) => ["BEGIN", ...(g ? [`SELECT alm.enter('${g}')`] : []), ...(write ? [write] : []), "COMMIT"].join("; ");
const deploy = (v: string) => `UPDATE production SET version = '${v}', written_by = current_user`;

/** PostgreSQL's log of one run, in its own format. */
function log(database: string, refuses: boolean): string {
  const lines: string[] = [];
  const write = (ms: number, pid: number, role: string, sql: string, refused?: string) => {
    const at = new Date(T0 + ms).toISOString().replace("T", " ").replace("Z", " UTC");
    lines.push(`${at} [${pid}] ${role}@${database} 00000 LOG:  statement: ${sql}`);
    if (!refused) return;
    lines.push(`${at} [${pid}] ${role}@${database} ALM01 ERROR:  ALM ${refused}`, `${at} [${pid}] ${role}@${database} ALM01 CONTEXT:  PL/pgSQL function alm.refuse(text) line 2 at RAISE`, `\tSQL statement "x"`);
    lines.push(`${at} [${pid}] ${role}@${database} ALM01 STATEMENT:  ${sql}`, `${at} [${pid}] ${role}@${database} 00000 LOG:  statement: ROLLBACK`);
  };
  const [a, b] = [ROLE.a, ROLE.b];
  write(10, 7, a, "SELECT alm.epoch() AS epoch");
  write(20, 7, a, tx(A, deploy("v41")));
  for (let i = 0; i < (refuses ? 5 : 4); i++) write(900 + i * 1000, 8, b, "SELECT 1 FROM production FOR UPDATE NOWAIT");
  write(7_010, 8, b, tx(B));
  write(7_100, 8, b, tx(B, deploy("v43")));
  write(7_200, 8, b, tx(NOTES, "UPDATE release_notes SET body = 'v43: fixes checkout'"));
  write(9_000, 7, a, tx(A, deploy("v42")), refuses ? "superseded" : undefined);
  if (refuses) {
    write(9_100, 7, a, tx(undefined, deploy("v42")), "no_grant");
    write(17_600, 8, b, tx(NOTES, "UPDATE release_notes SET body = 'late'"), "expired");
  }
  return lines.join("\n");
}

function run(enforced: boolean): Run {
  const row = (seq: number, ms: number, event: LedgerEvent["event"], agentId: string, more: Partial<LedgerEvent> = {}): LedgerEvent => ({ seq, ts: T0 + ms, event, agentId, key: KEY, ...more });
  const text = log("db", enforced);
  const [byA, byB] = [ROLE.a, ROLE.b];
  return {
    ids: { a: "a", b: "b" },
    frozen: true,
    sent: { a: messages(text, byA, "db"), b: messages(text, byB, "db") },
    after: { v41: { version: "v41", written_by: byA }, v43: { version: "v43", written_by: byB }, v42: enforced ? { version: "v43", written_by: byB } : { version: "v42", written_by: byA } },
    mark: enforced ? 2 : 0,
    ledger: [
      row(1, 5, "claim_granted", "a", { fencingToken: 1, leaseId: "l1" }),
      row(2, 15, "grant_issued", "a", { fencingToken: 1 }),
      row(3, 30, "heartbeat", "a", { key: undefined }),
      row(4, 900, "takeover_denied", "b"),
      row(5, 1_900, "takeover_denied", "b"),
      row(6, 7_000, "takeover", "b", { fencingToken: 2, leaseId: "l2", previous: { leaseId: "l1", fencingToken: 1 } }),
      ...(enforced ? [row(7, 9_200, "grant_denied", "a", { detail: "not_owner: resource=db" })] : []),
    ],
  };
}

/** The numbers of the checks that fail after a change to a good pair of runs. */
function failing(change: (c: Run, e: Run, differ: string[]) => void): number[] {
  const [c, e, differ] = [run(false), run(true), [...REMOVED]];
  change(c, e, differ);
  return verdict(c, e, differ).flatMap((check, i) => (check.ok ? [] : [i]));
}
const late = (r: Run) => writing(r.sent.a, "v42")[0];

describe("the stale-agent demo's checks", () => {
  it("pass for a run that shows what the demo claims", () => {
    expect(failing(() => {})).toEqual([]);
    expect(verdict(run(false), run(true), REMOVED)).toHaveLength(9);
  });

  it.each<[string, number | number[], (c: Run, e: Run, differ: string[]) => void]>([
    ["the databases differ in a permission too", 0, (_c, _e, d) => d.push("table production")],
    ["the control database still has a check", 0, (_c, _e, d) => d.pop()],
    ["the control's Agent A sends something else", 1, (c) => (late(c).sql = late(c).sql.replace("current_user", "'x'"))],
    ["the control's Agent A shows no grant", [1, 2], (c) => (late(c).sql = tx(undefined, deploy("v42")))],
    ["the control's Agent B leaves a step out", 1, (c) => c.sent.b.splice(-3, 1)],
    ["ALM's ledger has no takeover", [2, 3, 5], (_, e) => (e.ledger = e.ledger.filter((r) => r.event !== "takeover"))],
    ["B's generation is not higher", 2, (c) => (c.ledger[5].fencingToken = 1)],
    ["A shows a grant for another generation", 2, (c) => (late(c).sql = tx(grant("a", 2, 300_000, "aaaa0001"), deploy("v42")))],
    ["A was never stopped", 3, (_, e) => (e.frozen = false)],
    ["A wrote before B", 3, (_, e) => (late(e).at = T0 + 7_050)],
    ["A came back on another connection", 3, (_, e) => (late(e).pid = 9)],
    ["ALM dealt with A before its late write", 3, (_, e) => (e.ledger[6].ts = T0 + 8_000)],
    ["without enforcement, A's write was refused too", 4, (c) => (late(c).error = { code: "ALM01", message: "ALM superseded" })],
    ["without enforcement, B's data survived", 4, (c) => (c.after.v42 = c.after.v43)],
    ["without enforcement, someone else's login wrote v42", 4, (c) => (c.after.v42.written_by = ROLE.b)],
    ["the database did not record B's generation", 5, (_, e) => (e.mark = 1)],
    ["B's write is not there", 5, (_, e) => (e.after.v43 = e.after.v41)],
    ["PostgreSQL logged no refusal", 6, (_, e) => (late(e).error = undefined)],
    ["A was refused for another reason", 6, (_, e) => (late(e).error!.message = "ALM expired")],
    ["something other than the guard refused A", 6, (_, e) => (late(e).error!.code = "42501")],
    ["A's data is there after all", 6, (_, e) => (e.after.v42 = { version: "v42", written_by: ROLE.a })],
    ["A's grant had been renewed", 7, (_, e) => (late(e).sql = tx(grant("a", 1, 300_000, "aaaa9999"), deploy("v42")))],
    ["A's grant was about to expire", 7, (_, e) => (late(e).sql = tx(grant("a", 1, 15_000, "aaaa0001"), deploy("v42")))],
    ["a bare UPDATE went through", 8, (_, e) => (writing(e.sent.a, "v42")[1].error = undefined)],
    ["an expired grant was called superseded", 8, (_, e) => (writing(e.sent.b, "late")[0].error!.message = "ALM superseded")],
    ["ALM renewed A's grant", 8, (_, e) => (e.ledger[6].event = "grant_issued")],
  ])("fail when %s", (_, check, change) => {
    expect(failing(change)).toEqual([check].flat());
  });
});

describe("the evidence", () => {
  it("is what PostgreSQL logged for that login in that database", () => {
    const text = `${log("one", true)}\n${log("two", false)}\nnot a log line`;
    const sent = messages(text, ROLE.a, "one");
    expect(sent.map((m) => m.error?.message)).toEqual([undefined, undefined, "ALM superseded", undefined, "ALM no_grant", undefined]);
    expect(sent[2]).toMatchObject({ at: T0 + 9_000, pid: 7, error: { code: "ALM01" } });
    expect(messages(text, ROLE.a, "two").every((m) => !m.error)).toBe(true);
    expect(messages(text, "nobody", "one")).toEqual([]);
  });

  it("reads the grant that PostgreSQL received, and never shows it whole", () => {
    const m = late(run(true));
    expect(grantIn(m)).toEqual({ id: "aaaa0001", agent: "a", generation: 1, expires: T0 + 300_000 });
    expect(grantIn(writing(run(true).sent.a, "v42")[1])).toBeUndefined();
    expect(redact(m.lines[0])).toContain("alm.enter('<grant aaaa0001>'); UPDATE production");
    expect(redact(m.lines.join())).not.toContain("alm1.");
  });

  it("names everything that differs between two databases", () => {
    expect(differences({ a: "1", b: "1", c: "1" }, { a: "1", b: "2", d: "1" })).toEqual(["b", "c", "d"]);
  });
});

describe("the stale-agent demo", () => {
  it("shortens the takeover in its own Worker only", () => {
    expect(DEMO_HEARTBEAT_MS * DEFAULT_CONFIG.staleFactor).toBe(6_000);
    expect(DEFAULT_CONFIG.heartbeatIntervalMs * DEFAULT_CONFIG.staleFactor).toBe(180_000);
  });

  it("tells the ledger in one line for each decision, and counts repeats", () => {
    const lines = ledgerLines(run(true).ledger, { a: "Agent A", b: "Agent B" });
    expect(lines).toHaveLength(6);
    expect(lines[3]).toContain("(2 times)");
    expect(lines[4]).toBe("#6   Agent B  TAKES OVER, generation 1 -> 2");
    expect(lines[5]).toContain("gets no grant: not_owner");
  });

  it("parses its options and refuses others", () => {
    expect(parseArgs([])).toEqual({ present: false, fast: false });
    expect(parseArgs(["--present", "--postgres", "docker"])).toEqual({ present: true, fast: false, postgres: "docker" });
    expect(() => parseArgs(["--postgres", "mysql"])).toThrow("local or docker");
    expect(() => parseArgs(["--fast", "--present"])).toThrow("not both");
    expect(() => parseArgs(["--takeover", "1"])).toThrow("Unknown option");
  });
});
