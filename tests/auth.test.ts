import { beforeEach, describe, expect, it } from "vitest";
import {
  AccessError,
  CoordinationEngine,
  hashToken,
  mintToken,
  readCredential,
  type Credential,
  type Principal,
} from "../src/core/engine";
import { MemoryStore } from "../src/core/store";

let clock = 0;
let ids = 0;
let n = 0;
let store: MemoryStore;
let engine: CoordinationEngine;
const nonce = () => `n${++n}`;
const MIN = 60_000;

beforeEach(() => {
  clock = 1_000_000;
  ids = 0;
  store = new MemoryStore();
  engine = new CoordinationEngine(store, () => clock, () => `id${++ids}`, {
    heartbeatIntervalMs: MIN,
    staleFactor: 3,
    defaultTtlMs: 15 * MIN,
  });
  engine.defineResource({ key: "migrations", rank: 10 });
  engine.defineResource({ key: "db:schema", rank: 20 });
});

/** Enrolls an agent and returns its id, bearer secret and the credential that secret produces. */
async function enroll(name: string) {
  const minted = await mintToken();
  const { agent, token } = engine.enrollAgent(name, undefined, minted.hash);
  const credential = await readCredential(`Bearer ${minted.token}`);
  return { agentId: agent.id, tokenId: token.id, secret: minted.token, credential };
}

async function adminCredential(): Promise<{ credential: Credential; tokenId: string }> {
  const minted = await mintToken();
  const info = engine.issueToken({ role: "admin", tokenHash: minted.hash });
  return { credential: await readCredential(`Bearer ${minted.token}`), tokenId: info.id };
}

function accessCode(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (err) {
    if (err instanceof AccessError) return err.code;
    throw err;
  }
  return undefined;
}

describe("tokens", () => {
  it("mints high-entropy secrets and hashes them with SHA-256", async () => {
    const a = await mintToken();
    const b = await mintToken();
    expect(a.token).toMatch(/^alm_[A-Za-z0-9_-]{43}$/);
    expect(a.token).not.toBe(b.token);
    expect(a.hash).toBe(await hashToken(a.token));
    // Known vector: SHA-256("abc").
    expect(await hashToken("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  });

  it("stores only the hash, never the secret, and hides the hash from listings", async () => {
    const { secret, tokenId } = await enroll("a");
    const stored = store.getToken(tokenId)!;
    expect(stored.hash).toBe(await hashToken(secret));
    expect(JSON.stringify(store.listTokens())).not.toContain(secret);
    expect(JSON.stringify(engine.ledger())).not.toContain(secret);
    expect(JSON.stringify(engine.ledger())).not.toContain(stored.hash);
    expect(engine.listTokens()[0]).not.toHaveProperty("hash");
  });

  it("binds agent tokens to an existing agent and admin tokens to none", async () => {
    const { hash } = await mintToken();
    expect(() => engine.issueToken({ role: "agent", tokenHash: hash, agentId: "nobody" })).toThrow(/active agent/);
    expect(() => engine.issueToken({ role: "admin", tokenHash: hash, agentId: "x" })).toThrow(/not bound/);
    expect(() => engine.issueToken({ role: "root" as any, tokenHash: hash })).toThrow(/role/);
    expect(() => engine.issueToken({ role: "admin", tokenHash: "not-a-hash" })).toThrow(/SHA-256/);
    engine.issueToken({ role: "admin", tokenHash: hash });
    expect(() => engine.issueToken({ role: "admin", tokenHash: hash })).toThrow(/already exists/);
  });

  it("records issuance in the ledger with the agent and role", async () => {
    const { agentId, tokenId } = await enroll("a");
    const issued = engine.ledger().filter((e) => e.event === "token_issued");
    expect(issued).toHaveLength(1);
    expect(issued[0].agentId).toBe(agentId);
    expect(issued[0].detail).toBe(`${tokenId} role=agent`);
  });
});

describe("readCredential", () => {
  it("is open only when no operator token is configured and no bearer is sent", async () => {
    expect(await readCredential(null)).toEqual({ kind: "open" });
    expect(await readCredential(null, "op-secret")).toEqual({ kind: "missing" });
  });

  it("recognises the operator secret and nothing else as operator", async () => {
    const opHash = await hashToken("op-secret");
    expect(await readCredential("Bearer op-secret", "op-secret")).toEqual({ kind: "operator", hash: opHash });
    expect(await readCredential("bearer   op-secret", "op-secret")).toEqual({ kind: "operator", hash: opHash });
    const other = await readCredential("Bearer op-secreT", "op-secret");
    expect(other.kind).toBe("token");
  });

  it("treats a malformed header as an invalid token, not as open", async () => {
    const cred = await readCredential("Basic abc");
    expect(cred).toEqual({ kind: "token", hash: "" });
    expect(accessCode(() => engine.authenticate(cred))).toBe("unauthorized");
  });
});

describe("authenticate", () => {
  it("resolves agent and admin tokens to principals", async () => {
    const a = await enroll("a");
    expect(engine.authenticate(a.credential)).toEqual({ role: "agent", tokenId: a.tokenId, agentId: a.agentId });
    const admin = await adminCredential();
    expect(engine.authenticate(admin.credential)).toEqual({ role: "admin", tokenId: admin.tokenId });
    expect(engine.authenticate({ kind: "operator", hash: "" })).toEqual({ role: "operator" });
    expect(engine.authenticate({ kind: "open" })).toEqual({ role: "open" });
  });

  it("rejects missing, unknown and revoked tokens", async () => {
    expect(accessCode(() => engine.authenticate({ kind: "missing" }))).toBe("unauthorized");
    const unknown = await readCredential(`Bearer ${(await mintToken()).token}`);
    expect(accessCode(() => engine.authenticate(unknown))).toBe("unauthorized");
    const a = await enroll("a");
    engine.revokeToken(a.tokenId);
    expect(accessCode(() => engine.authenticate(a.credential))).toBe("unauthorized");
  });
});

describe("authorize", () => {
  const agentOps = ["claim", "heartbeat", "release", "takeover"] as const;
  const adminOps = ["define_resource", "register_agent", "manage_tokens"] as const;

  it("derives the acting agent from the token", async () => {
    const a = await enroll("a");
    const p = engine.authenticate(a.credential);
    for (const op of agentOps) {
      expect(engine.authorize(p, op)).toEqual({ agentId: a.agentId });
      expect(engine.authorize(p, op, a.agentId)).toEqual({ agentId: a.agentId });
    }
  });

  it("refuses an agent token that names a different agentId", async () => {
    const a = await enroll("a");
    const b = await enroll("b");
    const p = engine.authenticate(a.credential);
    for (const op of agentOps) expect(accessCode(() => engine.authorize(p, op, b.agentId))).toBe("agent_mismatch");
  });

  it("lets agent tokens read but not administer", async () => {
    const p = engine.authenticate((await enroll("a")).credential);
    expect(engine.authorize(p, "read")).toEqual({});
    for (const op of adminOps) expect(accessCode(() => engine.authorize(p, op))).toBe("forbidden");
  });

  it("lets admin and operator administer but never act as an agent", async () => {
    const admin = engine.authenticate((await adminCredential()).credential);
    const operator: Principal = { role: "operator" };
    for (const p of [admin, operator]) {
      for (const op of [...adminOps, "read" as const]) expect(engine.authorize(p, op)).toEqual({});
      for (const op of agentOps) expect(accessCode(() => engine.authorize(p, op, "any-agent"))).toBe("forbidden");
    }
  });

  it("trusts the body's agentId only in open development mode", () => {
    expect(engine.authorize({ role: "open" }, "claim", "agent-7")).toEqual({ agentId: "agent-7" });
    expect(engine.authorize({ role: "open" }, "define_resource", "agent-7")).toEqual({});
  });
});

describe("revocation", () => {
  it("revoking an agent's only token releases its leases and fences out its writes", async () => {
    const a = await enroll("a");
    const granted = engine.claim({ agentId: a.agentId, key: "migrations", nonce: nonce() });
    if (granted.status !== "granted") throw new Error("expected a grant");

    const out = engine.revokeToken(a.tokenId)!;
    expect(out.token.revokedAt).toBe(clock);
    expect(out.released.map((l) => l.key)).toEqual(["migrations"]);
    expect(engine.state().leases).toHaveLength(0);
    expect(engine.validateFence("migrations", granted.lease.fencingToken)).toBe(false);

    const b = await enroll("b");
    expect(engine.claim({ agentId: b.agentId, key: "migrations", nonce: nonce() }).status).toBe("granted");

    const events = engine.ledger().map((e) => [e.event, e.detail]);
    expect(events).toContainEqual(["token_revoked", `${a.tokenId} role=agent`]);
    expect(events).toContainEqual(["release", "revoked"]);
  });

  it("rotating one of several tokens keeps the agent's leases", async () => {
    const a = await enroll("a");
    const second = await mintToken();
    engine.issueToken({ role: "agent", agentId: a.agentId, tokenHash: second.hash });
    engine.claim({ agentId: a.agentId, key: "migrations", nonce: nonce() });

    expect(engine.revokeToken(a.tokenId)!.released).toEqual([]);
    expect(engine.state().leases).toHaveLength(1);
    const p = engine.authenticate(await readCredential(`Bearer ${second.token}`));
    expect(p).toMatchObject({ role: "agent", agentId: a.agentId });
  });

  it("is idempotent and reports unknown tokens", async () => {
    const a = await enroll("a");
    engine.revokeToken(a.tokenId);
    clock += MIN;
    const again = engine.revokeToken(a.tokenId)!;
    expect(again.token.revokedAt).toBe(clock - MIN);
    expect(engine.ledger().filter((e) => e.event === "token_revoked")).toHaveLength(1);
    expect(engine.revokeToken("nope")).toBeUndefined();
  });

  it("revoking an agent revokes all its tokens, releases its leases and blocks it for good", async () => {
    const a = await enroll("a");
    const second = await mintToken();
    engine.issueToken({ role: "agent", agentId: a.agentId, tokenHash: second.hash });
    engine.claim({ agentId: a.agentId, key: "migrations", nonce: nonce() });

    const out = engine.revokeAgent(a.agentId)!;
    expect(out.tokens).toHaveLength(2);
    expect(out.released).toHaveLength(1);
    expect(out.agent.revokedAt).toBe(clock);
    expect(engine.ledger().some((e) => e.event === "agent_revoked" && e.agentId === a.agentId)).toBe(true);

    // Even where the body is trusted (open mode), a revoked agent cannot claim or take over.
    expect(engine.claim({ agentId: a.agentId, key: "migrations", nonce: nonce() }).status).toBe("unknown_agent");
    expect(engine.takeover({ agentId: a.agentId, leaseId: "x", nonce: nonce(), probeConfirmedFree: true })).toEqual({
      status: "denied",
      reason: "unknown_agent",
    });
    // No new token can be issued for it.
    const third = await mintToken();
    expect(() => engine.issueToken({ role: "agent", agentId: a.agentId, tokenHash: third.hash })).toThrow(/active agent/);
    expect(engine.revokeAgent("nobody")).toBeUndefined();
  });

  it("revoking an admin token touches no leases", async () => {
    const a = await enroll("a");
    engine.claim({ agentId: a.agentId, key: "migrations", nonce: nonce() });
    const admin = await adminCredential();
    expect(engine.revokeToken(admin.tokenId)!.released).toEqual([]);
    expect(engine.state().leases).toHaveLength(1);
    expect(accessCode(() => engine.authenticate(admin.credential))).toBe("unauthorized");
  });

  it("rolls back a revocation that fails part-way", async () => {
    const a = await enroll("a");
    engine.claim({ agentId: a.agentId, key: "migrations", nonce: nonce() });
    const original = store.deleteLease.bind(store);
    store.deleteLease = () => {
      throw new Error("disk full");
    };
    expect(() => engine.revokeToken(a.tokenId)).toThrow("disk full");
    store.deleteLease = original;
    expect(store.getToken(a.tokenId)!.revokedAt).toBeUndefined();
    expect(engine.state().leases).toHaveLength(1);
    expect(engine.ledger().some((e) => e.event === "token_revoked")).toBe(false);
  });
});

describe("enrollAgent", () => {
  it("registers the agent and its token atomically", async () => {
    const { hash } = await mintToken();
    engine.issueToken({ role: "admin", tokenHash: hash });
    // A duplicate hash fails the token step; the agent must not be left behind.
    expect(() => engine.enrollAgent("dup", undefined, hash)).toThrow(/already exists/);
    expect(engine.ledger().some((e) => e.event === "agent_registered")).toBe(false);
  });
});

describe("token expiry", () => {
  const DAY = 24 * 60 * MIN;

  it("gives agent tokens a 90-day default and admin tokens none", async () => {
    const a = await enroll("a");
    expect(store.getToken(a.tokenId)!.expiresAt).toBe(clock + 90 * DAY);
    const admin = await adminCredential();
    expect(store.getToken(admin.tokenId)!.expiresAt).toBeUndefined();
    clock += 365 * DAY;
    expect(engine.authenticate(admin.credential)).toEqual({ role: "admin", tokenId: admin.tokenId });
  });

  it("refuses an expired token like a revoked one, from the instant it lapses", async () => {
    const a = await enroll("a");
    clock += 90 * DAY - 1;
    expect(engine.authenticate(a.credential).role).toBe("agent");
    clock += 1;
    expect(accessCode(() => engine.authenticate(a.credential))).toBe("unauthorized");
    // The same code and message as a revoked token.
    const b = await enroll("b");
    engine.revokeToken(b.tokenId);
    const message = (c: Credential) => { try { engine.authenticate(c); } catch (e) { return (e as Error).message; } };
    expect(message(a.credential)).toBe(message(b.credential));
  });

  it("closes the re-check used by live sockets", async () => {
    const a = await enroll("a");
    expect(engine.reauthenticate(a.credential, undefined).role).toBe("agent");
    clock += 90 * DAY;
    expect(accessCode(() => engine.reauthenticate(a.credential, undefined))).toBe("unauthorized");
  });

  it("takes an optional lifetime when minting, for admin and agent tokens", async () => {
    const m = await mintToken();
    const info = engine.issueToken({ role: "admin", tokenHash: m.hash, expiresInSeconds: 60 });
    expect(info.expiresAt).toBe(clock + 60_000);
    const cred = await readCredential(`Bearer ${m.token}`);
    clock += 59_999;
    expect(engine.authenticate(cred).role).toBe("admin");
    clock += 1;
    expect(accessCode(() => engine.authenticate(cred))).toBe("unauthorized");

    const m2 = await mintToken();
    const enrolled = engine.enrollAgent("short", undefined, m2.hash, undefined, undefined, 30);
    expect(enrolled.token.expiresAt).toBe(clock + 30_000);
    const m3 = await mintToken();
    const second = engine.issueToken({ role: "agent", tokenHash: m3.hash, agentId: enrolled.agent.id, expiresInSeconds: 3600 });
    expect(second.expiresAt).toBe(clock + 3_600_000);
  });

  it("rejects a lifetime that is not a positive whole number of seconds", async () => {
    for (const bad of [0, -5, 1.5, "60", Number.NaN, 11 * 365 * 24 * 3600]) {
      const m = await mintToken();
      expect(() => engine.issueToken({ role: "admin", tokenHash: m.hash, expiresInSeconds: bad })).toThrow("expiresInSeconds");
    }
    expect(engine.listTokens()).toEqual([]);
  });

  it("keeps tokens stored before expiry existed working", async () => {
    const m = await mintToken();
    store.putToken({ id: "legacy", hash: m.hash, role: "admin", createdAt: 1 });
    clock += 1000 * DAY;
    expect(engine.authenticate(await readCredential(`Bearer ${m.token}`)).role).toBe("admin");
    expect(engine.listTokens()[0].expiresAt).toBeUndefined();
  });
});
