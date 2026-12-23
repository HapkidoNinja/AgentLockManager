import { describe } from "vitest";
import { MemoryStore } from "../src/core/store";
import { batchClaimSuite } from "./batch-claim.suite";
import { changeCheckSuite } from "./change-check.suite";
import { engineSuite } from "./engine.suite";
import { escalationSuite } from "./escalation.suite";
import { fenceSuite } from "./fence.suite";
import { ledgerModeSuite } from "./ledger-mode.suite";
import { probeSuite } from "./probe.suite";
import { tokenHistorySuite } from "./token-history.suite";

describe("engine over MemoryStore", () => engineSuite(() => new MemoryStore()));
describe("overlap queries over MemoryStore", () => changeCheckSuite(() => new MemoryStore()));
describe("fence validation over MemoryStore", () => fenceSuite(() => new MemoryStore()));
describe("probes over MemoryStore", () => probeSuite(() => new MemoryStore()));
describe("escalation over MemoryStore", () => escalationSuite(() => new MemoryStore()));
describe("batch claims over MemoryStore", () => batchClaimSuite(() => new MemoryStore()));
describe("lease mode in the ledger over MemoryStore", () => ledgerModeSuite(() => new MemoryStore()));
describe("token history over MemoryStore", () => tokenHistorySuite(() => new MemoryStore()));
