import { describe } from "vitest";
import { MemoryStore } from "../src/core/store";
import { actorSuite } from "./actor.suite";

describe("ledger actor over MemoryStore", () => actorSuite(() => new MemoryStore()));
