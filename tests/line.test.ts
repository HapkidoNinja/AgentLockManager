import { describe } from "vitest";
import { MemoryStore } from "../src/core/store";
import { lineSuite } from "./line.suite";

describe("the line, as shown, over MemoryStore", () => lineSuite(async (fn) => fn(new MemoryStore()), 8));
