import { describe, expect, it } from "vitest";
import {
  checkTenantId,
  DEFAULT_TENANT,
  doNameFor,
  ENROLLMENT_TTL_MS,
  MAX_WORKSPACES_PER_TENANT,
  MemoryTenantStore,
  ROTATION_GRACE_MS,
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
/** A directory whose clock the test sets. */
function clocked() {
  const clock = { now: 1_000_000 };
  return { dir: new TenantDirectory(new MemoryTenantStore(), () => clock.now), clock };
}
const ENROLL = { id: "code-id", hash: "e-hash" };
/** Creates a tenant (operator) and enrolls it, so its administrator credential hash is `credentialHash`. */
function enroll(dir: TenantDirectory, id: string, credentialHash: string, recoveryHash = `r-${id}`) {
  dir.createTenant({ id, reason: "why", enrollment: { id: `code-${id}`, hash: `e-${id}` } }, OPERATOR);
  return dir.redeemEnrollment(id, `e-${id}`, credentialHash, recoveryHash);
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
    enroll(dir, "acme", "h-acme");
    for (const by of [admin("acme", "h-acme"), admin("other", "x")]) {
      expect(code(() => dir.createTenant({ id: "new", reason: "why", enrollment: ENROLL }, by))).toBe("forbidden");
      expect(code(() => dir.listTenants(by))).toBe("forbidden");
      expect(code(() => dir.setStatus("acme", "suspended", by, "why"))).toBe("forbidden");
      expect(code(() => dir.bindInstallation("acme", 1, by, "why"))).toBe("forbidden");
    }
    expect(dir.listTenants(OPERATOR).map((t) => t.id)).toEqual(["acme"]);
  });

  it("refuses a duplicate id and never lists or returns a credential hash", () => {
    const dir = directory();
    enroll(dir, "acme", "h-acme");
    expect(code(() => dir.createTenant({ id: "acme", reason: "why", enrollment: ENROLL }, OPERATOR))).toBe("conflict");
    expect(JSON.stringify(dir.listTenants(OPERATOR))).not.toContain("h-acme");
    expect(JSON.stringify(dir.getTenant("acme", OPERATOR))).not.toContain("h-acme");
  });

  it("operator rotation is refused (403): only the tenant's own administrator rotates, with its current credential", () => {
    const { dir, clock } = clocked();
    enroll(dir, "acme", "h1");
    expect(code(() => dir.rotateCredential("acme", "h-op", OPERATOR))).toBe("forbidden");
    expect(dir.resolve("acme", "w", "h-op").admin).toBe(false);
    dir.rotateCredential("acme", "h2", admin("acme", "h1"));
    expect(dir.resolve("acme", "w", "h2").admin).toBe(true);
    // The replaced credential works through its grace period, and not after.
    expect(dir.resolve("acme", "w", "h1").admin).toBe(true);
    expect(dir.getTenant("acme", admin("acme", "h1")).previousCredentialExpiresAt).toBe(clock.now + ROTATION_GRACE_MS);
    // ... but it cannot rotate again or take the recovery code: only the current credential can.
    expect(code(() => dir.rotateCredential("acme", "h3", admin("acme", "h1")))).toBe("unauthorized");
    clock.now += ROTATION_GRACE_MS - 1;
    expect(dir.resolve("acme", "w", "h1").admin).toBe(true);
    clock.now += 1;
    expect(dir.resolve("acme", "w", "h1").admin).toBe(false);
    expect(code(() => dir.listWorkspaces("acme", admin("acme", "h1")))).toBe("unauthorized");
    expect(dir.getTenant("acme", admin("acme", "h2")).previousCredentialExpiresAt).toBeUndefined();
    // Another tenant's administrator cannot rotate it either.
    enroll(dir, "beta", "hb");
    expect(code(() => dir.rotateCredential("acme", "h4", admin("beta", "hb")))).toBe("unauthorized");
    expect(code(() => dir.rotateCredential("acme", "h4", admin("acme", "hb")))).toBe("unauthorized");
  });

  it("a second rotation ends the first replaced credential's grace at once: one previous credential at most", () => {
    const { dir } = clocked();
    enroll(dir, "acme", "h1");
    dir.rotateCredential("acme", "h2", admin("acme", "h1"));
    dir.rotateCredential("acme", "h3", admin("acme", "h2"));
    expect(dir.resolve("acme", "w", "h1").admin).toBe(false);
    expect(dir.resolve("acme", "w", "h2").admin).toBe(true);
    expect(dir.resolve("acme", "w", "h3").admin).toBe(true);
  });

  it("records each lifecycle change with who made it", () => {
    const dir = directory();
    enroll(dir, "acme", "h1");
    dir.setStatus("acme", "suspended", OPERATOR, "why");
    dir.setStatus("acme", "suspended", OPERATOR, "why"); // no change, no event
    dir.setStatus("acme", "active", OPERATOR, "why");
    dir.rotateCredential("acme", "h2", admin("acme", "h1"));
    const events = dir.events("acme", 0, admin("acme", "h2"));
    expect(events.map((e) => [e.event, e.actor.role])).toEqual([
      ["tenant_created", "operator"],
      ["tenant_enrolled", "enrollment_code"],
      ["tenant_suspended", "operator"],
      ["tenant_resumed", "operator"],
      ["tenant_credential_rotated", "tenant_admin"],
    ]);
    expect(JSON.stringify(events)).not.toMatch(/"h[12]"|"e-acme"|"r-acme"/);
    expect(code(() => dir.events("acme", 0, admin("acme", "h0")))).toBe("unauthorized");
  });
});

describe("enrollment (issue 070)", () => {
  it("creates a tenant with no credential: nothing administers it until the code is redeemed", () => {
    const { dir, clock } = clocked();
    const created = dir.createTenant({ id: "acme", reason: "why", enrollment: ENROLL }, OPERATOR);
    expect(created).toMatchObject({ enrolled: false, enrollment: { id: "code-id", expiresAt: clock.now + ENROLLMENT_TTL_MS }, recoveryCode: false });
    for (const hash of ["", "e-hash", "anything"]) {
      expect(dir.resolve("acme", "w", hash).admin).toBe(false);
      expect(code(() => dir.createWorkspace("acme", "main", admin("acme", hash)))).toBe("unauthorized");
    }
    expect(JSON.stringify(dir.listTenants(OPERATOR))).not.toContain("e-hash");
  });

  it("redeems the code once for the administrator credential and recovery code; a second redemption is 401", () => {
    const { dir } = clocked();
    dir.createTenant({ id: "acme", reason: "why", enrollment: ENROLL }, OPERATOR);
    const t = dir.redeemEnrollment("acme", "e-hash", "cred", "rec");
    expect(t).toMatchObject({ enrolled: true, recoveryCode: true });
    expect(t.enrollment).toBeUndefined();
    expect(dir.resolve("acme", "w", "cred").admin).toBe(true);
    expect(code(() => dir.redeemEnrollment("acme", "e-hash", "thief", "thief-rec"))).toBe("unauthorized");
    expect(dir.resolve("acme", "w", "thief").admin).toBe(false);
    expect(dir.resolve("acme", "w", "cred").admin).toBe(true);
  });

  it("refuses an expired code with 401, and refuses a wrong code, an empty one and an unknown tenant the same way", () => {
    const { dir, clock } = clocked();
    dir.createTenant({ id: "acme", reason: "why", enrollment: ENROLL }, OPERATOR);
    expect(code(() => dir.redeemEnrollment("acme", "wrong", "c", "r"))).toBe("unauthorized");
    expect(code(() => dir.redeemEnrollment("acme", "", "c", "r"))).toBe("unauthorized");
    expect(code(() => dir.redeemEnrollment("ghost", "e-hash", "c", "r"))).toBe("unauthorized");
    clock.now += ENROLLMENT_TTL_MS;
    expect(code(() => dir.redeemEnrollment("acme", "e-hash", "c", "r"))).toBe("unauthorized");
    expect(dir.resolve("acme", "w", "c").admin).toBe(false);
    // A wrong code leaves no trace (it may be anyone's guess); the right code, expired, is recorded.
    expect(dir.events("acme", 0, OPERATOR).map((e) => [e.event, e.detail])).toEqual([
      ["tenant_created", undefined],
      ["tenant_enrollment_refused", "expired"],
    ]);
  });

  it("shows the tenant who enrolled (the code, by id) and any later attempt to use the same code", () => {
    const { dir } = clocked();
    dir.createTenant({ id: "acme", reason: "why", enrollment: ENROLL }, OPERATOR);
    dir.redeemEnrollment("acme", "e-hash", "cred", "rec");
    expect(code(() => dir.redeemEnrollment("acme", "e-hash", "c2", "r2"))).toBe("unauthorized");
    const events = dir.events("acme", 0, admin("acme", "cred"));
    expect(events.slice(1)).toEqual([
      expect.objectContaining({ event: "tenant_enrolled", actor: { role: "enrollment_code", tenantId: "acme", codeId: "code-id" } }),
      expect.objectContaining({ event: "tenant_enrollment_refused", detail: "already_used", actor: { role: "enrollment_code", tenantId: "acme", codeId: "code-id" } }),
    ]);
  });

  it("lets the operator reissue a code only while the tenant has not enrolled", () => {
    const { dir, clock } = clocked();
    dir.createTenant({ id: "acme", reason: "why", enrollment: ENROLL }, OPERATOR);
    clock.now += ENROLLMENT_TTL_MS + 1;
    expect(code(() => dir.reissueEnrollment("acme", { id: "x", hash: "e2" }, admin("acme", "e-hash"), "why"))).toBe("forbidden");
    dir.reissueEnrollment("acme", { id: "code-2", hash: "e2" }, OPERATOR, "why");
    expect(code(() => dir.redeemEnrollment("acme", "e-hash", "c", "r"))).toBe("unauthorized"); // the old code is gone
    dir.redeemEnrollment("acme", "e2", "cred", "rec");
    expect(code(() => dir.reissueEnrollment("acme", { id: "code-3", hash: "e3" }, OPERATOR, "why"))).toBe("conflict");
    expect(code(() => dir.reissueEnrollment("ghost", { id: "code-3", hash: "e3" }, OPERATOR, "why"))).toBe("not_found");
  });
});

describe("recovery codes (issue 070)", () => {
  it("rotate the credential and the recovery code, and cut off the current and the grace credential at once", () => {
    const { dir } = clocked();
    enroll(dir, "acme", "h1", "rec1");
    dir.rotateCredential("acme", "h2", admin("acme", "h1")); // h1 now in its grace period
    const t = dir.recoverCredential("acme", "rec1", "h3", "rec2");
    expect(t).toMatchObject({ enrolled: true, recoveryCode: true });
    expect(t.previousCredentialExpiresAt).toBeUndefined();
    for (const gone of ["h1", "h2"]) expect(dir.resolve("acme", "w", gone).admin).toBe(false);
    expect(dir.resolve("acme", "w", "h3").admin).toBe(true);
    // The used recovery code is spent; the new one works.
    expect(code(() => dir.recoverCredential("acme", "rec1", "h4", "rec3"))).toBe("unauthorized");
    dir.recoverCredential("acme", "rec2", "h4", "rec3");
    expect(dir.resolve("acme", "w", "h4").admin).toBe(true);
    const events = dir.events("acme", 0, admin("acme", "h4")).filter((e) => e.event === "tenant_credential_recovered");
    expect(events).toHaveLength(2);
    expect(events[0].actor).toEqual({ role: "recovery_code", tenantId: "acme" });
  });

  it("refuse a wrong code, a credential presented as a code, and another tenant's code, all with 401", () => {
    const { dir } = clocked();
    enroll(dir, "acme", "ha", "ra");
    enroll(dir, "beta", "hb", "rb");
    for (const [tenant, hash] of [["acme", "wrong"], ["acme", ""], ["acme", "ha"], ["acme", "rb"], ["ghost", "ra"]]) {
      expect(code(() => dir.recoverCredential(tenant, hash, "x", "y")), `${tenant} ${hash}`).toBe("unauthorized");
    }
    expect(dir.resolve("acme", "w", "x").admin).toBe(false);
    // A recovery code is not a credential.
    expect(dir.resolve("acme", "w", "ra").admin).toBe(false);
  });

  it("give a tenant created before enrollment its first code with its current credential, once", () => {
    const store = new MemoryTenantStore();
    const dir = new TenantDirectory(store, () => 5000);
    // A record as issue 049 wrote it: a credential, no enrollment, no recovery code.
    store.putTenant({ id: "legacy", status: "active", credentialHash: "old", createdAt: 1, credentialRotatedAt: 1 });
    expect(dir.resolve("legacy", "w", "old").admin).toBe(true);
    expect(dir.getTenant("legacy", admin("legacy", "old"))).toMatchObject({ enrolled: true, recoveryCode: false });
    expect(code(() => dir.recoverCredential("legacy", "anything", "x", "y"))).toBe("unauthorized");
    expect(code(() => dir.issueRecoveryCode("legacy", "r1", OPERATOR))).toBe("forbidden");
    expect(code(() => dir.issueRecoveryCode("legacy", "r1", admin("legacy", "wrong")))).toBe("unauthorized");
    expect(dir.issueRecoveryCode("legacy", "r1", admin("legacy", "old")).recoveryCode).toBe(true);
    expect(dir.resolve("legacy", "w", "old").admin).toBe(true); // the credential is unchanged
    // Once a code exists, a credential cannot replace it: only the code can (by recovering).
    expect(code(() => dir.issueRecoveryCode("legacy", "r2", admin("legacy", "old")))).toBe("conflict");
    dir.recoverCredential("legacy", "r1", "new", "r2");
    expect(dir.resolve("legacy", "w", "new").admin).toBe(true);
    expect(dir.events("legacy", 0, admin("legacy", "new")).map((e) => [e.event, e.actor.role])).toEqual([
      ["tenant_recovery_code_issued", "tenant_admin"],
      ["tenant_credential_recovered", "recovery_code"],
    ]);
  });
});

describe("workspaces belong to a tenant", () => {
  it("are created only by that tenant's administrator, never by the operator or another tenant", () => {
    const dir = directory();
    enroll(dir, "acme", "ha");
    enroll(dir, "beta", "hb");
    expect(code(() => dir.createWorkspace("acme", "main", OPERATOR))).toBe("forbidden");
    expect(code(() => dir.createWorkspace("acme", "main", admin("beta", "hb")))).toBe("unauthorized");
    expect(code(() => dir.createWorkspace("acme", "main", admin("acme", "hb")))).toBe("unauthorized");
    expect(code(() => dir.createWorkspace("ghost", "main", admin("ghost", "x")))).toBe("unauthorized");
    expect(dir.createWorkspace("acme", "main", admin("acme", "ha")).created).toBe(true);
    expect(dir.createWorkspace("acme", "main", admin("acme", "ha")).created).toBe(false); // a repeat is not an error
  });

  it("have names that are the tenant's own: two tenants may both have 'main', and neither sees the other's", () => {
    const dir = directory();
    enroll(dir, "acme", "ha");
    enroll(dir, "beta", "hb");
    dir.createWorkspace("acme", "main", admin("acme", "ha"));
    dir.createWorkspace("acme", "only-acme", admin("acme", "ha"));
    dir.createWorkspace("beta", "main", admin("beta", "hb"));
    expect(dir.resolve("acme", "main", "ha")).toMatchObject({ tenant: "active", workspace: true, admin: true });
    expect(dir.resolve("beta", "only-acme", "hb")).toMatchObject({ tenant: "active", workspace: false, admin: true });
    expect(dir.resolve("beta", "main", "ha")).toMatchObject({ tenant: "active", workspace: true, admin: false });
    expect(dir.listWorkspaces("beta", admin("beta", "hb")).map((w) => w.name)).toEqual(["main"]);
    expect(code(() => dir.listWorkspaces("beta", admin("acme", "ha")))).toBe("unauthorized");
    expect(code(() => dir.listWorkspaces("beta", OPERATOR))).toBe("forbidden");
  });

  it("validates names, caps the count at a sanity bound, and refuses once the tenant is suspended", () => {
    const dir = directory();
    enroll(dir, "acme", "ha");
    const by = admin("acme", "ha");
    for (const bad of ["", "a b", "a:b", "a/b", ".", "..", "%2e", "%2e%2e", ".%2E", "..\n", "x".repeat(129), 5, undefined]) expect(code(() => dir.createWorkspace("acme", bad, by)), String(bad)).toBe("invalid_input");
    for (const bad of [".", "..", "a.b", "%2e%2e"]) expect(code(() => dir.createTenant({ id: bad, reason: "why", enrollment: { id: "c", hash: "h" } }, OPERATOR)), bad).toBe("invalid_input");
    for (const good of ["...", ".a", "a..", "owner.repo"]) expect(dir.createWorkspace("acme", good, by).created, good).toBe(true);
    for (const name of ["...", ".a", "a..", "owner.repo"]) dir.finishWorkspaceDeletion("acme", name, dir.beginWorkspaceDeletion("acme", name, by).actor);
    dir.setLimits("acme", { workspaces: MAX_WORKSPACES_PER_TENANT }, OPERATOR, "why");
    for (let i = 0; i < MAX_WORKSPACES_PER_TENANT; i++) dir.createWorkspace("acme", `w${i}`, by);
    expect(code(() => dir.createWorkspace("acme", "one-too-many", by))).toBe("tenant_limit");
    dir.setStatus("acme", "suspended", OPERATOR, "why");
    expect(code(() => dir.createWorkspace("acme", "w0", by))).toBe("forbidden");
  });

  it("an unknown tenant resolves as unknown and its credential as not admin", () => {
    expect(directory().resolve("nope", "w", "anything")).toEqual({ tenant: "unknown", workspace: false, admin: false });
    const dir = directory();
    enroll(dir, "acme", "ha");
    expect(dir.resolve("acme", "w", "").admin).toBe(false); // no credential is never the administrator
  });
});

describe("GitHub installations", () => {
  it("belong to one tenant, bound only by the operator", () => {
    const dir = directory();
    enroll(dir, "acme", "ha");
    enroll(dir, "beta", "hb");
    expect(code(() => dir.bindInstallation("acme", 42, admin("acme", "ha"), "why"))).toBe("forbidden");
    dir.bindInstallation("acme", 42, OPERATOR, "why");
    dir.bindInstallation("acme", 42, OPERATOR, "why"); // again: no error, no second event
    expect(code(() => dir.bindInstallation("beta", 42, OPERATOR, "why"))).toBe("conflict");
    expect(dir.tenantForInstallation(42)).toEqual({ tenantId: "acme", status: "active" });
    expect(dir.tenantForInstallation(43)).toBeUndefined();
    for (const bad of [0, -1, 1.5, "42", undefined]) expect(code(() => dir.bindInstallation("acme", bad, OPERATOR, "why")), String(bad)).toBe("invalid_input");
    expect(dir.events("acme", 0, OPERATOR).filter((e) => e.event === "installation_bound")).toHaveLength(1);
    dir.unbindInstallation("acme", 42, OPERATOR, "why");
    expect(dir.tenantForInstallation(42)).toBeUndefined();
    dir.bindInstallation("beta", 42, OPERATOR, "why"); // free again
  });

  it("report the tenant's suspension and whether the tenant owns a workspace", () => {
    const dir = directory();
    enroll(dir, "acme", "ha");
    dir.createWorkspace("acme", "org.repo", admin("acme", "ha"));
    dir.bindInstallation("acme", 42, OPERATOR, "why");
    expect(dir.hasWorkspace("acme", "org.repo")).toBe(true);
    expect(dir.hasWorkspace("acme", "other")).toBe(false);
    dir.setStatus("acme", "suspended", OPERATOR, "why");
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
    expect(() => dir.createTenant({ id: "acme", reason: "why", enrollment: ENROLL }, OPERATOR)).toThrow("disk full");
    store.appendEvent = original;
    expect(dir.listTenants(OPERATOR)).toEqual([]);
  });
});
