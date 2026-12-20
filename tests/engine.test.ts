import { describe } from "vitest";
import { MemoryStore } from "../src/core/store";
import { changeCheckSuite } from "./change-check.suite";
import { engineSuite } from "./engine.suite";
import { fenceSuite } from "./fence.suite";

describe("engine over MemoryStore", () => engineSuite(() => new MemoryStore()));
describe("overlap queries over MemoryStore", () => changeCheckSuite(() => new MemoryStore()));
describe("fence validation over MemoryStore", () => fenceSuite(() => new MemoryStore()));
