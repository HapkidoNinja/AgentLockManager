import { afterEach, beforeEach, describe, it } from "vitest";
import type pg from "pg";
import { signDecision, signGrant } from "../../src/core/grants";
import { Alm, check, enter, LIFE, MARGIN, World, write } from "./harness";
import { random } from "./random";

// Grants that ALM issues, from the claim to the write: ALM's own engine decides, ALM's own code signs, and a real PostgreSQL
// accepts or refuses. Time is simulated and shared. service.test.ts does the same through the running service in real time.

const MIN = 60_000;
let w: World;
let alm: Alm;
let ca: pg.Client;
let cb: pg.Client;
beforeEach(async () => {
  w = await World.create();
  alm = await Alm.create(w);
  [ca, cb] = [await w.server.connect("agent_a"), await w.server.connect("agent_b")];
});
afterEach(() => w?.destroy());

describe("a grant that ALM issued", () => {
  it("lets its owner write, and nobody else", async () => {
    const lease = alm.claim(alm.a);
    const token = await alm.ask(alm.a, lease);
    check("G1", "The owner writes with a grant from ALM", [await write(ca, token, "a"), await w.mark()], ["committed", lease.fencingToken]);
    check("G4a", "Agent B presents agent A's grant", await write(cb, token, "b"), "wrong_agent");
    check("G4a", "Agent B asks ALM for a grant on agent A's lease", await alm.ask(alm.b, lease), "not_owner");
    const [v, kid, payload, signature] = token.split(".");
    const raised = Buffer.from(Buffer.from(payload, "hex").toString("utf8").replace(/"generation":\d+/, '"generation":999')).toString("hex");
    check("G1a", "Its generation is raised, under ALM's signature", [await write(ca, `${v}.${kid}.${raised}.${signature}`, "x"), await w.mark()], ["bad_signature", lease.fencingToken]);
  });

  it("ends with the lease, when that is sooner than five minutes", async () => {
    const lease = alm.claim(alm.a, { ttlMs: MIN });
    const token = await alm.ask(alm.a, lease);
    await alm.advance(MIN - MARGIN - 1);
    const before = await write(ca, token, "in time");
    await alm.advance(1);
    check("G2a", "One millisecond before the margin of a one-minute lease, and at it", [before, await write(ca, token, "late")], ["committed", "expired"]);
    await alm.advance(MARGIN);
    check("G2", "The lease has lapsed: ALM does not renew", await alm.ask(alm.a, lease), "not_owner");
  });
});

describe("the owner changes", () => {
  // In each case the old grant has time left. ALM stops renewing at once. The database learns of it when the new owner enters.
  const cases: [string, () => Promise<{ old: string; oldLease: ReturnType<Alm["claim"]>; next: ReturnType<Alm["claim"]> }>][] = [
    ["takeover", async () => {
      const oldLease = alm.claim(alm.a);
      const old = await alm.ask(alm.a, oldLease);
      await alm.advance(3 * MIN + 1);
      return { old, oldLease, next: alm.takeover(alm.b, oldLease) };
    }],
    ["release", async () => {
      const oldLease = alm.claim(alm.a);
      const old = await alm.ask(alm.a, oldLease);
      alm.engine.release(alm.a, oldLease.id);
      return { old, oldLease, next: alm.claim(alm.b) };
    }],
    ["revocation", async () => {
      const oldLease = alm.claim(alm.a);
      const old = await alm.ask(alm.a, oldLease);
      alm.engine.revokeAgent(alm.a);
      return { old, oldLease, next: alm.claim(alm.b) };
    }],
  ];
  it.each(cases)("%s", async (how, change) => {
    const { old, oldLease, next } = await change();
    check("G3", `After a ${how}: ALM no longer renews for the old owner`, await alm.ask(alm.a, oldLease), "not_owner");
    check("G3", `KNOWN LIMIT After a ${how}, before the new owner enters: the old grant still works`, await write(ca, old, "between"), "committed");
    const token = await alm.ask(alm.b, next);
    check("G3b", `After a ${how}: the new owner enters, then the old one tries`, [await enter(cb, token), await write(ca, old, "stale"), await w.value()], [`entered ${next.fencingToken}`, "superseded", "between"]);
    check("G3a", `After a ${how}: the new owner writes`, await write(cb, token, "new"), "committed");
  });
});

describe("the owner changes while a grant is being signed", () => {
  // ALM decides, the lease ends, and only then is the signature made. tests/runtime-operator/grants.test.ts holds the same
  // moment open inside the service. Here: what the database makes of the late grant.
  const decide = async (lease: ReturnType<Alm["claim"]>) => alm.engine.decideGrant({ agentId: alm.a, leaseId: lease.id, resource: "db1", epoch: await w.readEpoch() });
  const sign = async (d: Awaited<ReturnType<typeof decide>>): Promise<string> => {
    const r = await signDecision(d);
    if (r.status !== "granted") throw new Error(r.reason);
    return r.grant;
  };
  const cases: [string, (lease: ReturnType<Alm["claim"]>) => Promise<ReturnType<Alm["claim"]>>][] = [
    ["takeover", async (lease) => alm.takeover(alm.b, lease)],
    ["release", async (lease) => (alm.engine.release(alm.a, lease.id), alm.claim(alm.b))],
    ["revocation", async () => (alm.engine.revokeAgent(alm.a), alm.claim(alm.b))],
  ];
  it.each(cases)("%s", async (how, end) => {
    const lease = alm.claim(alm.a);
    await alm.advance(3 * MIN + 1);
    const decision = await decide(lease);
    const next = await end(lease);
    const late = await sign(decision);
    check("G3", `KNOWN LIMIT ${how} during signing, the new owner has not entered: the late grant works, as any earlier one does`, await write(ca, late, "late"), "committed");
    const token = await alm.ask(alm.b, next);
    check("G3b", `${how} during signing, the new owner has entered: the late grant`, [await enter(cb, token), await write(ca, late, "x"), await w.value()], [`entered ${next.fencingToken}`, "superseded", "late"]);
    check("G3a", `${how} during signing: the new owner writes, and the late grant is tried again`, [await write(cb, token, "new"), await write(ca, late, "x"), await w.value()], ["committed", "superseded", "new"]);
  });

  it("signed only after the new owner entered, or after its own expiry: never accepted", async () => {
    const lease = alm.claim(alm.a);
    const [first, second] = [await decide(lease), await decide(lease)];
    await alm.advance(3 * MIN + 1);
    const next = alm.takeover(alm.b, lease);
    await enter(cb, await alm.ask(alm.b, next));
    check("G3b", "The new owner enters, and only then is the old decision signed", await write(ca, await sign(first), "x"), "superseded");
    // Its time runs from the decision. The mark is lowered, so that expiry alone has to refuse it.
    await w.admin.query("UPDATE alm.marks SET generation = 0, issued = '-infinity', entered_by = NULL, expires = NULL");
    await alm.advance(2 * MIN);
    check("G2a", "The signature takes longer than the grant lasts", await write(ca, await sign(second), "x"), "expired");
  });
});

describe("the database is recovered", () => {
  it("lets in only whoever ALM says is the owner now", async () => {
    const first = alm.claim(alm.a);
    const old = await alm.ask(alm.a, first);
    await write(ca, old, "a");
    await alm.advance(3 * MIN + 1);
    const second = alm.takeover(alm.b, first);
    const current = await alm.ask(alm.b, second);
    await write(cb, current, "b");
    // The recovery lost the newest generation: the mark is what it was before the takeover.
    await w.admin.query("UPDATE alm.marks SET generation = $1, issued = '-infinity', entered_by = NULL, expires = NULL", [first.fencingToken]);
    await w.reopen();
    check("G3e", "Both grants from before, after a recovery that lost the newest generation", [await write(ca, old, "x"), await write(cb, current, "x")], ["issued_before_recovery", "issued_before_recovery"]);
    const epoch = await w.readEpoch();
    check("G3e", "The old owner passes the new epoch to ALM", await alm.ask(alm.a, first, { epoch }), "not_owner");
    // Were ALM to sign for anyone who asks, the recovered database could not tell.
    const [target] = (alm.engine as unknown as { store: { listGrantTargets(): { current: { kid: string; secret: string } }[] } }).store.listGrantTargets();
    const careless = await signGrant({ workspace: "ws", resource: "db1", key: "backfill", agent: alm.a, generation: first.fencingToken, issued: alm.t, expires: alm.t + LIFE, epoch }, target.current.kid, target.current.secret);
    check("G3e", "CONTROL A signer that does not check ownership: the old owner writes", await write(ca, careless, "old owner"), "committed");
    const renewed = await alm.ask(alm.b, second);
    check("G3e", "The owner renews and enters. Then even that grant is refused", [await enter(cb, renewed), await write(ca, careless, "x")], [`entered ${second.fencingToken}`, "superseded"]);
  });

  it("a grant with a wrong epoch is signed, and useless", async () => {
    const lease = alm.claim(alm.a);
    check("G3", "The agent passes on an epoch that is not the database's", await write(ca, await alm.ask(alm.a, lease, { epoch: "0".repeat(64) }), "x"), "issued_before_recovery");
  });
});

describe("the signing key is replaced", () => {
  it("without a moment in which the owner is refused, if the database gets the new key first", async () => {
    const lease = alm.claim(alm.a);
    const old = await alm.ask(alm.a, lease);
    const next = alm.engine.issueGrantKey("db1");
    const results = [await write(ca, await alm.ask(alm.a, lease), "issued")];
    await alm.install(next.kid, next.secret);
    results.push(await write(ca, await alm.ask(alm.a, lease), "installed"));
    const { oldGrantsEndBy } = alm.engine.activateGrantKey("db1", next.kid);
    const renewed = await alm.ask(alm.a, lease);
    results.push(await write(ca, renewed, "activated"), await write(ca, old, "old key"));
    check("G1d", "A write at each step: issued, installed, activated, and with the old key's grant", results, ["committed", "committed", "committed", "committed"]);
    await w.admin.query("DELETE FROM alm.signing_keys WHERE kid <> $1", [next.kid]);
    check("G1d", "The old key is removed: its grant, and the new one", [await write(ca, old, "x"), await write(ca, renewed, "y")], ["unknown_key_id", "committed"]);
    const expires = Date.parse(JSON.parse(Buffer.from(old.split(".")[2], "hex").toString()).expires);
    check("G1d", "When ALM says the old key can go, its last grant has expired", oldGrantsEndBy! >= expires, true);
  });

  it("a key that ALM uses and the database does not have is refused", async () => {
    const lease = alm.claim(alm.a);
    alm.engine.activateGrantKey("db1", alm.engine.issueGrantKey("db1").kid);
    check("G1d", "Activated before it was installed", await write(ca, await alm.ask(alm.a, lease), "x"), "unknown_key_id");
  });
});

describe("a random mix", () => {
  // Two agents claim, heartbeat, release, take over, renew, write with any grant they ever got, and wait. The database is
  // opened again now and then. What must hold is worked out here from ALM's leases alone.
  it.each([1, 2, 3, 4])("seed %i: no write out of order, after expiry or across an epoch, and no grant for a former owner", async (seed) => {
    const { next: rnd } = random(seed);
    const pick = <T>(xs: T[]): T => xs[Math.floor(rnd() * xs.length)];
    const agents = [{ id: alm.a, c: ca, leases: [] as ReturnType<Alm["claim"]>[], grants: [] as string[] }, { id: alm.b, c: cb, leases: [] as ReturnType<Alm["claim"]>[], grants: [] as string[] }];
    const wrong: string[] = [];
    let newest = 0;
    const count = { committed: 0, refused: 0, granted: 0, denied: 0 };
    for (let i = 0; i < 400; i++) {
      const me = pick(agents);
      const step = rnd();
      const owner = alm.engine.state().leases.find((l) => l.heartbeatAt + l.ttlMs > alm.t);
      if (step < 0.1) {
        const r = alm.engine.claim({ agentId: me.id, key: "backfill", nonce: `r${i}`, ttlMs: pick([MIN, 4 * MIN, 15 * MIN]) });
        if (r.status === "granted") me.leases.push(r.lease);
      } else if (step < 0.15) alm.engine.heartbeat(me.id);
      else if (step < 0.2 && owner) alm.engine.release(me.id, owner.id);
      else if (step < 0.28 && owner) {
        const r = alm.engine.takeover({ agentId: me.id, leaseId: owner.id, nonce: `r${i}`, probeConfirmedFree: true });
        if (r.status === "granted") me.leases.push(r.lease);
      } else if (step < 0.5 && me.leases.length) {
        const lease = pick(me.leases.slice(-2));
        const r = await alm.ask(me.id, lease);
        const entitled = owner?.agentId === me.id && owner.id === lease.id;
        if (r.startsWith("alm1.") !== entitled) wrong.push(`step ${i}: ${entitled ? "the owner was refused" : "a former owner got a grant"}`);
        if (r.startsWith("alm1.")) me.grants.push(r);
        count[r.startsWith("alm1.") ? "granted" : "denied"]++;
      } else if (step < 0.85 && me.grants.length) {
        const token = pick(me.grants.slice(-3));
        const g = JSON.parse(Buffer.from(token.split(".")[2], "hex").toString()) as { generation: number; expires: string; epoch: string };
        const allowed = g.generation >= newest && Date.parse(g.expires) - MARGIN > alm.t && g.epoch === (await w.readEpoch());
        const r = await write(me.c, token, `${i}`);
        if ((r === "committed") !== allowed) wrong.push(`step ${i}: ${r}, generation ${g.generation} after ${newest}`);
        if (r === "committed") newest = Math.max(newest, g.generation);
        count[r === "committed" ? "committed" : "refused"]++;
      } else if (step < 0.98) await alm.advance(Math.floor(rnd() * 90_000));
      else await w.reopen();
    }
    check("G3", `Seed ${seed}, 400 steps`, { wrong, all: Object.values(count).every((c) => c > 10) }, { wrong: [], all: true });
  });
});
