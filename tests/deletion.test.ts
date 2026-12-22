import { describe, expect, it } from "vitest";
import design from "../docs/design.md?raw";
import { DEFAULT_TENANT, MemoryTenantStore, TenantDirectory, TenantError, type TenantCaller } from "../src/core/tenancy";

// Deleting a workspace or a tenant (docs/issues/071), as the tenant directory decides it, in Node over an
// in-memory store. The registry runs the same rules around the Coordinator purge; that, the routes and the
// acceptance criteria are covered in tests/runtime-operator/deletion.test.ts.

const OPERATOR: TenantCaller = { role: "operator" };
const admin = (tenantId: string, credentialHash: string): TenantCaller => ({ role: "tenant_admin", tenantId, credentialHash });

function setup() {
  const clock = { now: 1_000_000 };
  const store = new MemoryTenantStore();
  const dir = new TenantDirectory(store, () => ++clock.now);
  return { dir, store, clock };
}
/** Creates and enrolls a tenant whose credential hash is `cred`, with the given workspaces. */
function tenant(dir: TenantDirectory, id: string, cred: string, workspaces: string[] = []) {
  dir.createTenant({ id, reason: "why", enrollment: { id: `code-${id}`, hash: `e-${id}` } }, OPERATOR);
  dir.redeemEnrollment(id, `e-${id}`, cred, `r-${id}`);
  for (const w of workspaces) dir.createWorkspace(id, w, admin(id, cred));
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

describe("deleting a workspace", () => {
  it("is the tenant administrator's, with its current credential: not the operator, another tenant, or a replaced credential", () => {
    const { dir } = setup();
    tenant(dir, "acme", "h-acme", ["main"]);
    tenant(dir, "other", "h-other", ["main"]);
    expect(code(() => dir.beginWorkspaceDeletion("acme", "main", OPERATOR))).toBe("forbidden");
    expect(code(() => dir.beginWorkspaceDeletion("acme", "main", admin("acme", "h-other")))).toBe("unauthorized");
    expect(code(() => dir.beginWorkspaceDeletion("acme", "main", admin("other", "h-other")))).toBe("unauthorized");
    dir.rotateCredential("acme", "h-acme-2", admin("acme", "h-acme"));
    expect(code(() => dir.beginWorkspaceDeletion("acme", "main", admin("acme", "h-acme")))).toBe("unauthorized"); // in its grace period
    expect(dir.resolve("acme", "main", "h-acme-2").workspace).toBe(true); // nothing was marked
    expect(dir.beginWorkspaceDeletion("acme", "main", admin("acme", "h-acme-2")).workspace.deletingSince).toBeGreaterThan(0);
  });

  it("refuses the default tenant, a workspace that does not exist and a bad name", () => {
    const { dir } = setup();
    tenant(dir, "acme", "h", ["main"]);
    expect(code(() => dir.beginWorkspaceDeletion(DEFAULT_TENANT, "main", OPERATOR))).toBe("forbidden");
    expect(code(() => dir.beginWorkspaceDeletion(DEFAULT_TENANT, "main", { role: "open" }))).toBe("forbidden");
    expect(code(() => dir.beginWorkspaceDeletion("acme", "nope", admin("acme", "h")))).toBe("not_found");
    expect(code(() => dir.beginWorkspaceDeletion("acme", "a:b", admin("acme", "h")))).toBe("invalid_input");
  });

  it("still deletes a workspace created while '.' and '..' were allowed, by name, and does not let it be created again", () => {
    const { dir, store } = setup();
    tenant(dir, "acme", "h", ["main"]);
    for (const name of [".", ".."]) {
      expect(code(() => dir.beginWorkspaceDeletion("acme", name, admin("acme", "h"))), name).toBe("not_found");
      store.putWorkspace({ tenantId: "acme", name, createdAt: 1 });
      expect(code(() => dir.beginWorkspaceDeletion("acme", name, OPERATOR)), name).toBe("forbidden");
      expect(code(() => dir.beginWorkspaceDeletion("acme", name, admin("acme", "wrong"))), name).toBe("unauthorized");
      const { workspace, actor } = dir.beginWorkspaceDeletion("acme", name, admin("acme", "h"));
      expect(dir.finishWorkspaceDeletion("acme", workspace.name, actor), name).toBe(true);
      expect(code(() => dir.createWorkspace("acme", name, admin("acme", "h"))), name).toBe("invalid_input");
    }
    expect(dir.listWorkspaces("acme", admin("acme", "h")).map((w) => w.name)).toEqual(["main"]);
  });

  it("stops routing as soon as it is marked, refuses re-creation until it finishes, and can be repeated", () => {
    const { dir } = setup();
    tenant(dir, "acme", "h", ["main", "keep"]);
    const first = dir.beginWorkspaceDeletion("acme", "main", admin("acme", "h"));
    expect(dir.resolve("acme", "main", "h")).toMatchObject({ tenant: "active", workspace: false, admin: true });
    expect(dir.hasWorkspace("acme", "main")).toBe(false);
    expect(code(() => dir.createWorkspace("acme", "main", admin("acme", "h")))).toBe("conflict");
    // A repeat (a retry after a failed purge) keeps the first mark.
    expect(dir.beginWorkspaceDeletion("acme", "main", admin("acme", "h")).workspace.deletingSince).toBe(first.workspace.deletingSince);
    // The listing shows it is being deleted; the other workspace is untouched.
    expect(dir.listWorkspaces("acme", admin("acme", "h")).map((w) => [w.name, w.deletingSince !== undefined])).toEqual([["keep", false], ["main", true]]);
    expect(dir.resolve("acme", "keep", "h").workspace).toBe(true);
  });

  it("removes the record and writes workspace_deleted with the actor only when finished, once", () => {
    const { dir } = setup();
    tenant(dir, "acme", "h", ["main"]);
    const { actor } = dir.beginWorkspaceDeletion("acme", "main", admin("acme", "h"));
    expect(dir.finishWorkspaceDeletion("acme", "main", actor)).toBe(true);
    expect(dir.finishWorkspaceDeletion("acme", "main", actor)).toBe(false); // nothing left: a concurrent repeat
    expect(dir.listWorkspaces("acme", admin("acme", "h"))).toEqual([]);
    const events = dir.events("acme", 0, admin("acme", "h"));
    expect(events.at(-1)).toMatchObject({ event: "workspace_deleted", workspace: "main", actor: { role: "tenant_admin", tenantId: "acme" } });
    expect(code(() => dir.beginWorkspaceDeletion("acme", "main", admin("acme", "h")))).toBe("not_found");
  });

  it("never removes a workspace that was not marked, so one created again under the name is safe from a late finish", () => {
    const { dir } = setup();
    tenant(dir, "acme", "h", ["main"]);
    const { actor } = dir.beginWorkspaceDeletion("acme", "main", admin("acme", "h"));
    dir.finishWorkspaceDeletion("acme", "main", actor);
    expect(dir.createWorkspace("acme", "main", admin("acme", "h")).created).toBe(true);
    expect(dir.finishWorkspaceDeletion("acme", "main", actor)).toBe(false);
    expect(dir.resolve("acme", "main", "h").workspace).toBe(true);
  });
});

describe("deleting a tenant", () => {
  it("is the operator's or the tenant administrator's with its current credential; nobody else's, and never the default tenant", () => {
    const { dir } = setup();
    tenant(dir, "acme", "h", ["main"]);
    tenant(dir, "other", "h-other");
    for (const by of [admin("acme", "h-other"), admin("other", "h-other"), admin("acme", "")]) {
      expect(code(() => dir.beginTenantDeletion("acme", by, "why"))).toBe("unauthorized");
    }
    dir.rotateCredential("acme", "h2", admin("acme", "h"));
    expect(code(() => dir.beginTenantDeletion("acme", admin("acme", "h")))).toBe("unauthorized"); // grace period
    for (const by of [OPERATOR, { role: "open" } as TenantCaller, admin(DEFAULT_TENANT, "h")]) {
      expect(code(() => dir.beginTenantDeletion(DEFAULT_TENANT, by, "why"))).toBe("forbidden");
    }
    expect(code(() => dir.beginTenantDeletion("nobody", OPERATOR, "why"))).toBe("not_found");
    expect(dir.getTenant("acme", OPERATOR).deletingSince).toBeUndefined();
    expect(dir.beginTenantDeletion("acme", admin("acme", "h2"))).toMatchObject({ state: "deleting", workspaces: ["main"], actor: { role: "tenant_admin", tenantId: "acme" } });
  });

  it("stops routing, deliveries and every change but the deletion itself as soon as it begins", () => {
    const { dir } = setup();
    tenant(dir, "acme", "h", ["main"]);
    dir.bindInstallation("acme", 42, OPERATOR, "why");
    dir.beginTenantDeletion("acme", OPERATOR, "why");
    expect(dir.resolve("acme", "main", "h")).toEqual({ tenant: "unknown", workspace: false, admin: false });
    expect(dir.tenantForInstallation(42)).toEqual({ tenantId: "acme", status: "suspended" });
    expect(dir.hasWorkspace("acme", "main")).toBe(false);
    expect(code(() => dir.createWorkspace("acme", "new", admin("acme", "h")))).toBe("conflict");
    expect(code(() => dir.setStatus("acme", "active", OPERATOR, "why"))).toBe("conflict");
    expect(code(() => dir.bindInstallation("acme", 43, OPERATOR, "why"))).toBe("conflict");
    expect(code(() => dir.rotateCredential("acme", "x", admin("acme", "h")))).toBe("conflict");
    expect(code(() => dir.recoverCredential("acme", "r-acme", "x", "y"))).toBe("unauthorized");
    expect(code(() => dir.beginWorkspaceDeletion("acme", "main", admin("acme", "h")))).toBe("conflict");
    // Its summary and events still answer, so the operator and the tenant can see it is being deleted.
    expect(dir.getTenant("acme", admin("acme", "h")).deletingSince).toBeGreaterThan(0);
    expect(dir.events("acme", 0, OPERATOR).at(-1)).toMatchObject({ event: "tenant_deletion_started", actor: { role: "operator" } });
    // A repeat neither restarts it nor writes a second event.
    dir.beginTenantDeletion("acme", admin("acme", "h"));
    expect(dir.events("acme", 0, OPERATOR).filter((e) => e.event === "tenant_deletion_started")).toHaveLength(1);
  });

  it("will not finish while a workspace record remains", () => {
    const { dir } = setup();
    tenant(dir, "acme", "h", ["main"]);
    const begun = dir.beginTenantDeletion("acme", OPERATOR, "why");
    if (begun.state !== "deleting") throw new Error("expected deleting");
    expect(code(() => dir.finishTenantDeletion("acme", begun.actor))).toBe("conflict");
    expect(dir.getTenant("acme", OPERATOR).id).toBe("acme");
  });

  it("finishes by removing workspaces, installations, credentials and events, leaving one tombstone with ids and counts only", () => {
    const { dir, store } = setup();
    tenant(dir, "acme", "h-secret-hash", ["main", "docs"]);
    dir.bindInstallation("acme", 42, OPERATOR, "why");
    dir.bindInstallation("acme", 43, OPERATOR, "why");
    tenant(dir, "other", "h-other", ["main"]);
    dir.bindInstallation("other", 44, OPERATOR, "why");
    const begun = dir.beginTenantDeletion("acme", OPERATOR, "why");
    if (begun.state !== "deleting") throw new Error("expected deleting");
    for (const w of begun.workspaces) dir.finishWorkspaceDeletion("acme", w, begun.actor);
    const tombstone = dir.finishTenantDeletion("acme", begun.actor);

    expect(tombstone).toMatchObject({ event: "tenant_deleted", tenantId: "acme", actor: { role: "operator" } });
    expect(tombstone.detail).toMatch(/^workspaces purged: 2; installations unbound: 2; deletion began at \d+$/);
    expect(tombstone.seq).toBeGreaterThan(0);
    expect(store.getTenant("acme")).toBeUndefined();
    expect(store.listWorkspaces("acme")).toEqual([]);
    expect(store.installationsOf("acme")).toEqual([]);
    expect(dir.tenantForInstallation(42)).toBeUndefined();
    // Only the tombstone is left of the tenant's events, and it holds no secret or hash.
    const left = store.readEvents("acme", 0, 1000);
    expect(left.map((e) => e.event)).toEqual(["tenant_deleted"]);
    expect(JSON.stringify(left)).not.toMatch(/h-secret-hash|r-acme|e-acme|Hash/);
    // Its credential opens nothing, and the operator's listing no longer has it.
    expect(dir.resolve("acme", "main", "h-secret-hash")).toEqual({ tenant: "unknown", workspace: false, admin: false });
    expect(code(() => dir.getTenant("acme", admin("acme", "h-secret-hash")))).toBe("unauthorized");
    expect(dir.listTenants(OPERATOR).map((t) => t.id)).toEqual(["other"]);
    // The other tenant is untouched.
    expect(dir.resolve("other", "main", "h-other")).toMatchObject({ tenant: "active", workspace: true, admin: true });
    expect(dir.tenantForInstallation(44)).toEqual({ tenantId: "other", status: "active" });
    expect(dir.events("other", 0, OPERATOR).map((e) => e.event)).toEqual(["tenant_created", "tenant_enrolled", "workspace_created", "installation_bound"]);
  });

  it("is idempotent: the operator repeating it gets the tombstone, and finishing twice writes one tombstone", () => {
    const { dir, store } = setup();
    tenant(dir, "acme", "h", ["main"]);
    const begun = dir.beginTenantDeletion("acme", admin("acme", "h"));
    if (begun.state !== "deleting") throw new Error("expected deleting");
    dir.finishWorkspaceDeletion("acme", "main", begun.actor);
    const tombstone = dir.finishTenantDeletion("acme", begun.actor);
    expect(dir.finishTenantDeletion("acme", begun.actor)).toEqual(tombstone);
    expect(dir.beginTenantDeletion("acme", OPERATOR, "why")).toEqual({ state: "deleted", tombstone });
    // The former administrator's credential is simply unknown now.
    expect(code(() => dir.beginTenantDeletion("acme", admin("acme", "h")))).toBe("unauthorized");
    expect(store.readEvents("acme", 0, 100)).toHaveLength(1);
    // The operator can still read the tombstone, as proof; nobody else can.
    expect(dir.events("acme", 0, OPERATOR)).toEqual([tombstone]);
    expect(code(() => dir.events("acme", 0, admin("acme", "h")))).toBe("unauthorized");
  });

  it("lets the id be created again as a fresh, empty tenant that does not see the old one's tombstone", () => {
    const { dir } = setup();
    tenant(dir, "acme", "h-old", ["main"]);
    dir.bindInstallation("acme", 42, OPERATOR, "why");
    const begun = dir.beginTenantDeletion("acme", OPERATOR, "why");
    if (begun.state !== "deleting") throw new Error("expected deleting");
    dir.finishWorkspaceDeletion("acme", "main", begun.actor);
    dir.finishTenantDeletion("acme", begun.actor);

    tenant(dir, "acme", "h-new");
    const info = dir.getTenant("acme", admin("acme", "h-new"));
    expect(info).toMatchObject({ id: "acme", status: "active", enrolled: true, workspaceCount: 0, installations: [] });
    expect(info.deletingSince).toBeUndefined();
    expect(code(() => dir.getTenant("acme", admin("acme", "h-old")))).toBe("unauthorized");
    expect(dir.events("acme", 0, admin("acme", "h-new")).map((e) => e.event)).toEqual(["tenant_created", "tenant_enrolled"]);
    expect(dir.events("acme", 0, OPERATOR).map((e) => e.event)).toEqual(["tenant_created", "tenant_enrolled"]);
    // The name "main" is free again in the new tenant, and the old installation binds afresh.
    expect(dir.createWorkspace("acme", "main", admin("acme", "h-new")).created).toBe(true);
    expect(dir.bindInstallation("acme", 42, OPERATOR, "why").installations).toEqual([42]);
  });
});

describe("GitHub installation lifecycle (for issue 076)", () => {
  it("unbinds an uninstalled installation from its tenant, with GitHub as the actor, and is idempotent", () => {
    const { dir } = setup();
    tenant(dir, "acme", "h");
    dir.bindInstallation("acme", 42, OPERATOR, "why");
    expect(dir.installationDeleted(42)).toEqual({ tenantId: "acme" });
    expect(dir.tenantForInstallation(42)).toBeUndefined();
    expect(dir.getTenant("acme", OPERATOR).installations).toEqual([]);
    expect(dir.events("acme", 0, OPERATOR).at(-1)).toMatchObject({ event: "installation_deleted", installationId: 42, actor: { role: "github" } });
    expect(dir.installationDeleted(42)).toEqual({});
    expect(dir.events("acme", 0, OPERATOR).filter((e) => e.event === "installation_deleted")).toHaveLength(1);
  });

  it("records an installation no tenant owns as pending, for the operator to bind; a bound one stays bound", () => {
    const { dir } = setup();
    tenant(dir, "acme", "h");
    const created = dir.installationCreated(7, "some-org");
    expect(created).toMatchObject({ status: "pending", pending: { installationId: 7, account: "some-org" } });
    expect(dir.installationCreated(7, "renamed")).toEqual(created); // a repeat keeps the first record
    expect(dir.tenantForInstallation(7)).toBeUndefined(); // pending binds nothing
    expect(dir.pendingInstallations(OPERATOR).map((p) => p.installationId)).toEqual([7]);
    expect(code(() => dir.pendingInstallations(admin("acme", "h")))).toBe("forbidden");
    dir.bindInstallation("acme", 7, OPERATOR, "why");
    expect(dir.pendingInstallations(OPERATOR)).toEqual([]);
    expect(dir.installationCreated(7)).toEqual({ status: "bound", tenantId: "acme" });
    // Uninstalling a pending installation forgets it.
    dir.installationCreated(8);
    expect(dir.installationDeleted(8)).toEqual({});
    expect(dir.pendingInstallations(OPERATOR)).toEqual([]);
  });

  it("validates the installation id and the account name", () => {
    const { dir } = setup();
    for (const bad of [0, -1, 1.5, "7", undefined]) {
      expect(code(() => dir.installationCreated(bad))).toBe("invalid_input");
      expect(code(() => dir.installationDeleted(bad))).toBe("invalid_input");
    }
    expect(() => dir.installationCreated(9, "a\nb")).toThrow();
  });
});

describe("the documentation", () => {
  it("states that deletion is final after the 30-day point-in-time recovery window", () => {
    expect(design).toMatch(/Deletion is final once the 30-day point-in-time recovery window has passed/);
  });
});
