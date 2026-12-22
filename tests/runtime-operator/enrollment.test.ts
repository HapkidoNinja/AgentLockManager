import { env, runInDurableObject } from "cloudflare:test";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { hashToken } from "../../src/core/engine";
import { ENROLLMENT_TTL_MS, ROTATION_GRACE_MS } from "../../src/core/tenancy";
import worker from "../../src/index";
import { forgetResolved } from "../../src/tenancy/gateway";

// Tenant enrollment and recovery codes (docs/issues/070), through the real Worker and the tenant registry's
// SQLite, with the operator secret bound as in a deployment. The operator creates a tenant and receives a
// one-time enrollment code, never a credential. The tenant redeems it for its credential and a recovery code.
// The operator cannot rotate a tenant's credential; the recovery code can.

const OPERATOR = env.API_TOKEN as string;
const ORIGIN = "https://example.test";
let counter = 0;

interface Reply {
  status: number;
  body: any;
}

async function call(method: string, path: string, token?: string, body?: unknown): Promise<Reply> {
  const headers: Record<string, string> = {};
  if (token !== undefined) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers["content-type"] = "application/json";
  const res = await worker.fetch(new Request(`${ORIGIN}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }), env);
  let parsed: any = null;
  try {
    parsed = await res.json();
  } catch {
    /* not JSON */
  }
  return { status: res.status, body: parsed };
}
const get = (path: string, token?: string) => call("GET", path, token);
const post = (path: string, token: string | undefined, body: unknown = {}) => call("POST", path, token, body);

const registry = () => env.TENANTS.get(env.TENANTS.idFromName("registry"));

/** Edits a tenant's stored record directly, to stand in for the passing of time or for a record an older version wrote. */
function editRecord(id: string, edit: (record: any) => any) {
  forgetResolved(id); // the Worker reuses a positive answer for up to 5 s (docs/issues/072)
  return runInDurableObject(registry(), (_instance, state) => {
    const row = state.storage.sql.exec("SELECT record FROM tenants WHERE id = ?", id).toArray()[0];
    const next = edit(row ? JSON.parse(String(row.record)) : undefined);
    state.storage.sql.exec("INSERT OR REPLACE INTO tenants (id, record) VALUES (?, ?)", id, JSON.stringify(next));
  });
}

const newId = (prefix = "en") => `${prefix}${++counter}x${Math.random().toString(36).slice(2, 6)}`;

/** The operator creates a tenant: the reply carries the enrollment code. */
async function createTenant(id = newId()) {
  const created = await post("/v1/tenants", OPERATOR, { id, label: `tenant ${id}`, reason: "test" });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  return { id, created: created.body, code: created.body.enrollment.code as string };
}

/** A tenant that has enrolled: its credential and recovery code. */
async function enrolledTenant() {
  const { id, code, created } = await createTenant();
  const enrolled = await post(`/v1/tenants/${id}/enroll`, undefined, { code });
  expect(enrolled.status, JSON.stringify(enrolled.body)).toBe(200);
  return { id, code, codeId: created.enrollment.id as string, cred: enrolled.body.credential as string, recovery: enrolled.body.recoveryCode as string };
}

describe("enrollment", () => {
  it("gives the operator a one-time enrollment code that expires in 24 hours, and no credential", async () => {
    const before = Date.now();
    const { id, created, code } = await createTenant();
    expect(code).toMatch(/^almenroll_/);
    expect(created.credential).toBeUndefined();
    expect(JSON.stringify(created)).not.toMatch(/almt_|almrecover_/);
    expect(created.enrollment.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(created.enrollment.expiresAt).toBeGreaterThanOrEqual(before + ENROLLMENT_TTL_MS);
    expect(created.enrollment.expiresAt).toBeLessThanOrEqual(Date.now() + ENROLLMENT_TTL_MS);
    expect(created.tenant).toMatchObject({ id, enrolled: false, recoveryCode: false, enrollment: { id: created.enrollment.id } });
    // The code is not a credential: it opens nothing.
    expect((await get(`/v1/tenants/${id}`, code)).status).toBe(401);
    expect((await post(`/v1/tenants/${id}/workspaces`, code, { name: "main" })).status).toBe(401);
    // The operator's view never shows the code again.
    const summary = await get(`/v1/tenants/${id}`, OPERATOR);
    expect(summary.body).toMatchObject({ enrolled: false });
    expect(JSON.stringify(summary.body) + JSON.stringify((await get("/v1/tenants", OPERATOR)).body)).not.toContain(code);
  });

  it("is redeemed by the tenant, once, for its administrator credential and a recovery code", async () => {
    const { id, code } = await createTenant();
    const enrolled = await post(`/v1/tenants/${id}/enroll`, undefined, { code });
    expect(enrolled.status).toBe(200);
    expect(enrolled.body.credential).toMatch(/^almt_/);
    expect(enrolled.body.recoveryCode).toMatch(/^almrecover_/);
    expect(enrolled.body.tenant).toMatchObject({ id, enrolled: true, recoveryCode: true });
    const cred = enrolled.body.credential as string;
    expect((await post(`/v1/tenants/${id}/workspaces`, cred, { name: "main" })).status).toBe(201);
    expect((await post(`/v1/tenants/${id}/workspaces/main/tokens`, cred, { role: "admin" })).status).toBe(200);
    // Neither secret is shown again, to the tenant or the operator.
    for (const view of [await get(`/v1/tenants/${id}`, cred), await get(`/v1/tenants/${id}`, OPERATOR), await get(`/v1/tenants/${id}/events`, OPERATOR), await get("/v1/tenants", OPERATOR)]) {
      expect(JSON.stringify(view.body)).not.toMatch(/almt_|almrecover_|almenroll_/);
    }
  });

  it("refuses a second redemption with 401, and the tenant sees the tenant_enrolled event naming the actor, then the refused attempt", async () => {
    const { id, code, codeId, cred } = await enrolledTenant();
    const second = await post(`/v1/tenants/${id}/enroll`, undefined, { code });
    expect(second.status).toBe(401);
    expect(second.body.credential).toBeUndefined();
    // A bearer header does not change anything: the code decides, and the operator's secret is no code.
    expect((await post(`/v1/tenants/${id}/enroll`, OPERATOR, { code })).status).toBe(401);
    const events = (await get(`/v1/tenants/${id}/events`, cred)).body as any[];
    expect(events.map((e) => e.event)).toEqual(["tenant_created", "tenant_enrolled", "tenant_enrollment_refused", "tenant_enrollment_refused"]);
    expect(events[1].actor).toEqual({ role: "enrollment_code", tenantId: id, codeId });
    expect(events[2]).toMatchObject({ detail: "already_used", actor: { role: "enrollment_code", tenantId: id, codeId } });
    expect(JSON.stringify(events)).not.toContain(code);
  });

  it("refuses an expired code with 401, and the operator may then issue a new one while the tenant has not enrolled", async () => {
    const { id, code } = await createTenant();
    await editRecord(id, (r) => ({ ...r, enrollment: { ...r.enrollment, expiresAt: Date.now() - 1 } }));
    expect((await post(`/v1/tenants/${id}/enroll`, undefined, { code })).status).toBe(401);
    const events = (await get(`/v1/tenants/${id}/events`, OPERATOR)).body as any[];
    expect(events.at(-1)).toMatchObject({ event: "tenant_enrollment_refused", detail: "expired" });

    // Only the operator reissues; the new code works, the old does not.
    expect((await post(`/v1/tenants/${id}/enrollment`, undefined)).status).toBe(401);
    const again = await post(`/v1/tenants/${id}/enrollment`, OPERATOR, { reason: "test" });
    expect(again.status).toBe(201);
    expect(again.body.enrollment.code).toMatch(/^almenroll_/);
    expect((await post(`/v1/tenants/${id}/enroll`, undefined, { code })).status).toBe(401);
    const enrolled = await post(`/v1/tenants/${id}/enroll`, undefined, { code: again.body.enrollment.code });
    expect(enrolled.status).toBe(200);
    // Once enrolled, the operator can never issue another code, so it can never obtain a credential.
    expect((await post(`/v1/tenants/${id}/enrollment`, OPERATOR, { reason: "test" })).status).toBe(409);
  });

  it("answers an unknown tenant, a wrong code and a missing code without telling which tenants exist", async () => {
    const { id } = await createTenant();
    const wrong = await post(`/v1/tenants/${id}/enroll`, undefined, { code: "almenroll_wrong" });
    const unknown = await post(`/v1/tenants/no-such-tenant/enroll`, undefined, { code: "almenroll_wrong" });
    expect(wrong.status).toBe(401);
    expect(unknown).toEqual(wrong);
    expect((await post(`/v1/tenants/${id}/enroll`, undefined, {})).status).toBe(400);
    expect((await post(`/v1/tenants/${id}/enroll`, undefined, { code: 7 })).status).toBe(400);
    // A wrong guess writes nothing.
    expect(((await get(`/v1/tenants/${id}/events`, OPERATOR)).body as any[]).map((e) => e.event)).toEqual(["tenant_created"]);
  });
});

describe("credential rotation", () => {
  it("is refused to the operator with 403, and the operator never receives a tenant credential", async () => {
    const t = await enrolledTenant();
    const r = await post(`/v1/tenants/${t.id}/rotate`, OPERATOR);
    expect(r.status).toBe(403);
    expect(JSON.stringify(r.body)).not.toMatch(/almt_/);
    expect((await post(`/v1/tenants/${t.id}/recovery-code`, OPERATOR)).status).toBe(403);
    expect((await get(`/v1/tenants/${t.id}`, t.cred)).status).toBe(200); // unchanged
    expect(((await get(`/v1/tenants/${t.id}/events`, t.cred)).body as any[]).some((e) => e.event === "tenant_credential_rotated")).toBe(false);
  });

  it("by the tenant keeps the replaced credential working for up to 24 hours, then not", async () => {
    const t = await enrolledTenant();
    expect((await post(`/v1/tenants/${t.id}/workspaces`, t.cred, { name: "main" })).status).toBe(201);
    const rotated = await post(`/v1/tenants/${t.id}/rotate`, t.cred);
    expect(rotated.status).toBe(200);
    const fresh = rotated.body.credential as string;
    const graceEnds = rotated.body.tenant.previousCredentialExpiresAt as number;
    expect(graceEnds).toBeGreaterThan(Date.now());
    expect(graceEnds).toBeLessThanOrEqual(Date.now() + ROTATION_GRACE_MS);
    for (const cred of [t.cred, fresh]) {
      expect((await get(`/v1/tenants/${t.id}/workspaces/main/state`, cred)).status).toBe(200);
      expect((await get(`/v1/tenants/${t.id}/workspaces`, cred)).status).toBe(200);
    }
    // Past the grace period the replaced credential is refused everywhere.
    await editRecord(t.id, (r) => ({ ...r, previousCredentialExpiresAt: Date.now() - 1 }));
    expect((await get(`/v1/tenants/${t.id}/workspaces/main/state`, t.cred)).status).toBe(401);
    expect((await get(`/v1/tenants/${t.id}`, t.cred)).status).toBe(401);
    expect((await get(`/v1/tenants/${t.id}/workspaces/main/state`, fresh)).status).toBe(200);
  });
});

describe("recovery codes", () => {
  it("rotate the credential and the recovery code, and cut the old credential off at once", async () => {
    const t = await enrolledTenant();
    expect((await post(`/v1/tenants/${t.id}/workspaces`, t.cred, { name: "main" })).status).toBe(201);
    const recovered = await post(`/v1/tenants/${t.id}/recover`, undefined, { recoveryCode: t.recovery });
    expect(recovered.status).toBe(200);
    const cred = recovered.body.credential as string;
    const recovery = recovered.body.recoveryCode as string;
    expect(cred).toMatch(/^almt_/);
    expect(recovery).toMatch(/^almrecover_/);
    expect(cred).not.toBe(t.cred);
    expect(recovery).not.toBe(t.recovery);
    expect((await get(`/v1/tenants/${t.id}/workspaces/main/state`, t.cred)).status).toBe(401);
    expect((await get(`/v1/tenants/${t.id}/workspaces/main/state`, cred)).status).toBe(200);
    // The spent code is refused; the new one works.
    expect((await post(`/v1/tenants/${t.id}/recover`, undefined, { recoveryCode: t.recovery })).status).toBe(401);
    expect((await post(`/v1/tenants/${t.id}/recover`, undefined, { recoveryCode: recovery })).status).toBe(200);
    const events = (await get(`/v1/tenants/${t.id}/events`, OPERATOR)).body as any[];
    expect(events.filter((e) => e.event === "tenant_credential_recovered").map((e) => e.actor)).toEqual([
      { role: "recovery_code", tenantId: t.id },
      { role: "recovery_code", tenantId: t.id },
    ]);
  });

  it("also end a credential that is still in its grace period after a rotation", async () => {
    const t = await enrolledTenant();
    const rotated = (await post(`/v1/tenants/${t.id}/rotate`, t.cred)).body.credential as string;
    const recovered = await post(`/v1/tenants/${t.id}/recover`, undefined, { recoveryCode: t.recovery });
    expect(recovered.body.tenant.previousCredentialExpiresAt).toBeUndefined();
    for (const old of [t.cred, rotated]) expect((await get(`/v1/tenants/${t.id}`, old)).status).toBe(401);
  });

  it("are not credentials, and a tenant's code does not work for another tenant", async () => {
    const a = await enrolledTenant();
    const b = await enrolledTenant();
    expect((await get(`/v1/tenants/${a.id}`, a.recovery)).status).toBe(401);
    expect((await post(`/v1/tenants/${a.id}/recover`, undefined, { recoveryCode: b.recovery })).status).toBe(401);
    expect((await post(`/v1/tenants/${a.id}/recover`, undefined, { recoveryCode: a.cred })).status).toBe(401);
    expect((await get(`/v1/tenants/${a.id}`, a.cred)).status).toBe(200);
  });
});

describe("a tenant created before enrollment existed", () => {
  /** A tenant record as issue 049 wrote it, with a credential the tenant already holds and no recovery code. */
  async function legacyTenant() {
    const id = newId("legacy");
    const cred = `almt_legacy${crypto.randomUUID().replace(/-/g, "")}`;
    const now = Date.now() - 86_400_000;
    const credentialHash = await hashToken(cred);
    await editRecord(id, () => ({ id, label: "before 070", status: "active", credentialHash, createdAt: now, credentialRotatedAt: now }));
    return { id, cred };
  }

  it("keeps its credential working with no action", async () => {
    const t = await legacyTenant();
    expect((await get(`/v1/tenants/${t.id}`, t.cred)).body).toMatchObject({ id: t.id, enrolled: true, recoveryCode: false });
    expect((await post(`/v1/tenants/${t.id}/workspaces`, t.cred, { name: "main" })).status).toBe(201);
    const admin = await post(`/v1/tenants/${t.id}/workspaces/main/tokens`, t.cred, { role: "admin" });
    expect(admin.status).toBe(200);
    expect((await get(`/v1/tenants/${t.id}/workspaces/main/state`, admin.body.token)).status).toBe(200);
    expect((await post(`/v1/tenants/${t.id}/rotate`, OPERATOR)).status).toBe(403);
    expect((await post(`/v1/tenants/${t.id}/enrollment`, OPERATOR, { reason: "test" })).status).toBe(409);
  });

  it("obtains its first recovery code with its current credential, once, and can then recover", async () => {
    const t = await legacyTenant();
    expect((await post(`/v1/tenants/${t.id}/recover`, undefined, { recoveryCode: "almrecover_none" })).status).toBe(401);
    expect((await post(`/v1/tenants/${t.id}/recovery-code`, OPERATOR)).status).toBe(403);
    expect((await post(`/v1/tenants/${t.id}/recovery-code`, "almt_wrong")).status).toBe(401);
    const issued = await post(`/v1/tenants/${t.id}/recovery-code`, t.cred);
    expect(issued.status).toBe(201);
    expect(issued.body.recoveryCode).toMatch(/^almrecover_/);
    expect(issued.body.tenant).toMatchObject({ recoveryCode: true });
    expect((await get(`/v1/tenants/${t.id}`, t.cred)).status).toBe(200); // the credential is unchanged
    // A credential cannot replace an existing recovery code.
    expect((await post(`/v1/tenants/${t.id}/recovery-code`, t.cred)).status).toBe(409);
    const recovered = await post(`/v1/tenants/${t.id}/recover`, undefined, { recoveryCode: issued.body.recoveryCode });
    expect(recovered.status).toBe(200);
    expect((await get(`/v1/tenants/${t.id}`, t.cred)).status).toBe(401);
    expect((await get(`/v1/tenants/${t.id}`, recovered.body.credential)).status).toBe(200);
    const events = (await get(`/v1/tenants/${t.id}/events`, recovered.body.credential)).body as any[];
    expect(events.map((e) => [e.event, e.actor.role])).toEqual([
      ["tenant_recovery_code_issued", "tenant_admin"],
      ["tenant_credential_recovered", "recovery_code"],
    ]);
  });
});

describe("the tenant-route matrix", () => {
  // Every tenant route against every kind of caller. Exact statuses: 2xx where the caller may, the documented
  // refusal where it may not. Secrets appear only in the one reply that issues them.
  type Caller = { name: string; token: () => string | undefined };
  const ROUTE_KEYS = [
    "POST /v1/tenants",
    "GET /v1/tenants",
    "GET :t",
    "POST :t/suspend",
    "POST :t/resume",
    "POST :t/enrollment",
    "POST :t/limits",
    "POST :t/installations",
    "POST :t/installations/remove",
    "GET :t/workspaces",
    "POST :t/workspaces",
    "GET :t/events",
    "POST :t/enroll",
    "POST :t/recover",
    "POST :t/recovery-code",
    "POST :t/rotate",
    // Deletion (docs/issues/071). The workspace is created again before each call, so every refusal is of a real one.
    "DELETE :t/workspaces/doomed",
    "POST :t/workspaces/remove",
    "DELETE :t",
    // The security webhook (docs/issues/074): the operator may not touch it.
    "GET :t/webhook",
    "POST :t/webhook",
    "POST :t/webhook/secret",
    "POST :t/webhook/remove",
  ] as const;
  type RouteKey = (typeof ROUTE_KEYS)[number];

  // Statuses by caller kind. `other` is any bearer that is not this tenant's credential: garbage, another
  // tenant's credential, a workspace token, an agent token, an enrollment or a recovery code.
  const OTHER: Record<RouteKey, number> = {
    "POST /v1/tenants": 401,
    "GET /v1/tenants": 401,
    "GET :t": 401,
    "POST :t/suspend": 403,
    "POST :t/resume": 403,
    "POST :t/enrollment": 403,
    "POST :t/limits": 403,
    "POST :t/installations": 403,
    "POST :t/installations/remove": 403,
    "GET :t/workspaces": 401,
    "POST :t/workspaces": 401,
    "GET :t/events": 401,
    "POST :t/enroll": 401,
    "POST :t/recover": 401,
    "POST :t/recovery-code": 401,
    "POST :t/rotate": 401,
    "DELETE :t/workspaces/doomed": 401,
    "POST :t/workspaces/remove": 401,
    "DELETE :t": 401,
    "GET :t/webhook": 401,
    "POST :t/webhook": 401,
    "POST :t/webhook/secret": 401,
    "POST :t/webhook/remove": 401,
  };
  const NONE: Record<RouteKey, number> = { ...OTHER, "POST :t/suspend": 401, "POST :t/resume": 401, "POST :t/enrollment": 401, "POST :t/limits": 401, "POST :t/installations": 401, "POST :t/installations/remove": 401 };
  const OPERATOR_EXPECT: Record<RouteKey, number> = {
    "POST /v1/tenants": 201,
    "GET /v1/tenants": 200,
    "GET :t": 200,
    "POST :t/suspend": 200,
    "POST :t/resume": 200,
    "POST :t/enrollment": 409, // enrolled: the operator can never issue another code
    "POST :t/limits": 200,
    "POST :t/installations": 200,
    "POST :t/installations/remove": 200,
    "GET :t/workspaces": 403,
    "POST :t/workspaces": 403,
    "GET :t/events": 200,
    "POST :t/enroll": 401,
    "POST :t/recover": 401,
    "POST :t/recovery-code": 403,
    "POST :t/rotate": 403,
    "DELETE :t/workspaces/doomed": 403, // no access to a tenant's workspaces
    "POST :t/workspaces/remove": 403,
    "DELETE :t": 200, // tenant lifecycle is the operator's (run against a tenant of its own, so the victim survives the matrix)
    "GET :t/webhook": 403,
    "POST :t/webhook": 403,
    "POST :t/webhook/secret": 403,
    "POST :t/webhook/remove": 403,
  };
  // A credential in its grace period may not delete: deletion cannot be undone.
  const GRACE: Record<RouteKey, number> = { ...OTHER, "GET :t": 200, "GET :t/workspaces": 200, "POST :t/workspaces": 201, "GET :t/events": 200 };
  const CURRENT: Record<RouteKey, number> = { ...GRACE, "POST :t/recovery-code": 409, "POST :t/rotate": 200, "DELETE :t/workspaces/doomed": 200, "POST :t/workspaces/remove": 200, "DELETE :t": 200, "GET :t/webhook": 200, "POST :t/webhook": 200, "POST :t/webhook/secret": 200, "POST :t/webhook/remove": 200 };

  // About 190 requests, so one test per caller. They share one victim and run in order; the victim's own current
  // credential goes last, because its rotate and its deletion of the victim succeed.
  describe("gives each caller exactly the documented status on each route", () => {
    type Enrolled = Awaited<ReturnType<typeof enrolledTenant>>;
    let victim: Enrolled;
    let other: Enrolled;
    let current: string;
    let wsAdmin: string;
    let agent: string;
    let installation: number;
    // The operator's DELETE :t is aimed at a tenant of its own; the victim's own current credential deletes the victim, last.
    let sacrifice: Awaited<ReturnType<typeof createTenant>>;

    beforeAll(async () => {
      vi.stubGlobal("fetch", async () => new Response()); // where the security webhook would post
      victim = await enrolledTenant();
      other = await enrolledTenant();
      // A rotation, so the victim has a current credential and one in its grace period.
      current = (await post(`/v1/tenants/${victim.id}/rotate`, victim.cred)).body.credential as string;
      expect((await post(`/v1/tenants/${victim.id}/workspaces`, current, { name: "main" })).status).toBe(201);
      wsAdmin = (await post(`/v1/tenants/${victim.id}/workspaces/main/tokens`, current, { role: "admin" })).body.token as string;
      agent = (await post(`/v1/tenants/${victim.id}/workspaces/main/agents`, wsAdmin, { name: "matrix" })).body.token as string;
      installation = 870000 + counter;
      sacrifice = await createTenant(newId("sacrifice"));
    });

    const callers: [Caller, Record<RouteKey, number>][] = [
      [{ name: "none", token: () => undefined }, NONE],
      [{ name: "garbage", token: () => "almt_garbage" }, OTHER],
      [{ name: "another tenant's credential", token: () => other.cred }, OTHER],
      [{ name: "workspace admin token", token: () => wsAdmin }, OTHER],
      [{ name: "agent token", token: () => agent }, OTHER],
      [{ name: "enrollment code as bearer", token: () => victim.code }, OTHER],
      [{ name: "recovery code as bearer", token: () => victim.recovery }, OTHER],
      [{ name: "operator", token: () => OPERATOR }, OPERATOR_EXPECT],
      [{ name: "tenant credential in its grace period", token: () => victim.cred }, GRACE],
    ];
    const currentCaller: Caller = { name: "tenant's current credential", token: () => current };
    const bodies: Record<RouteKey, () => unknown> = {
      "POST /v1/tenants": () => ({ id: newId("matrix"), reason: "test" }),
      "GET /v1/tenants": () => undefined,
      "GET :t": () => undefined,
      "POST :t/suspend": () => ({ reason: "test" }),
      "POST :t/resume": () => ({ reason: "test" }),
      "POST :t/enrollment": () => ({ reason: "test" }),
      "POST :t/limits": () => ({ workspaces: 25, reason: "test" }),
      "POST :t/installations": () => ({ installationId: installation, reason: "test" }),
      "POST :t/installations/remove": () => ({ installationId: installation, reason: "test" }),
      "GET :t/workspaces": () => undefined,
      "POST :t/workspaces": () => ({ name: "matrix" }),
      "GET :t/events": () => undefined,
      "POST :t/enroll": () => ({ code: "almenroll_not-the-code" }),
      "POST :t/recover": () => ({ recoveryCode: "almrecover_not-the-code" }),
      "POST :t/recovery-code": () => ({}),
      "POST :t/rotate": () => ({}),
      "DELETE :t/workspaces/doomed": () => undefined,
      "POST :t/workspaces/remove": () => ({ name: "doomed" }),
      "DELETE :t": () => ({ reason: "test" }),
      "GET :t/webhook": () => undefined,
      "POST :t/webhook": () => ({ url: "https://hooks.example.com/matrix" }),
      "POST :t/webhook/secret": () => ({}),
      "POST :t/webhook/remove": () => ({}),
    };

    const run = async (caller: Caller, expected: Record<RouteKey, number>, key: RouteKey) => {
      const [method, route] = key.split(" ");
      const tenantId = key === "DELETE :t" && caller.name === "operator" ? sacrifice.id : victim.id;
      const path = route.startsWith(":t") ? `/v1/tenants/${tenantId}${route.slice(2)}` : route;
      if (key === "DELETE :t/workspaces/doomed" || key === "POST :t/workspaces/remove") expect((await post(`/v1/tenants/${victim.id}/workspaces`, current, { name: "doomed" })).status).toBe(201);
      const body = bodies[key]();
      const r = await call(method, path, caller.token(), body);
      // The current credential's own rotation replaces it: carry on with the new one, as the tenant would.
      if (key === "POST :t/rotate" && expected === CURRENT && r.status === 200) current = r.body.credential as string;
      return { r, path };
    };
    const runAll = async (caller: Caller, expected: Record<RouteKey, number>) => {
      const mismatches: string[] = [];
      for (const key of ROUTE_KEYS) {
        // The victim's own deletion of itself comes after the checks below, which need it.
        if (key === "DELETE :t" && expected === CURRENT) continue;
        const { r } = await run(caller, expected, key);
        if (r.status !== expected[key]) mismatches.push(`${caller.name} ${key}: ${r.status}, expected ${expected[key]} ${JSON.stringify(r.body)}`);
        // Secrets only in the replies that issue them.
        const text = JSON.stringify(r.body);
        if (key !== "POST /v1/tenants" || r.status !== 201) expect(text, `${caller.name} ${key}`).not.toMatch(/almenroll_[A-Za-z0-9_-]{20}/);
        if (key !== "POST :t/rotate" || r.status !== 200) expect(text, `${caller.name} ${key}`).not.toMatch(/almt_[A-Za-z0-9_-]{20}|almrecover_[A-Za-z0-9_-]{20}/);
      }
      expect(mismatches).toEqual([]);
    };
    /** After any caller's requests, the victim is active and enrolled, and nobody but the tenant rotated, recovered or deleted anything of it. */
    const victimIntact = async (workspaceDeletions: unknown[]) => {
      const summary = (await get(`/v1/tenants/${victim.id}`, OPERATOR)).body;
      expect(summary).toMatchObject({ status: "active", enrolled: true, recoveryCode: true });
      const events = (await get(`/v1/tenants/${victim.id}/events`, OPERATOR)).body as any[];
      expect(events.filter((e) => e.event === "tenant_credential_rotated").every((e) => e.actor.role === "tenant_admin")).toBe(true);
      expect(events.some((e) => e.event === "tenant_credential_recovered")).toBe(false);
      expect(events.filter((e) => e.event === "workspace_deleted").map((e) => e.actor)).toEqual(workspaceDeletions);
      expect(events.some((e) => e.event === "tenant_deletion_started")).toBe(false);
    };

    it.each(callers)("$name", async (caller, expected) => {
      await runAll(caller, expected);
      await victimIntact([]);
      // The operator deleted only its own tenant.
      if (expected === OPERATOR_EXPECT) expect((await get(`/v1/tenants/${sacrifice.id}`, OPERATOR)).status).toBe(404);
    });

    it(currentCaller.name, async () => {
      await runAll(currentCaller, CURRENT);
      // Only the current credential deleted "doomed", once by each route.
      const itself = { role: "tenant_admin", tenantId: victim.id };
      await victimIntact([itself, itself]);

      // Last: it deletes the victim.
      const { r } = await run(currentCaller, CURRENT, "DELETE :t");
      expect(r.status, JSON.stringify(r.body)).toBe(CURRENT["DELETE :t"]);
      expect(JSON.stringify(r.body)).not.toMatch(/almt_|almrecover_|almenroll_/);
      expect((await get(`/v1/tenants/${victim.id}`, OPERATOR)).status).toBe(404);
    });
  });
});
