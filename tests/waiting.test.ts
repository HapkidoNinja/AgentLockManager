import { describe } from "vitest";
import { MemoryStore } from "../src/core/store";
import { waitingSuite } from "./waiting.suite";

describe("waiting agents over MemoryStore", () => waitingSuite(() => new MemoryStore()));
