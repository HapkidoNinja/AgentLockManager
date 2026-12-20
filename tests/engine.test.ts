import { describe } from "vitest";
import { MemoryStore } from "../src/core/store";
import { changeCheckSuite } from "./change-check.suite";
import { engineSuite } from "./engine.suite";

describe("engine over MemoryStore", () => engineSuite(() => new MemoryStore()));
describe("overlap queries over MemoryStore", () => changeCheckSuite(() => new MemoryStore()));
