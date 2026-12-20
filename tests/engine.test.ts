import { describe } from "vitest";
import { MemoryStore } from "../src/core/store";
import { engineSuite } from "./engine.suite";

describe("engine over MemoryStore", () => engineSuite(() => new MemoryStore()));
