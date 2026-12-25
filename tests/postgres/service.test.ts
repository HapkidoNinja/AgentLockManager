/// <reference types="node" />
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, it } from "vitest";
import type pg from "pg";
import { freePort, Service } from "../../examples/partner-demo/local-service";
import { runOperator } from "../../examples/postgres-enforcement/operator";
import { AlmClient, type AlmError, type Lease } from "../../src/client/client";
import { check, enter, MARGIN, until, World, write } from "./harness";

// The whole path with nothing imitated: the ALM service itself (its Worker and Durable Object, run locally by wrangler), the
// typed client over HTTP, the operator process's own code, a real PostgreSQL, and the real clock. The database holds only the
// key that the service issued. The steps depend on each other and run in order.

const WORKSPACE = "enforced";
const LIFE = 12_000; // short, so that waiting for one to expire does not take minutes
let dir: string;
let service: Service;
let w: World;
let admin: AlmClient;
let a: { id: string; alm: AlmClient; db: pg.Client };
let b: typeof a;
let operator: { stop: () => Promise<void> };

function startOperator() {
  const stop = new AbortController();
  const done = runOperator({ id: "op1", connect: w.server.config("op"), stateFile: join(dir, "op1.json") }, stop.signal);
  return { stop: async () => (stop.abort(), await done) };
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "alm-service-"));
  const operatorToken = randomBytes(24).toString("hex");
  service = new Service(await freePort(), dir, operatorToken);
  [w] = await Promise.all([World.create({ simulated: false }), service.ready()]);
  const as = (token: string) => new AlmClient({ baseUrl: service.url, workspace: WORKSPACE, token, retries: 0 });
  admin = as(operatorToken);
  await admin.defineResource({ key: "backfill", rank: 1 });
  const agent = async (role: string) => {
    const { id, token } = await admin.registerAgent({ name: role });
    await w.admin.query("UPDATE alm.agents SET agent_id = $1 WHERE role_name = $2", [id, role]);
    return { id, alm: as(token), db: await w.server.connect(role) };
  };
  a = await agent("agent_a");
  b = await agent("agent_b");
  const { target, secret } = await admin.defineGrantTarget({ resource: "db1", keys: ["backfill"], maxLifeMs: LIFE });
  await w.admin.query("DELETE FROM alm.signing_keys");
  await w.admin.query("INSERT INTO alm.signing_keys VALUES ($1, convert_to($2, 'UTF8'))", [target.kid, secret]);
  await w.admin.query("UPDATE alm.config SET workspace = $1", [target.workspace]);
  operator = startOperator();
}, 120_000);

afterAll(async () => {
  await operator?.stop();
  await service?.stop();
  await w?.destroy();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

const claim = async (who: typeof a): Promise<Lease> => {
  const r = await who.alm.claim("backfill");
  if (r.status !== "granted") throw new Error(r.status);
  return r.lease;
};
/** What an agent does: read the epoch from the database, ask ALM. The grant, or why ALM refused. */
const ask = async (who: typeof a, lease: Lease): Promise<string> => {
  const epoch = (await who.db.query("SELECT alm.epoch() AS e")).rows[0].e;
  return who.alm.grant({ leaseId: lease.id, resource: "db1", epoch }).then((r) => (r.status === "granted" ? r.grant : r.reason), (e: AlmError) => e.code);
};
/** The database opens a moment after the operator process has started. */
const opened = async (who: typeof a, lease: Lease) => {
  await until("the database lets the owner in", async () => (await enter(who.db, await ask(who, lease))).startsWith("entered"));
};

describe("the running service and a real database", () => {
  it("holds when grants and the end of the lease are requested at the same time", async () => {
    // Nothing is held here: fifteen times over, six requests for a grant and one release are in flight together.
    const wrong: string[] = [];
    const count = { granted: 0, denied: 0 };
    let seen = 0;
    for (let round = 0; round < 15; round++) {
      const lease = await claim(a);
      if (round === 0) await opened(a, lease);
      const epoch = await w.readEpoch();
      const request = () => a.alm.grant({ leaseId: lease.id, resource: "db1", epoch }).then((r) => (r.status === "granted" ? r.grant : r.reason), (e: AlmError) => e.code);
      const before = [request(), request(), request()];
      const released = a.alm.release(lease.id);
      const requests = [...before, request(), request(), request()];
      let next: Lease | undefined;
      await until("agent B owns the key", async () => {
        const r = await b.alm.claim("backfill");
        if (r.status === "granted") next = r.lease;
        return r.status === "granted";
      });
      const entered = await enter(b.db, await ask(b, next!));
      if (entered !== `entered ${next!.fencingToken}`) wrong.push(`round ${round}: B ${entered}`);
      for (const r of await Promise.all(requests)) {
        if (!r.startsWith("alm1.")) {
          count.denied++;
          if (r !== "not_owner") wrong.push(`round ${round}: ${r}`);
          continue;
        }
        count.granted++;
        const result = await write(a.db, r, "stale");
        if (result !== "superseded") wrong.push(`round ${round}: A's grant ${result}`);
      }
      // The ledger shows the one order that ALM decided in.
      if (!(await released)) wrong.push(`round ${round}: not released`);
      const page = await admin.ledger(seen);
      seen = page.at(-1)!.seq!;
      const rows = page.filter((e) => e.leaseId === lease.id).map((e) => e.event);
      const end = rows.indexOf("release");
      if (end < 0 || rows.filter((e) => e.startsWith("grant_")).length < 6 || rows.slice(end).includes("grant_issued") || rows.slice(0, end).includes("grant_denied")) wrong.push(`round ${round}: ${rows.join(", ")}`);
      await b.alm.release(next!.id);
    }
    check("G3b", "Service: 15 rounds of grant requests racing a release. Once B entered, none of A's grants works", { wrong, both: count.granted > 0 && count.denied > 0, all: count.granted + count.denied }, { wrong: [], both: true, all: 90 });
  }, 60_000);

  it("takes an owner from the claim to the write, hands over, and stops when ALM does", async () => {
    const first = await claim(a);
    await opened(a, first);
    const grantA = await ask(a, first);
    check("G1", "Service: the owner writes with the service's grant", [await write(a.db, grantA, "a"), await w.mark()], ["committed", first.fencingToken]);
    check("G4a", "Service: agent B presents it, and asks for one of its own", [await write(b.db, grantA, "b"), await ask(b, first)], ["wrong_agent", "not_owner"]);

    await a.alm.heartbeat();
    check("G2c", "Service: renewed after a heartbeat", [await write(a.db, await ask(a, first), "a2"), await w.mark()], ["committed", first.fencingToken]);

    // The key is replaced while A works.
    const next = await admin.issueGrantKey("db1");
    await w.admin.query("INSERT INTO alm.signing_keys VALUES ($1, convert_to($2, 'UTF8'))", [next.kid, next.secret]);
    await admin.activateGrantKey("db1", next.kid);
    const withNewKey = await ask(a, first);
    check("G1d", "Service: a new key is installed, then activated", [withNewKey.split(".")[1] === next.kid, await write(a.db, withNewKey, "a3")], [true, "committed"]);

    // The database is opened again: every grant from before is refused, and the owner renews.
    const before = await ask(a, first);
    await operator.stop();
    operator = startOperator();
    await opened(a, first);
    check("G3h", "Service: the operator process starts again. The grant from before, then a renewed one", [await write(a.db, before, "x"), await write(a.db, await ask(a, first), "a4")], ["issued_before_recovery", "committed"]);

    // B becomes the owner while A's grant has time left.
    const late = await ask(a, first);
    await a.alm.release(first.id);
    const second = await claim(b);
    const grantB = await ask(b, second);
    check("G3b", "Service: B enters, then A tries, and asks for another", [await enter(b.db, grantB), await write(a.db, late, "stale"), await ask(a, first)], [`entered ${second.fencingToken}`, "superseded", "not_owner"]);
    await admin.revoke({ agentId: a.id });
    check("G4", "Service: A is revoked", await ask(a, first), "unauthorized");

    // Nothing the service lists or records shows a grant or a secret.
    const seen = JSON.stringify([await admin.ledger(), await admin.listGrantTargets(), await admin.state()]);
    check("G5", "Service: the ledger and the lists hold no secret and no grant", [seen.includes("grant_issued"), seen.includes("almgrant_"), seen.includes("alm1.")], [true, false, false]);

    // ALM goes away, for good.
    const last = await ask(b, second);
    const { expires } = JSON.parse(Buffer.from(last.split(".")[2], "hex").toString()) as { expires: string };
    await service.stop();
    const refused = await b.alm.grant({ leaseId: second.id, resource: "db1", epoch: "e" }).then(() => "answered", () => "no answer");
    const during = await write(b.db, last, "alone");
    let end = "committed";
    let lastAccepted = 0;
    while (end === "committed" && Date.now() < Date.parse(expires) + 5_000) {
      const at = Date.now();
      end = await write(b.db, last, "alone");
      if (end === "committed") lastAccepted = at;
      await new Promise((r) => setTimeout(r, 100));
    }
    check("G6a", "Service: stopped. B goes on for a while, then is refused before its grant expires", { refused, during, end, early: lastAccepted <= Date.parse(expires) - MARGIN }, { refused: "no answer", during: "committed", end: "expired", early: true });
  }, 60_000);
});
