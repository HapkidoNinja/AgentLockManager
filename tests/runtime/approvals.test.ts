import { env, runInDurableObject } from "cloudflare:test";
import { describe } from "vitest";
import { approvalRowsSuite } from "../approval-rows.suite";
import { approvalsSuite, sqlBench } from "../approvals.suite";

let counter = 0;
let current: DurableObjectStorage;
const inObject = (fn: () => Promise<void>) =>
  runInDurableObject(env.COORDINATOR.get(env.COORDINATOR.idFromName(`approvals-${++counter}`)), (_instance, state) => { current = state.storage; return fn(); });
describe("approvals over SqlStore", () => approvalsSuite(() => sqlBench(current), inObject, 25, () => current.sync())); // an object that writes for 30 seconds without a pause is reset
describe("the history of approvals over SqlStore", () => approvalRowsSuite(() => sqlBench(current), inObject));
