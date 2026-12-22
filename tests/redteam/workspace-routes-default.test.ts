import { beforeAll, describe, it } from "vitest";
import { bearer, makeWorld, NOBODY, refusedOnEveryRoute, type Credential, type World } from "./cast";

// Every workspace route of the default tenant, by both its paths, with every credential that is not the workspace's
// (docs/issues/085). What its own credentials and the operator may do is in workspace-routes.test.ts.

let w: World;
beforeAll(async () => {
  w = await makeWorld();
}, 30_000);

describe("a default-tenant workspace refuses", () => {
  const strangers: Credential[] = [
    ...NOBODY,
    ["a tenant's administrator", (w) => bearer(w.victim.cred)],
    ["a tenant's admin", (w) => bearer(w.main.admin)],
    ["a tenant's agent", (w) => bearer(w.main.agent)],
    ["another default workspace's admin", (w) => bearer(w.legacyMain.admin)],
    ["another default workspace's agent", (w) => bearer(w.legacyMain.agent)],
    ["its own expired admin token", (w) => bearer(w.legacy.dead["an expired admin token"])],
    ["its own expired agent token", (w) => bearer(w.legacy.dead["an expired agent token"])],
    ["its own revoked admin token", (w) => bearer(w.legacy.dead["a revoked admin token"])],
    ["its own revoked agent's token", (w) => bearer(w.legacy.dead["a revoked agent's token"])],
  ];
  it.each(strangers)("%s", (name, header) => refusedOnEveryRoute(w, w.legacy, w.legacy.base, [name, header], 401));
  it.each(strangers)("%s, under the tenant name \"default\"", (name, header) =>
    refusedOnEveryRoute(w, w.legacy, w.legacy.base.replace("/v1/", "/v1/tenants/default/"), [name, header], 401));
});
