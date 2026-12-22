import { beforeAll, describe, it } from "vitest";
import { hosted, makeWorld, NOBODY, OPERATOR_CREDENTIAL, OUTSIDERS, refusedOnEveryRoute, SIBLINGS, type World } from "./cast";

// Every route of a tenant's workspace, with every credential, in a hosted deployment (docs/issues/085). That hosted
// mode has no default tenant is in modes.test.ts.

let w: World;
beforeAll(async () => {
  w = await makeWorld();
}, 30_000);

describe("in a hosted deployment, a tenant's workspace refuses", () => {
  it.each([...NOBODY, ...OUTSIDERS, ...SIBLINGS])("%s", (name, header) => refusedOnEveryRoute(w, w.main, w.main.base, [name, header], 401, hosted));
  it("the operator", () => refusedOnEveryRoute(w, w.main, w.main.base, OPERATOR_CREDENTIAL, 403, hosted));
});
