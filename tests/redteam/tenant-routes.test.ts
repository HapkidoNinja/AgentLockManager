import { beforeAll, describe, expect, it } from "vitest";
import { bearer, hosted, leaks, makeWorld, NOBODY, OPERATOR, OPERATOR_CREDENTIAL, OUTSIDERS, secretsOf, send, SIBLINGS, type Credential, type TestEnv, type World } from "./cast";
import { TENANT_ROUTES, type TenantAccess } from "./surface";

// Every tenant lifecycle and GitHub administration route, with every credential that may not use it (docs/issues/085).
// What each caller may do, with exact statuses, is in tests/runtime-operator/enrollment.test.ts ("the tenant-route matrix").

let w: World;
beforeAll(async () => {
  w = await makeWorld();
}, 30_000);

const pathOf = (key: string, tenant: string) => TENANT_ROUTES[key].path.replace(":tenant", tenant).replace(":workspace", "main");

/** The deployment as the operator sees it, and the victim's workspaces. */
async function snapshot() {
  const seen: unknown[] = [await w.main.snapshot()];
  for (const path of ["/v1/tenants", `/v1/tenants/${w.victim.id}/events`, "/v1/github/installations/pending"]) seen.push((await send("GET", path, { auth: bearer(OPERATOR) })).body);
  seen.push((await send("GET", `/v1/tenants/${w.victim.id}/workspaces`, { auth: bearer(w.victim.cred) })).body);
  return seen;
}

/** Calls every route the caller has no right to, and expects a refusal of the credential: 401 or 403. */
async function refused([name, header]: Credential, may: TenantAccess[], env?: TestEnv) {
  const auth = await header(w);
  const before = await snapshot();
  const granted: string[] = [];
  for (const [key, route] of Object.entries(TENANT_ROUTES)) {
    if (route.who.some((x) => may.includes(x))) continue;
    const r = await send(key.split(" ")[0], pathOf(key, w.victim.id), { auth, body: route.body, env });
    if (r.status !== 401 && r.status !== 403) granted.push(`${name}: ${key} -> ${r.status}`);
    for (const secret of leaks(r, secretsOf(w))) granted.push(`${name}: ${key} leaks ${secret}`);
  }
  expect(granted).toEqual([]);
  expect(await snapshot()).toEqual(before);
}

describe.each([["a secured deployment", undefined], ["a hosted deployment", hosted]] as const)("tenant routes in %s refuse", (_mode, env) => {
  it.each([
    ...NOBODY,
    ...OUTSIDERS,
    ...SIBLINGS,
    ["the workspace's own admin", (w) => bearer(w.main.admin)],
    ["the workspace's own agent", (w) => bearer(w.main.agent)],
  ] as Credential[])("%s, on every route", (name, header) => refused([name, header], [], env));

  it("the operator, on what is the tenant's own", () => refused(OPERATOR_CREDENTIAL, ["operator"], env));
  it("the tenant's administrator, on what is the operator's", () => refused(["the tenant's administrator", (w) => bearer(w.victim.cred)], ["tenant", "current"], env));
  it("a replaced credential in its grace period, on what needs the current one", () => refused(["the replaced credential", (w) => bearer(w.victim.grace)], ["tenant"], env));
});

describe("a method a tenant route does not serve", () => {
  const METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"];
  const served = new Set(Object.entries(TENANT_ROUTES).map(([key, { path }]) => `${key.split(" ")[0]} ${path}`));
  // A workspace may be called "remove", so this path is also a workspace's own.
  served.add("DELETE /v1/tenants/:tenant/workspaces/remove");
  const paths = [...new Set(Object.values(TENANT_ROUTES).map((r) => r.path))];
  const at = (path: string, tenant: string) => path.replace(":tenant", tenant).replace(":workspace", "main");

  describe.each(METHODS)("%s", (method) => it.each<[...Credential, stranger: boolean]>([
    ["no credential", () => undefined, true],
    ["a made-up credential", () => bearer("almt_made_up"), true],
    ["another tenant's administrator", (w) => bearer(w.other.cred), true],
    ["the workspace's admin", (w) => bearer(w.main.admin), true],
    ["the operator", () => bearer(OPERATOR), false],
    ["the tenant's administrator", (w) => bearer(w.victim.cred), false],
  ])("does nothing for %s", async (_name, header, stranger) => {
    const auth = await header(w);
    const before = await snapshot();
    const wrong: string[] = [];
    for (const path of paths) {
      if (served.has(`${method} ${path}`)) continue;
      for (const env of [undefined, hosted]) {
        const r = await send(method, at(path, w.victim.id), { auth, body: {}, env });
        if (![401, 403, 404, 405].includes(r.status)) wrong.push(`${path} -> ${r.status}`);
        // Nor does the answer tell a stranger whether the tenant exists.
        if (!stranger) continue;
        const missing = await send(method, at(path, "no-such-tenant"), { auth, body: {}, env });
        if (missing.status !== r.status || missing.text !== r.text) wrong.push(`${path} -> ${r.status}, for no tenant ${missing.status}`);
      }
    }
    expect(wrong).toEqual([]);
    expect(await snapshot()).toEqual(before);
  }));
});

describe("enrollment and recovery codes", () => {
  it("only the victim's own recovery code opens it: every other secret, in either route, is a 401", async () => {
    const secrets: Record<string, string> = {
      "the used enrollment code": w.victim.code,
      "another tenant's unused enrollment code": w.pending.code,
      "another tenant's used enrollment code": w.other.code,
      "another tenant's recovery code": w.other.recovery,
      "the tenant credential": w.victim.cred,
      "the replaced credential": w.victim.grace,
      "an admin token": w.main.admin,
      "the operator secret": OPERATOR,
      "a guess": "almrecover_guess",
    };
    for (const [name, secret] of Object.entries(secrets)) {
      // With and without the strongest bearer there is: it must not count.
      for (const auth of [undefined, bearer(OPERATOR), bearer(w.victim.cred)]) {
        expect((await send("POST", `/v1/tenants/${w.victim.id}/enroll`, { auth, body: { code: secret } })).status, `enroll with ${name}`).toBe(401);
        expect((await send("POST", `/v1/tenants/${w.victim.id}/recover`, { auth, body: { recoveryCode: secret } })).status, `recover with ${name}`).toBe(401);
      }
    }
    // The recovery code is no enrollment code either.
    expect((await send("POST", `/v1/tenants/${w.victim.id}/enroll`, { body: { code: w.victim.recovery } })).status).toBe(401);
    for (const cred of [w.victim.cred, w.victim.grace]) expect((await send("GET", `/v1/tenants/${w.victim.id}`, { auth: bearer(cred) })).status).toBe(200);
  });

  it("an unused code opens no tenant but its own", async () => {
    for (const id of [w.victim.id, w.other.id, "default", "no-such-tenant"]) {
      expect((await send("POST", `/v1/tenants/${id}/enroll`, { body: { code: w.pending.code } })).status, id).toBe(401);
    }
    expect((await send("GET", `/v1/tenants/${w.pending.id}`, { auth: bearer(OPERATOR) })).body.enrolled).toBe(false);
  });
});

describe("the default tenant has no lifecycle", () => {
  it.each<Credential>([
    ["no credential", () => undefined],
    ["a made-up credential", () => bearer("almt_made_up")],
    ["another tenant's administrator", (w) => bearer(w.victim.cred)],
    ["a default workspace's admin", (w) => bearer(w.legacy.admin)],
    ["the operator", () => bearer(OPERATOR)],
  ])("%s gets nothing from it, in either mode", async (_name, header) => {
    const auth = await header(w);
    const before = await w.legacy.snapshot();
    const granted: string[] = [];
    for (const [mode, env] of [["secured", undefined], ["hosted", hosted]] as const) {
      for (const [key, route] of Object.entries(TENANT_ROUTES)) {
        if (!route.path.includes(":tenant")) continue;
        // Outside hosted mode the default tenant's resync is the operator's (docs/issues/076).
        if (key === "POST :tenant/github/resync" && mode === "secured" && auth === bearer(OPERATOR)) continue;
        // So is a restore of its workspaces (docs/issues/078); tests/runtime-operator/restore.test.ts runs it.
        if (key === "POST :tenant/workspaces/:workspace/restore" && mode === "secured" && auth === bearer(OPERATOR)) continue;
        // And its events, which hold only those restores.
        if (key === "GET :tenant/events" && auth === bearer(OPERATOR)) continue;
        const r = await send(key.split(" ")[0], pathOf(key, "default"), { auth, body: route.body, env });
        if (![401, 403, 404].includes(r.status)) granted.push(`${mode}: ${key} -> ${r.status}`);
      }
    }
    expect(granted).toEqual([]);
    expect(await w.legacy.snapshot()).toEqual(before);
  });
});
