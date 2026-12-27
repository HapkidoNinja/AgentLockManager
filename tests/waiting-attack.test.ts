import { describe } from "vitest";
import { MemoryStore } from "../src/core/store";
import { waitingAttackSuite } from "./waiting-attack.suite";

describe("attacks on waiting agents over MemoryStore", () => waitingAttackSuite(async (fn) => fn(new MemoryStore()), 10));
