import { describe, expect, it } from "vitest";
import { DEMO_HEARTBEAT_MS, KEY, ledgerLines, parseArgs, redact, verdict, type EnforcedRun, type Run, type WriteResult } from "../examples/stale-agent/lib";
import { DEFAULT_CONFIG, type LedgerEvent } from "../src/core/types";

// The stale-agent demo's checks (docs/stale-agent-demo.md). Each must be able to fail: a demo that always says PASS proves
// nothing. The demo itself runs in CI, against a real service and a real PostgreSQL.

const refused = (reason: string): WriteResult => ({ accepted: false, code: "ALM01", message: `ALM ${reason}` });
const yes: WriteResult = { accepted: true };

function control(): Run {
  const row = (seq: number, ts: number, event: LedgerEvent["event"], agentId: string, more: Partial<LedgerEvent> = {}): LedgerEvent => ({ seq, ts, event, agentId, key: KEY, ...more });
  return {
    a: {
      id: "a",
      owner: { type: "owner", at: 10, generation: 1, how: "claim", leaseId: "l1" },
      first: { type: "write", at: 20, version: "v41", generation: 1, backendPid: 7, result: yes },
      late: { type: "write", at: 9_000, version: "v42", generation: 1, backendPid: 7, result: yes },
    },
    b: {
      id: "b",
      owner: { type: "owner", at: 7_000, generation: 2, how: "takeover", leaseId: "l2" },
      write: { type: "write", at: 7_100, version: "v43", generation: 2, backendPid: 8, result: yes },
    },
    frozen: true,
    production: { version: "v42", written_by: "Agent A" },
    ledger: [
      row(1, 10, "claim_granted", "a", { fencingToken: 1 }),
      row(2, 30, "heartbeat", "a", { key: undefined }),
      row(3, 900, "takeover_denied", "b"),
      row(4, 1_900, "takeover_denied", "b"),
      row(5, 7_000, "takeover", "b", { fencingToken: 2, previous: { fencingToken: 1 } as LedgerEvent["previous"] }),
      row(6, 9_500, "grant_denied", "a", { detail: "not_owner: x" }),
    ],
  };
}

function enforced(): EnforcedRun {
  const run = control();
  run.a.first.grantId = run.a.late.grantId = "0123abcd";
  run.a.late.result = refused("superseded");
  run.production = { version: "v43", written_by: "Agent B" };
  const grant = { type: "grant" as const, id: "0123abcd", generation: 1, issuedAt: 15, expiresAt: 300_015 };
  return {
    ...run,
    grants: { first: { ...grant, at: 16 }, late: { ...grant, at: 8_999 } },
    entered: { type: "entered", at: 7_050, generation: 2 },
    mark: 2,
    log: ["[7] ERROR:  ALM superseded", "[7] STATEMENT:  BEGIN; SELECT alm.enter('alm1.k.00.0123abcdef'); UPDATE production SET version = 'v42', written_by = 'Agent A'; COMMIT"],
    others: { noGrant: refused("no_grant"), expired: refused("expired"), askedAlm: "not_owner" },
  };
}

/** The numbers of the checks that fail after a change to a good pair of runs. */
function failing(change: (c: Run, e: EnforcedRun) => void): number[] {
  const [c, e] = [control(), enforced()];
  change(c, e);
  return verdict(c, e).flatMap((check, i) => (check.ok ? [] : [i]));
}

describe("the stale-agent demo's checks", () => {
  it("pass for a run that shows what the demo claims", () => {
    expect(failing(() => {})).toEqual([]);
    expect(verdict(control(), enforced())).toHaveLength(8);
  });

  it.each<[string, number | number[], (c: Run, e: EnforcedRun) => void]>([
    ["B's generation is not higher", 0, (c) => (c.b.owner.generation = 1)],
    ["ALM's ledger has no takeover", [0, 1], (_, e) => (e.ledger = e.ledger.filter((r) => r.event !== "takeover"))],
    ["A was never stopped", 1, (_, e) => (e.frozen = false)],
    ["A wrote before B", 1, (_, e) => (e.a.late.at = 7_050)],
    ["A came back on another connection", 1, (_, e) => (e.a.late.backendPid = 9)],
    ["ALM dealt with A before its late write", 1, (_, e) => (e.ledger.find((r) => r.event === "grant_denied")!.ts = 8_000)],
    ["without enforcement, A's write was refused too", 2, (c) => (c.a.late.result = refused("superseded"))],
    ["without enforcement, B's data survived", 2, (c) => (c.production.version = "v43")],
    ["the database did not record B's generation", 3, (_, e) => (e.mark = 1)],
    ["B's write was refused", 3, (_, e) => (e.b.write.result = refused("expired"))],
    ["with enforcement, A's write was accepted", 4, (_, e) => (e.a.late.result = yes)],
    ["A was refused for another reason", 4, (_, e) => (e.a.late.result = refused("expired"))],
    ["something other than the guard refused A", 4, (_, e) => (e.a.late.result = { accepted: false, code: "42501", message: "ALM superseded" })],
    ["A's data is there after all", 4, (_, e) => (e.production.version = "v42")],
    ["PostgreSQL logged no refusal", 5, (_, e) => (e.log = [])],
    ["PostgreSQL never received the write", 5, (_, e) => (e.log[1] = e.log[1].replace(/UPDATE.*;/, ""))],
    ["PostgreSQL received another grant", 5, (_, e) => (e.log[1] = e.log[1].replace("0123abcd", "9999abcd"))],
    ["A's grant had been renewed", 6, (_, e) => (e.grants.late.id = "9999abcd")],
    ["A's grant was about to expire", 6, (_, e) => (e.grants.first.expiresAt = 15_000)],
    ["a bare UPDATE went through", 7, (_, e) => (e.others.noGrant = yes)],
    ["an expired grant was called superseded", 7, (_, e) => (e.others.expired = refused("superseded"))],
    ["ALM renewed A's grant", 7, (_, e) => (e.others.askedAlm = "renewed")],
  ])("fail when %s", (_, check, change) => {
    expect(failing(change)).toEqual([check].flat());
  });
});

describe("the stale-agent demo", () => {
  it("shortens the takeover in its own Worker only", () => {
    expect(DEMO_HEARTBEAT_MS * DEFAULT_CONFIG.staleFactor).toBe(6_000);
    expect(DEFAULT_CONFIG.heartbeatIntervalMs * DEFAULT_CONFIG.staleFactor).toBe(180_000);
  });

  it("tells the ledger in one line for each decision, and counts repeats", () => {
    const lines = ledgerLines(control().ledger, { a: "Agent A", b: "Agent B" });
    expect(lines).toHaveLength(5);
    expect(lines[2]).toContain("(2 times)");
    expect(lines[3]).toBe("#5   Agent B  TAKES OVER, generation 1 -> 2");
    expect(lines[4]).toContain("gets no grant: not_owner");
  });

  it("never shows a whole grant", () => {
    const shown = redact(enforced().log[1]);
    expect(shown).toContain("alm.enter('<grant 0123abcd>'); UPDATE production");
    expect(shown).not.toContain("alm1.");
  });

  it("parses its options and refuses others", () => {
    expect(parseArgs([])).toEqual({ present: false, fast: false });
    expect(parseArgs(["--present", "--postgres", "docker"])).toEqual({ present: true, fast: false, postgres: "docker" });
    expect(() => parseArgs(["--postgres", "mysql"])).toThrow("local or docker");
    expect(() => parseArgs(["--fast", "--present"])).toThrow("not both");
    expect(() => parseArgs(["--takeover", "1"])).toThrow("Unknown option");
  });
});
