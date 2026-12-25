// ALM for the stale-agent demo: the same Worker, with one number changed. An agent counts as gone after 6 seconds without a
// heartbeat instead of 3 minutes, so that nobody has to watch a clock. The service itself has no such switch, on purpose:
// this file is the only way to get the short time, and nothing deploys it.
import { DEFAULT_CONFIG } from "../../src/core/types";
import { DEMO_HEARTBEAT_MS } from "./lib";

DEFAULT_CONFIG.heartbeatIntervalMs = DEMO_HEARTBEAT_MS; // before the first Coordinator starts

export { Coordinator, TenantRegistry, default } from "../../src/index";
