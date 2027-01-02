import { APPROVAL_LIMITS, ApprovalRefusedError, type ApprovalAnswer, type ApprovalState } from "../src/core/approvals";
import { CoordinationEngine, type Principal } from "../src/core/engine";
import { verifyStore } from "../src/core/invariants";
import type { Bench } from "./approvals.suite";

/**
 * Random requests to the real engine, and a watcher that says what must never happen (issue 173). People act on what they were last
 * shown, which can be old. Requests are delayed, repeated, and answered without the answer arriving. Retention deletes ledger
 * rows, and the workspace is put back to earlier moments.
 *
 * Half of the runs are about restores: there are many, to moments of several histories, freezes join early, and a restore often
 * leaves reasons behind, as it does when there are too many to take along.
 *
 * The watcher does not use the engine's rules, or its idea of the state. It has a memory of its own, which no restore undoes. It
 * knows each change by the reason in the request, which is a name that the engine does not know to be one.
 */
const HOUR = 3_600_000;
const KEYS = ["api", "web"];
const PEOPLE: Principal[] = [{ role: "admin", tokenId: "t1" }, { role: "operator" }];

type Op = "require" | "approve" | "freeze" | "cancel" | "waive";
interface View {
  version?: number;
  /** `lost`: so many of its freezes are said to have no reason any more. */
  entries: { version: number; names: string[]; lost: number }[];
  /** Every name and version in what the person was shown. */
  shown: Set<string | number>;
}
interface Request { op: Op; key: string; name: string; by: number; told: Set<string | number>; named: string[]; lost: number; body: Record<string, unknown>; }
interface Change { name: string; version: number }
/** What the watcher knows of one key. */
interface Known {
  marked: boolean;
  /** In force. */
  approval?: { name: string; version: number };
  frozen: Change[];
  /** Since the key was last opened: whoever opens it again has to have been shown each. */
  changes: Change[];
}

class Problem extends Error {}

/** Mulberry32. The same seed gives the same run. */
function dice(seed: number) {
  let a = seed;
  const next = () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const below = (n: number) => Math.floor(next() * n);
  return { below, chance: (p: number) => next() < p, pick: <T>(list: readonly T[]): T => list[below(list.length)] };
}

export function randomRun(seed: number, steps: number, bench: Bench): { problem?: string; log: string[]; counts: Record<string, number> } {
  const { below, chance, pick } = dice(seed);
  const log: string[] = [];
  const counts: Record<string, number> = {};
  const count = (what: string) => void (counts[what] = (counts[what] ?? 0) + 1);
  const bad = (what: string): never => { throw new Problem(what); };
  let clock = Date.parse("2030-01-01T00:00:00Z");
  let ids = 0;
  let engine!: CoordinationEngine;
  const open = () => void (engine = new CoordinationEngine(bench.store, () => clock, () => `id${++ids}`));
  open();
  engine.updateSettings({ retention: { ledgerMaxAgeMs: 2 * HOUR, nonceWindowMs: 24 * HOUR } });
  for (const key of KEYS) engine.defineResource({ key, rank: 1 });
  const agent = engine.registerAgent("a").id;
  const restores = chance(0.5);
  const limits = APPROVAL_LIMITS as { entries: number };
  const { entries: usual } = limits;

  let known: Record<string, Known> = Object.fromEntries(KEYS.map((k) => [k, { marked: false, frozen: [], changes: [] }]));
  let highest = 0;
  let round = 0;
  const accepted = new Map<string, { round: number; at: number; version: number }>();
  const views = PEOPLE.map((): Record<string, View> => ({}));
  const sent: Request[] = [];
  const past: { saved: unknown; known: Record<string, Known> }[] = [];

  /** A person reads an answer, and the pages of the reasons that it has no room for. */
  const read = (s: ApprovalState): View => {
    const shown = new Set<string | number>([s.version, s.approval?.version, s.approval?.note, s.ended?.version, s.ended?.approval, s.ended?.note].filter((x) => x !== undefined));
    const entries = s.freezes.map((f) => {
      const reasons = [...f.reasons];
      for (let more = f.more ?? 0; more > 0; ) {
        const page = engine.freezeReasons(s.key, f.version, reasons[reasons.length - 1].version);
        reasons.push(...page.reasons);
        more = page.more;
      }
      const lost = f.lost ?? 0;
      if (reasons.length + lost !== f.count) bad(`an entry of ${f.count} freezes shows ${reasons.length} reasons, and says that ${lost} are lost`);
      for (const r of reasons) { shown.add(r.version); shown.add(r.note); }
      return { version: f.version, names: reasons.map((r) => `${r.note} ${r.version}`), lost };
    });
    return { version: s.version, entries, shown };
  };
  const look = (p: number, key: string) => void (views[p][key] = read(engine.approvals(key)[0]));

  const request = (op: Op, p: number, key: string, forget = false): Request => {
    const view = views[p][key] ?? { entries: [], shown: new Set() };
    const entries = forget ? view.entries.slice(1) : view.entries;
    const name = `${op}-${++ids}`;
    const opens = op === "approve" || op === "waive";
    const r: Request = {
      op, key, name, by: p, told: view.shown, named: entries.flatMap((e) => e.names), lost: entries.reduce((sum, e) => sum + e.lost, 0),
      body: { key, reason: name, nonce: name, ...(opens ? { seen: view.version ?? 1, lifts: entries.map((e) => e.version) } : {}), ...(op === "approve" ? { release: pick(["x", "y"]) } : {}) },
    };
    sent.push(r);
    return r;
  };
  const call = (r: Request): ApprovalAnswer => {
    const by = PEOPLE[r.by];
    switch (r.op) {
      case "require": return engine.requireApproval(r.body, by);
      case "approve": return engine.approve(r.body, by);
      case "freeze": return engine.freezeApproval(r.body, by);
      case "cancel": return engine.cancelApproval(r.body, by);
      case "waive": return engine.waiveApproval(r.body, by);
    }
  };
  const fresh = (version: number, what: string) => { if (version <= highest) bad(`${what} got number ${version}, and ${highest} was used before`); highest = version; };

  const deliver = (r: Request, arrives = true): boolean => {
    const before = accepted.get(r.name);
    const remembered = before !== undefined && before.round === round && clock - before.at < 24 * HOUR;
    let a: ApprovalAnswer;
    try {
      a = call(r);
    } catch (e) {
      if (!(e instanceof ApprovalRefusedError)) throw e;
      count(e.code);
      log.push(`${r.name} ${r.key} seen=${r.body.seen} lifts=${r.body.lifts}: ${e.code}`);
      if (r.op === "freeze") bad("a freeze of a defined key was refused");
      if (remembered) bad("a repeat was refused");
      return false;
    }
    log.push(`${r.name} ${r.key} seen=${r.body.seen} lifts=${r.body.lifts}: version ${a.version}${a.repeated ? " (repeated)" : ""}`);
    count(a.repeated ? "repeated" : r.op);
    if ("joined" in a && a.joined) count("joined");
    if (remembered && !a.repeated) bad("a repeated request changed something again");
    if (a.repeated) {
      if (!before || before.version !== a.version) bad("somebody was told that their request is recorded, and it is not");
    } else if (a.status !== "unchanged") {
      happened(r, a.version);
    }
    accepted.set(r.name, a.repeated ? before! : { round, at: clock, version: a.version });
    if (arrives) views[r.by][r.key] = read(a.current);
    return true;
  };

  /** The watcher notes an accepted change, and says if it should not have been. */
  const happened = (r: Request, version: number) => {
    fresh(version, r.name);
    const k = known[r.key];
    const change = { name: r.name, version };
    if (r.op === "approve" || r.op === "waive") {
      // Of freezes whose reasons a restore left behind, people are told how many there are.
      const unseen = k.changes.filter((c) => !r.told.has(c.version) && !r.told.has(c.name));
      const other = unseen.find((c) => !k.frozen.some((f) => f.version === c.version));
      if (other || unseen.length > r.lost) bad(`${r.name} opened ${r.key}, and its author was not shown ${(other ?? unseen[0]).name}`);
      const unnamed = k.frozen.filter((f) => !r.named.includes(`${f.name} ${f.version}`));
      if (unnamed.length > r.lost) bad(`${r.name} lifted ${unnamed[0].name} without naming it`);
      known[r.key] = r.op === "approve" ? { marked: true, approval: change, frozen: [], changes: [change] } : { marked: false, frozen: [], changes: [] };
      return;
    }
    k.marked = true;
    if (r.op === "require") k.changes = [];
    else k.changes.push(change);
    if (r.op === "freeze") k.frozen.push(change);
    k.approval = undefined;
  };

  /** What everybody would be shown now against what the watcher knows. */
  const compare = () => {
    for (const key of KEYS) {
      const k = known[key];
      const s = engine.approvals(key)[0];
      if ((s.state !== "not_required") !== k.marked) bad(`${key} is ${s.state}, and it ${k.marked ? "was marked" : "was not marked"}`);
      const { entries } = read(s);
      const names = entries.flatMap((e) => e.names);
      const open = k.frozen.map((f) => `${f.name} ${f.version}`);
      if (new Set(names).size < names.length || names.some((name) => !open.includes(name))) bad(`the open freezes of ${key} are [${names}], and should be [${open}]`);
      const lost = entries.reduce((sum, e) => sum + e.lost, 0);
      if (names.length + lost !== open.length) bad(`${names.length} freezes of ${key} are shown and ${lost} are said to be lost, and there are ${open.length}`);
      if (s.approval?.version !== k.approval?.version) bad(`version ${s.approval?.version} of ${key} is in force, and it should be ${k.approval?.version}`);
      if (s.approval && k.frozen.length > 0) bad(`${key} is approved and frozen`);
    }
  };

  const moment = () => ({ saved: bench.save(), known: structuredClone(known) });
  const keep = () => {
    past.push(moment());
    if (past.length > 3) past.shift();
  };
  const restore = (then = pick(past), empty = 0.5) => {
    if (chance(empty)) {
      // Retention has just removed every row: then no row tells which numbers were used.
      for (let n = 0; n < 8 && bench.store.ledgerBounds(); n++) {
        clock += 3 * HOUR;
        engine.pruneRetention();
        highest = Math.max(highest, bench.store.ledgerBounds()?.maxSeq ?? 0);
      }
      count(bench.store.ledgerBounds() ? "ledger not empty" : "emptied");
    }
    const carry = bench.carry();
    if (restores && chance(0.9)) {
      // Only the newest few reasons had room.
      const all = (carry.approvals ?? []).flatMap((c) => c.freezes);
      const line = all.flatMap((e) => e.reasons.map((f) => f.version)).sort((a, b) => b - a)[below(3)] ?? 0;
      if (all.some((e) => e.reasons.some((f) => f.version <= line))) count("left behind");
      for (const e of all) e.reasons = e.reasons.filter((f) => f.version > line);
    }
    if (restores) keep(); // for an undo
    bench.putBack(then.saved);
    open();
    round++;
    engine.applyRestore(carry, { id: "r", target: { at: clock }, reason: "test" }, { role: "operator" });
    for (const row of engine.ledger(0, 100_000).filter((e) => e.seq! > highest || e.event === "workspace_restored").filter((e) => e.seq! > carry.ledgerSeq)) fresh(row.seq!, row.event);
    for (const key of KEYS) {
      const [a, b] = [then.known[key], known[key]];
      if (!a.marked && !b.marked) continue;
      const own = engine.approvals(key)[0];
      const change = { name: own.freezes.at(-1)?.reasons[0].note ?? "", version: own.version! };
      const frozen = new Map([...a.frozen, ...b.frozen, change].map((f) => [f.version, f]));
      known[key] = { marked: true, frozen: [...frozen.values()], changes: [...b.changes, change] };
    }
    count("restore");
    log.push(`put back to an earlier moment; the next number is above ${highest}`);
  };
  /** Somebody looks at the key, and opens it with what they were shown. No number of freezes prevents it. */
  const lookAndOpen = (p: number, key: string) => {
    look(p, key);
    if (known[key].marked && !deliver(request("approve", p, key))) bad("somebody who had just looked could not approve");
  };
  /** Back and forth between a few moments, while an entry of freezes grows and people open the key. */
  const wander = (p: number, key: string) => {
    const freezeSome = () => { for (let n = 1 + below(3); n > 0; n--) deliver(request("freeze", p, key)); };
    const moments = [moment()];
    for (let n = 0; n < 3; n++) { freezeSome(); moments.push(moment()); }
    for (let n = 6 + below(12); n > 0; n--) {
      restore(chance(0.3) ? moments[0] : pick(moments), 0.05);
      if (chance(0.5)) moments.push(moment());
      if (moments.length > 6) moments.splice(4, 1);
      if (chance(0.5)) lookAndOpen(p, key);
      else if (chance(0.3)) freezeSome();
      compare();
    }
  };

  try {
    if (restores) limits.entries = pick([1, 1, 2]);
    for (let i = 0; i < steps; i++) {
      const p = below(PEOPLE.length);
      const key = restores ? KEYS[0] : pick(KEYS);
      const roll = restores && chance(0.1) ? 100 : below(100);
      if (roll < 10) look(p, key);
      else if (roll < 50) {
        const r = request(pick(["require", "approve", "approve", "approve", "freeze", "freeze", "cancel", "waive"] as const), p, key, chance(0.1));
        if (chance(0.85)) deliver(r, chance(0.8));
      } else if (roll < 65 && sent.length > 0) {
        deliver(pick(sent.slice(-8)), chance(0.8)); // late, or once more
      } else if (roll < 69 && sent.length > 0) {
        // Somebody else used the same nonce. They must not be told that their request is recorded.
        const taken = pick(sent.slice(-8));
        const was = accepted.get(taken.name);
        if (was && was.round === round && clock - was.at < 24 * HOUR) {
          try {
            engine.freezeApproval({ key, reason: `freeze-${++ids}`, nonce: taken.name }, PEOPLE[p]);
            bad("another request with a used nonce was answered as if it were recorded");
          } catch (e) {
            if (!(e instanceof ApprovalRefusedError)) throw e;
            count(e.code);
          }
        }
      } else if (roll < 72) {
        for (let n = 1 + below(24); n > 0; n--) deliver(request("freeze", p, key), chance(0.5));
      } else if (roll < 78) {
        lookAndOpen(p, key);
      } else if (roll < 84) {
        const r = engine.claim({ agentId: agent, key, nonce: `lease${++ids}` });
        if (r.status === "granted" && chance(0.7)) engine.release(agent, r.lease.id);
      } else if (roll < 90) {
        clock += pick([60_000, HOUR, 3 * HOUR, 25 * HOUR]);
        log.push(`the clock is at ${new Date(clock).toISOString()}`);
      } else if (roll < 94) {
        engine.pruneRetention();
        log.push("retention");
      } else if (roll < 97) {
        keep();
      } else if (roll === 100) wander(p, key);
      else if (past.length > 0) restore();
      highest = Math.max(highest, bench.store.ledgerBounds()?.maxSeq ?? 0);
      compare();
    }
    const { violations } = verifyStore(bench.store, clock);
    if (violations.length > 0) bad(`verify: ${violations[0].message}`);
    return { log, counts };
  } catch (e) {
    return { problem: e instanceof Problem ? e.message : `${(e as Error).stack}`, log, counts };
  } finally {
    limits.entries = usual;
  }
}
