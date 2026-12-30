import { describe } from "vitest";
import { MemoryStore } from "../src/core/store";
import { queueSuite } from "./queue.suite";

describe("the wait queue over MemoryStore", () => queueSuite(async (fn) => fn(new MemoryStore()), { walks: 40, scripts: 20 }));
