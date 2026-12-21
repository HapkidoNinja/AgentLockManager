import { describe, expect, it } from "vitest";
import { runCli, type CliIo } from "../src/client/cli";
import { metricsReport } from "../src/core/metrics";
import { MemoryStore } from "../src/core/store";

// `alm metrics` (docs/issues/087): one GET, printed as the service answered it.

const NOW = Date.UTC(2026, 11, 23);

function harness(status = 200, body: unknown = metricsReport(new MemoryStore(), NOW)) {
  const out: string[] = [];
  const err: string[] = [];
  const requests: { method: string | undefined; url: string; auth: string | undefined }[] = [];
  const io: CliIo = {
    env: { ALM_URL: "https://alm.test", ALM_WORKSPACE: "ws", ALM_TOKEN: "alm_admin" },
    stdout: (t) => void out.push(t),
    stderr: (t) => void err.push(t),
    sleep: async () => {},
    fetch: async (url, init) => {
      requests.push({ method: init?.method, url, auth: (init?.headers as Record<string, string>).authorization });
      return new Response(JSON.stringify(body), { status });
    },
    runCommand: async () => 0,
  };
  return { io, out, err, requests };
}

describe("alm metrics", () => {
  it("prints every metric, per week and in total", async () => {
    const h = harness();
    expect(await runCli(["metrics"], h.io)).toBe(0);
    expect(h.requests).toEqual([{ method: "GET", url: "https://alm.test/v1/workspaces/ws/metrics", auth: "Bearer alm_admin" }]);
    const printed = JSON.parse(h.out.join(""));
    expect(Object.keys(printed.totals).sort()).toEqual([
      "activeAgents", "claimsGranted", "conflictsRefused", "escalations", "gateResults", "holds",
      "medianHoldMs", "mergeChecks", "rankViolations", "takeovers", "upgradeConflicts",
    ]);
    expect(printed.totals.takeovers).toEqual({ serverProbed: 0, clientAsserted: 0 });
    expect(printed.weeks).toHaveLength(2);
  });

  it("asks for a window with --days, and for a tenant's workspace with --tenant", async () => {
    const h = harness();
    expect(await runCli(["metrics", "--days", "90", "--tenant", "acme"], h.io)).toBe(0);
    expect(h.requests[0].url).toBe("https://alm.test/v1/tenants/acme/workspaces/ws/metrics?days=90");
  });

  it("is a usage error for a window that is not a number, and sends nothing", async () => {
    const h = harness();
    expect(await runCli(["metrics", "--days", "week"], h.io)).toBe(2);
    expect(await runCli(["metrics", "ws"], h.io)).toBe(2);
    expect(h.requests).toEqual([]);
  });

  it("exits 1 when the token may not read them", async () => {
    const h = harness(403, { error: "forbidden", message: "An agent token cannot 'read_metrics'." });
    expect(await runCli(["metrics"], h.io)).toBe(1);
    expect(h.err.join("")).toContain("forbidden");
    expect(h.out).toEqual([]);
  });
});
