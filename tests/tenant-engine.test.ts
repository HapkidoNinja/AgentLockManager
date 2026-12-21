import { describe, expect, it } from "vitest";
import { AccessError, CoordinationEngine, type Principal } from "../src/core/engine";
import { MemoryStore } from "../src/core/store";

// The engine's half of tenant isolation (docs/issues/049): a workspace is bound to one tenant and
// refuses credentials that are not that tenant's, whatever the Worker sent it.

function engineFor(tenantId?: string) {
  const engine = new CoordinationEngine(new MemoryStore());
  if (tenantId) engine.bindTenant(tenantId);
  return engine;
}
const code = (fn: () => unknown): string | undefined => {
  try {
    fn();
  } catch (err) {
    if (err instanceof AccessError) return err.code;
    throw err;
  }
  return undefined;
};
const ledgerOf = (e: CoordinationEngine) => e.ledger(0) as any[];

describe("binding a workspace to a tenant", () => {
  it("can be done once; a different tenant is refused, the same one is not", () => {
    const e = engineFor("acme");
    e.bindTenant("acme");
    expect(() => e.bindTenant("beta")).toThrow(/another tenant/);
  });
});

describe("credentials in a tenant's workspace", () => {
  it("refuses the operator secret: it manages tenants, not their workspaces", () => {
    expect(code(() => engineFor("acme").authenticate({ kind: "operator", hash: "h" }))).toBe("forbidden");
    expect(engineFor("default").authenticate({ kind: "operator", hash: "h" })).toEqual({ role: "operator" });
    expect(engineFor().authenticate({ kind: "operator", hash: "h" })).toEqual({ role: "operator" }); // engine used directly
  });

  it("accepts a tenant administrator only for the tenant that owns the workspace", () => {
    expect(engineFor("acme").authenticate({ kind: "tenant_admin", tenantId: "acme" })).toEqual({ role: "tenant_admin", tenantId: "acme" });
    expect(code(() => engineFor("acme").authenticate({ kind: "tenant_admin", tenantId: "beta" }))).toBe("unauthorized");
    expect(code(() => engineFor("default").authenticate({ kind: "tenant_admin", tenantId: "default" }))).toBe("unauthorized");
    expect(code(() => engineFor().authenticate({ kind: "tenant_admin", tenantId: "acme" }))).toBe("unauthorized");
  });

  it("lets a tenant administrator do what an admin may, but not act as an agent or open the live socket", () => {
    const e = engineFor("acme");
    const p: Principal = { role: "tenant_admin", tenantId: "acme" };
    for (const op of ["read", "define_resource", "register_agent", "manage_tokens", "configure", "manage_probes"] as const) {
      expect(() => e.authorize(p, op), op).not.toThrow();
    }
    for (const op of ["claim", "heartbeat", "release", "takeover", "record_gate"] as const) expect(code(() => e.authorize(p, op)), op).toBe("forbidden");
    expect(code(() => e.authorize(p, "watch"))).toBe("forbidden");
    // Everyone else who may read may watch.
    expect(() => e.authorize({ role: "admin", tokenId: "t" }, "watch")).not.toThrow();
    expect(() => e.authorize({ role: "agent", tokenId: "t", agentId: "a" }, "watch")).not.toThrow();
    expect(() => e.authorize({ role: "operator" }, "watch")).not.toThrow();
  });

  it("never lets a tenant administrator's credential be kept by a socket", () => {
    expect(code(() => engineFor("acme").reauthenticate({ kind: "tenant_admin", tenantId: "acme" }, undefined))).toBe("unauthorized");
  });

  it("does not know another tenant's workspace tokens: each workspace has its own token table", () => {
    const a = engineFor("acme");
    const b = engineFor("beta");
    const hash = "a".repeat(64);
    a.issueToken({ role: "admin", tokenHash: hash }, { role: "tenant_admin", tenantId: "acme" });
    expect(a.authenticate({ kind: "token", hash }).role).toBe("admin");
    expect(code(() => b.authenticate({ kind: "token", hash }))).toBe("unauthorized");
  });
});

describe("the ledger actor names the tenant", () => {
  it("adds the workspace's tenant to every actor, from the binding and never from the request", () => {
    const e = engineFor("acme");
    const hash = "b".repeat(64);
    const info = e.issueToken({ role: "admin", tokenHash: hash, label: "ci" }, { role: "tenant_admin", tenantId: "acme" });
    const admin = e.authenticate({ kind: "token", hash });
    e.defineResource({ key: "db:a", rank: 10 }, admin);
    // A principal that names some other tenant in a forged field cannot change what the engine writes.
    e.defineResource({ key: "db:b", rank: 20 }, { ...admin, tenantId: "beta" } as Principal);
    const rows = ledgerOf(e);
    expect(rows.find((r) => r.event === "token_issued").actor).toEqual({ role: "tenant_admin", tenantId: "acme" });
    expect(rows.filter((r) => r.event === "resource_defined").map((r) => r.actor)).toEqual([
      { role: "admin", tokenId: info.id, label: "ci", tenantId: "acme" },
      { role: "admin", tokenId: info.id, label: "ci", tenantId: "acme" },
    ]);
  });

  it("names the default tenant for the operator's rows there, and leaves an unbound engine's rows as they were", () => {
    const d = engineFor("default");
    d.defineResource({ key: "db:a", rank: 10 }, { role: "operator" });
    expect(ledgerOf(d).at(-1).actor).toEqual({ role: "operator", tenantId: "default" });
    const u = engineFor();
    u.defineResource({ key: "db:a", rank: 10 }, { role: "operator" });
    expect(ledgerOf(u).at(-1).actor).toEqual({ role: "operator" });
  });
});
