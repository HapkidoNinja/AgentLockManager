import { describe } from "vitest";
import { MemoryStore } from "../src/core/store";
import { etaSuite } from "./eta.suite";

describe("finish times over MemoryStore", () => etaSuite(() => new MemoryStore()));
