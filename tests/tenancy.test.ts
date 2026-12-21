import { describe, expect, it } from "vitest";
import {
  checkTenantId,
  DEFAULT_TENANT,
  doNameFor,
  MAX_WORKSPACES_PER_TENANT,
  MemoryTenantStore,
  TenantDirectory,
  TenantError,
  type TenantCaller,
} from "../src/core/tenancy";

// The tenant directory's rules (docs/issues/049), in Node over an in-memory store. The same rules run
// in the registry Durable Object (tests/runtime-operator/tenancy.test.ts).

const OPERATOR: TenantCaller = { role: "operator" };
const admin = (tenantId: string, credentialHash: string): TenantCaller => ({ role: "tenant_admin", tenantId, credentialHash });

function directory() {
  let t = 1000;
  const dir = new TenantDirectory(new MemoryTenantStore(), () => ++t);
  return dir;
}
const code = (fn: () => unknown): string | undefined => {
  try {
    fn();
  } catch (err) {
    if (err instanceof TenantError) return err.code;
    throw err;
  }
  return undefined;
};

describe("tenant ids and Durable Object names", () => {
  it("accepts lower-case ids and refuses reserved words, upper case, separators and long ids", () => {
    expect(checkTenantId("acme")).toBe("acme");
    expect(checkTenantId("a")).toBe("a");
    expect(checkTenantId("team-42")).toBe("team-42");
    for (const bad of ["default", "operator", "tenants", "workspaces", "Acme", "-a", "a-", "a:b", "a/b", "a.b", "", " a", "x".repeat(41), 7, undefined, null]) {
      expect(() => checkTenantId(bad), String(bad)).toThrow(TenantError);
    }
  });

  it("keeps the default tenant's Durable Object names as they were, and gives every other tenant a name no default workspace can have", () => {
    expect(doNameFor(DEFAULT_TENANT, "my-repo")).toBe("my-repo");
    expect(doNameFor("acme", "main")).toBe("acme:main");
    // A workspace name has no ':', so no pre-tenant name can equal a tenant's name, even one that looks like it.
    expect(doNameFor(DEFAULT_TENANT, "acme.main")).not.toBe(doNameFor("acme", "main"));
    expect(doNameFor("a", "b-c")).not.toBe(doNameFor("a-b", "c"));
    expect(new Set([doNameFor("a", "b"), doNameFor("b", "a"), doNameFor("a", "a")]).size).toBe(3);
  });
});

describe("tenant lifecycle", () => {
  it("is the operator's: nobody else creates, lists, suspends or binds", () => {
    const dir = directory();
    dir.createTenant({ id: "acme", credentialHash: "h-acme" }, OPERATOR);
    for (const by of [admin("acme", "h-acme"), admin("other", "x")]) {
      expect(code(() => dir.createTenant({ id: "new", credentialHash: "h" }, by))).toBe("forbidden");
      expect(code(() => dir.listTenants(by))).toBe("forbidden");
      expect(code(() => dir.setStatus("acme", "suspended", by))).toBe("forbidden");
      expect(code(() => dir.bindInstallation("acme", 1, by))).toBe("forbidden");
    }
    expect(dir.listTenants(OPERATOR).map((t) => t.id)).toEqual(["acme"]);
  });

  it("refuses a duplicate id and never lists or returns a credential hash", () => {
    const dir = directory();
    dir.createTenant({ id: "acme", label: "Acme", credentialHash: "h-acme" }, OPERATOR);
    expect(code(() => dir.createTenant({ id: "acme", credentialHash: "h2" }, OPERATOR))).toBe("conflict");
    expect(JSON.stringify(dir.listTenants(OPERATOR))).not.toContain("h-acme");
    expect(JSON.stringify(dir.getTenant("acme", OPERATOR))).not.toContain("h-acme");
  });

  it("rotation replaces the credential at once, by the operator or by the tenant's own administrator", () => {
    const dir = directory();
    dir.createTenant({ id: "acme", credentialHash: "h1" }, OPERATOR);
    expect(dir.resolve("acme", "w", "h1").admin).toBe(true);
    dir.rotateCredential("acme", "h2", admin("acme", "h1"));
    expect(dir.resolve("acme", "w", "h1").admin).toBe(false);
    expect(dir.resolve("acme", "w", "h2").admin).toBe(true);
    dir.rotateCredential("acme", "h3", OPERATOR);
    expect(dir.resolve("acme", "w", "h2").admin).toBe(false);
    // The old credential cannot rotate; another tenant's administrator cannot either.
    expect(code(() => dir.rotateCredential("acme", "h4", admin("acme", "h2")))).toBe("unauthorized");
    dir.createTenant({ id: "beta", credentialHash: "hb" }, OPERATOR);
    expect(code(() => dir.rotateCredential("acme", "h4", admin("beta", "hb")))).toBe("unauthorized");
    expect(code(() => dir.rotateCredential("acme", "h4", admin("acme", "hb")))).toBe("unauthorized");
  });

  it("records each lifecycle change with who made it, so an operator rotation is never silent to the tenant", () => {
    const dir = directory();
    dir.createTenant({ id: "acme", credentialHash: "h1" }, OPERATOR);
    dir.setStatus("acme", "suspended", OPERATOR);
    dir.setStatus("acme", "suspended", OPERATOR); // no change, no event
    dir.setStatus("acme", "active", OPERATOR);
    dir.rotateCredential("acme", "h2", OPERATOR);
    dir.rotateCredential("acme", "h3", admin("acme", "h2"));
    const events = dir.events("acme", 0, admin("acme", "h3"));
    expect(events.map((e) => [e.event, e.actor.role])).toEqual([
      ["tenant_created", "operator"],
      ["tenant_suspended", "operator"],
      ["tenant_resumed", "operator"],
      ["tenant_credential_rotated", "operator"],
      ["tenant_credential_rotated", "tenant_admin"],
    ]);
    expect(JSON.stringify(events)).not.toMatch(/h[123]/);
    expect(code(() => dir.events("acme", 0, admin("acme", "h1")))).toBe("unauthorized");
  });
});

describe("workspaces belong to a tenant", () => {
  it("are created only by that tenant's administrator, never by the operator or another tenant", () => {
    const dir = directory();
    dir.createTenant({ id: "acme", credentialHash: "ha" }, OPERATOR);
    dir.createTenant({ id: "beta", credentialHash: "hb" }, OPERATOR);
    expect(code(() => dir.createWorkspace("acme", "main", OPERATOR))).toBe("forbidden");
    expect(code(() => dir.createWorkspace("acme", "main", admin("beta", "hb")))).toBe("unauthorized");
    expect(code(() => dir.createWorkspace("acme", "main", admin("acme", "hb")))).toBe("unauthorized");
    expect(code(() => dir.createWorkspace("ghost", "main", admin("ghost", "x")))).toBe("unauthorized");
    expect(dir.createWorkspace("acme", "main", admin("acme", "ha")).created).toBe(true);
    expect(dir.createWorkspace("acme", "main", admin("acme", "ha")).created).toBe(false); // a repeat is not an error
  });

  it("have names that are the tenant's own: two tenants may both have 'main', and neither sees the other's", () => {
    const dir = directory();
    dir.createTenant({ id: "acme", credentialHash: "ha" }, OPERATOR);
    dir.createTenant({ id: "beta", credentialHash: "hb" }, OPERATOR);
    dir.createWorkspace("acme", "main", admin("acme", "ha"));
    dir.createWorkspace("acme", "only-acme", admin("acme", "ha"));
    dir.createWorkspace("beta", "main", admin("beta", "hb"));
    expect(dir.resolve("acme", "main", "ha")).toEqual({ tenant: "active", workspace: true, admin: true });
    expect(dir.resolve("beta", "only-acme", "hb")).toEqual({ tenant: "active", workspace: false, admin: true });
    expect(dir.resolve("beta", "main", "ha")).toEqual({ tenant: "active", workspace: true, admin: false });
    expect(dir.listWorkspaces("beta", admin("beta", "hb")).map((w) => w.name)).toEqual(["main"]);
    expect(code(() => dir.listWorkspaces("beta", admin("acme", "ha")))).toBe("unauthorized");
    expect(code(() => dir.listWorkspaces("beta", OPERATOR))).toBe("forbidden");
  });

  it("validates names, caps the count at a sanity bound, and refuses once the tenant is suspended", () => {
    const dir = directory();
    dir.createTenant({ id: "acme", credentialHash: "ha" }, OPERATOR);
    const by = admin("acme", "ha");
    for (const bad of ["", "a b", "a:b", "a/b", "x".repeat(129), 5, undefined]) expect(code(() => dir.createWorkspace("acme", bad, by)), String(bad)).toBe("invalid_input");
    for (let i = 0; i < MAX_WORKSPACES_PER_TENANT; i++) dir.createWorkspace("acme", `w${i}`, by);
    expect(code(() => dir.createWorkspace("acme", "one-too-many", by))).toBe("limit");
    dir.setStatus("acme", "suspended", OPERATOR);
    expect(code(() => dir.createWorkspace("acme", "w0", by))).toBe("forbidden");
  });

  it("an unknown tenant resolves as unknown and its credential as not admin", () => {
    expect(directory().resolve("nope", "w", "anything")).toEqual({ tenant: "unknown", workspace: false, admin: false });
    const dir = directory();
    dir.createTenant({ id: "acme", credentialHash: "ha" }, OPERATOR);
    expect(dir.resolve("acme", "w", "").admin).toBe(false); // no credential is never the administrator
  });
});

describe("GitHub installations", () => {
  it("belong to one tenant, bound only by the operator", () => {
    const dir = directory();
    dir.createTenant({ id: "acme", credentialHash: "ha" }, OPERATOR);
    dir.createTenant({ id: "beta", credentialHash: "hb" }, OPERATOR);
    expect(code(() => dir.bindInstallation("acme", 42, admin("acme", "ha")))).toBe("forbidden");
    dir.bindInstallation("acme", 42, OPERATOR);
    dir.bindInstallation("acme", 42, OPERATOR); // again: no error, no second event
    expect(code(() => dir.bindInstallation("beta", 42, OPERATOR))).toBe("conflict");
    expect(dir.tenantForInstallation(42)).toEqual({ tenantId: "acme", status: "active" });
    expect(dir.tenantForInstallation(43)).toBeUndefined();
    for (const bad of [0, -1, 1.5, "42", undefined]) expect(code(() => dir.bindInstallation("acme", bad, OPERATOR)), String(bad)).toBe("invalid_input");
    expect(dir.events("acme", 0, OPERATOR).filter((e) => e.event === "installation_bound")).toHaveLength(1);
    dir.unbindInstallation("acme", 42, OPERATOR);
    expect(dir.tenantForInstallation(42)).toBeUndefined();
    dir.bindInstallation("beta", 42, OPERATOR); // free again
  });

  it("report the tenant's suspension and whether the tenant owns a workspace", () => {
    const dir = directory();
    dir.createTenant({ id: "acme", credentialHash: "ha" }, OPERATOR);
    dir.createWorkspace("acme", "org.repo", admin("acme", "ha"));
    dir.bindInstallation("acme", 42, OPERATOR);
    expect(dir.hasWorkspace("acme", "org.repo")).toBe(true);
    expect(dir.hasWorkspace("acme", "other")).toBe(false);
    dir.setStatus("acme", "suspended", OPERATOR);
    expect(dir.tenantForInstallation(42)).toEqual({ tenantId: "acme", status: "suspended" });
  });
});

describe("a failed change leaves nothing behind", () => {
  it("rolls back a tenant whose creation throws midway", () => {
    const store = new MemoryTenantStore();
    const dir = new TenantDirectory(store, () => 1);
    const original = store.appendEvent.bind(store);
    store.appendEvent = () => {
      throw new Error("disk full");
    };
    expect(() => dir.createTenant({ id: "acme", credentialHash: "h" }, OPERATOR)).toThrow("disk full");
    store.appendEvent = original;
    expect(dir.listTenants(OPERATOR)).toEqual([]);
  });
});
