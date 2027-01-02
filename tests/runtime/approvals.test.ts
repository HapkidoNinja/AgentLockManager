import { env, runInDurableObject } from "cloudflare:test";
import { describe } from "vitest";
import { approvalsSuite, sqlBench } from "../approvals.suite";

let counter = 0;
let current: DurableObjectStorage;
describe("approvals over SqlStore", () =>
  approvalsSuite(
    () => sqlBench(current),
    (fn) => runInDurableObject(env.COORDINATOR.get(env.COORDINATOR.idFromName(`approvals-${++counter}`)), (_instance, state) => { current = state.storage; return fn(); }),
    25,
  ));
