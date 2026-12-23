import { describe, expect, it } from "vitest";
import { mergeVerdict, metricsReport } from "../src/core/metrics";
import { MemoryStore } from "../src/core/store";
import type { ChangeCheckResult } from "../src/core/types";
import { routeDashboard } from "../src/dashboard/route";
import { metricsSuite } from "./metrics.suite";

describe("metrics over MemoryStore", () => metricsSuite(() => new MemoryStore()));

describe("what a merge check verdict counts as", () => {
  const result = (over: Partial<ChangeCheckResult>): ChangeCheckResult => ({
    ok: false, checkedAt: 0, actor: { status: "none" }, blocking: [], ownPaths: 0, unleasedPaths: 0, fences: [], ...over,
  });
  const holder = {} as ChangeCheckResult["blocking"][number];

  it("is blocked only when leases are why it failed", () => {
    expect(mergeVerdict(result({ ok: true }))).toBe("passed");
    expect(mergeVerdict(result({ blocking: [holder] }))).toBe("blocked");
    expect(mergeVerdict(result({ fences: [{ key: "k", fencingToken: 1, valid: false, problem: "expired" }] }))).toBe("blocked");
    expect(mergeVerdict(result({ needsToken: [{ path: "a", reason: "missing" }] }))).toBe("blocked");
    expect(mergeVerdict(result({ escalation: { blocks: true } as ChangeCheckResult["escalation"] }))).toBe("blocked");
    // A pending escalation blocks nothing, and a gate is not a lease.
    expect(mergeVerdict(result({ escalation: { blocks: false } as ChangeCheckResult["escalation"] }))).toBe("failed");
    expect(mergeVerdict(result({ gate: { sha: "a", required: true, status: "failed", results: [] } }))).toBe("failed");
    // Nor is a lease history that is still being built, unless a lease blocks as well.
    expect(mergeVerdict(result({ buildingHistory: true }))).toBe("failed");
    expect(mergeVerdict(result({ buildingHistory: true, blocking: [holder] }))).toBe("blocked");
    expect(mergeVerdict(undefined)).toBe("failed");
  });
});

/** Just enough DOM for the page's script to run in Node. */
class FakeNode {
  children: (FakeNode | string)[] = [];
  className = "";
  title = "";
  value = "";
  hidden = false;
  colSpan = 1;
  private own = "";
  listeners = new Map<string, (event: unknown) => void>();
  append(...nodes: (FakeNode | string)[]) { this.children.push(...nodes); }
  replaceChildren(...nodes: FakeNode[]) { this.children = nodes; this.own = ""; }
  addEventListener(name: string, fn: (event: unknown) => void) { this.listeners.set(name, fn); }
  get textContent(): string { return this.own + this.children.map((c) => (typeof c === "string" ? c : c.textContent)).join(""); }
  set textContent(text: string) { this.own = text; this.children = []; }
}

/** Runs the dashboard script served for `path`, answering its metrics fetch with `status` and `body`. */
async function runPage(path: string, status: number, body: unknown) {
  const page = routeDashboard(new Request(`https://alm.example.com${path}`)) as Response;
  const script = (await page.text()).match(/<script\b[^>]*>([\s\S]*?)<\/script>/)![1];
  const elements = new Map<string, FakeNode>();
  const byId = (id: string) => {
    let e = elements.get(id);
    if (!e) elements.set(id, (e = new FakeNode()));
    return e;
  };
  byId("metrics-days").value = "7";
  const document = { getElementById: byId, createElement: () => new FakeNode(), createTextNode: (t: string) => t, hidden: false };
  const requests: { url: string; headers: Record<string, string> }[] = [];
  const fetch = (url: string, init: { headers: Record<string, string> }) => {
    // The page swaps its token for a ticket before it opens the socket (docs/issues/079).
    if (url.endsWith("/live/ticket")) return Promise.resolve(new Response(JSON.stringify({ ticket: "almlive_t" })));
    requests.push({ url, headers: init.headers });
    return Promise.resolve(new Response(JSON.stringify(body), { status }));
  };
  const sockets: Socket[] = [];
  class Socket { onopen?: () => void; constructor(readonly url: string) { sockets.push(this); } close() {} }
  new Function("document", "location", "WebSocket", "fetch", "sessionStorage", "history", "setInterval", "setTimeout", "clearTimeout", "Node", script)(
    document, { pathname: path, protocol: "https:", host: "alm.example.com" }, Socket, fetch,
    { getItem: () => "admin-token", setItem() {} }, { replaceState() {} }, () => 0, () => 0, () => {}, FakeNode,
  );
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(sockets.map((s) => s.url)).toEqual([expect.stringMatching(/^wss:\/\/alm\.example\.com\/v1\/.*\/live\?ticket_token=almlive_t$/)]);
  sockets[0].onopen!();
  await new Promise((resolve) => setTimeout(resolve, 20));
  return { byId, requests };
}

describe("the dashboard's pilot metrics panel", () => {
  const report = () => {
    const store = new MemoryStore();
    store.appendLedger({ ts: Date.UTC(2026, 11, 22), event: "claim_denied", agentId: "a", key: "k", detail: "conflict" });
    return metricsReport(store, Date.UTC(2026, 11, 23), 7);
  };

  it("fetches the metrics with the connect token and shows a column per week and a total", async () => {
    const page = await runPage("/dashboard/demo", 200, report());
    expect(page.requests).toEqual([{ url: "/v1/workspaces/demo/metrics?days=7", headers: { authorization: "Bearer admin-token" } }]);
    expect(page.byId("metrics-head").textContent).toBe("MetricWeek of 2026-12-14Week of 2026-12-21Total");
    const rows = (page.byId("metrics-body").children as FakeNode[]).map((r) => (r.children as FakeNode[]).map((c) => c.textContent));
    expect(rows).toContainEqual(["Conflicts refused", "0", "1", "1"]);
    expect(rows).toContainEqual(["Median hold time", "none", "none", "none"]);
    expect(rows).toHaveLength(17);
  });

  it("uses the tenant's route, and says an admin token is needed when refused", async () => {
    const page = await runPage("/dashboard/acme/main", 403, { error: "forbidden" });
    expect(page.requests[0].url).toBe("/v1/tenants/acme/workspaces/main/metrics?days=7");
    expect(page.byId("metrics-note").textContent).toBe("Connect with an admin token to see the pilot metrics.");
    expect(page.byId("metrics-body").children).toEqual([]);
  });
});
