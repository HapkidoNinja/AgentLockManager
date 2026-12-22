import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { alertText, runCanary, runScheduledCanary, sendAlert, type CanaryEnv, type FetchFn } from "../src/ops/canary";
import { buildEvent, opsEvent, securityEvent } from "../src/ops/events";

// The canary (docs/issues/075) against a fake service: no network, no Worker.

interface Fake {
  fetchFn: FetchFn;
  calls: string[];
  /** Make a route answer with this status, or throw. */
  fail: Record<string, number | "throw" | "hang">;
  verifyOk: boolean;
}

function fakeService(): Fake {
  const fake: Fake = { calls: [], fail: {}, verifyOk: true, fetchFn: undefined as unknown as FetchFn };
  let token = 0;
  let held: { id: string; token: number } | undefined;
  fake.fetchFn = async (req) => {
    const url = new URL(req.url);
    const route = url.pathname.split("/").pop()!;
    fake.calls.push(`${req.method} ${url.pathname} ${req.headers.get("authorization")}`);
    const f = fake.fail[route];
    if (f === "throw") throw new TypeError("network down");
    if (f === "hang") return new Promise<Response>((_, reject) => req.signal.addEventListener("abort", () => reject(new DOMException("t", "TimeoutError"))));
    if (typeof f === "number") return new Response("{}", { status: f });
    const body = req.method === "POST" ? await req.json() : undefined;
    const json = (d: unknown) => new Response(JSON.stringify(d), { headers: { "content-type": "application/json" } });
    switch (route) {
      case "claim":
        held = { id: "lease-1", token: ++token };
        return json({ status: "granted", lease: { id: held.id, fencingToken: held.token } });
      case "fence":
        return json({ valid: held !== undefined && (body as any).fencingToken === held.token });
      case "heartbeat":
        return json([]);
      case "release":
        held = undefined;
        return json({ released: true });
      case "verify":
        return json(fake.verifyOk ? { ok: true, violations: [] } : { ok: false, violations: [{ invariant: "ledger_gap", message: "x" }, { invariant: "ledger_gap", message: "y" }] });
    }
    return new Response("{}", { status: 404 });
  };
  return fake;
}

const base = { baseUrl: "https://alm.test", token: "canary-secret", workspace: "canary" };

describe("runCanary", () => {
  it("claims, fences, heartbeats, releases, checks the released fence and verifies, as one agent through the tenant route", async () => {
    const fake = fakeService();
    const r = await runCanary({ ...base, fetchFn: fake.fetchFn, tenant: "canary", id: "t1" });
    expect(r.ok).toBe(true);
    expect(r.steps.map((s) => s.name)).toEqual(["claim", "fence", "heartbeat", "release", "fence_after_release", "verify"]);
    expect(fake.calls.map((c) => c.split(" ").slice(0, 2).join(" "))).toEqual([
      "POST /v1/tenants/canary/workspaces/canary/claim",
      "POST /v1/tenants/canary/workspaces/canary/fence",
      "POST /v1/tenants/canary/workspaces/canary/heartbeat",
      "POST /v1/tenants/canary/workspaces/canary/release",
      "POST /v1/tenants/canary/workspaces/canary/fence",
      "GET /v1/tenants/canary/workspaces/canary/verify",
    ]);
    expect(fake.calls.every((c) => c.endsWith("Bearer canary-secret"))).toBe(true);
  });

  it("uses the default tenant's route when no tenant is set", async () => {
    const fake = fakeService();
    await runCanary({ ...base, fetchFn: fake.fetchFn });
    expect(fake.calls[0]).toContain("POST /v1/workspaces/canary/claim");
  });

  it("fails and names the step when the service answers 5xx, and still checks verify", async () => {
    const fake = fakeService();
    fake.fail.claim = 503;
    const r = await runCanary({ ...base, fetchFn: fake.fetchFn });
    expect(r).toMatchObject({ ok: false, failed: "claim" });
    expect(r.steps[0]).toMatchObject({ ok: false, error: "HTTP 503" });
    expect(r.steps.map((s) => s.name)).toEqual(["claim", "verify"]);
  });

  it("fails when the network throws, and when a request times out, without throwing itself", async () => {
    const down = fakeService();
    down.fail.claim = "throw";
    down.fail.verify = "throw";
    expect(await runCanary({ ...base, fetchFn: down.fetchFn })).toMatchObject({ ok: false, failed: "claim" });
    const slow = fakeService();
    slow.fail.claim = "hang";
    const r = await runCanary({ ...base, fetchFn: slow.fetchFn, timeoutMs: 20 });
    expect(r.steps[0]).toMatchObject({ name: "claim", ok: false, error: "timeout" });
  });

  it("fails when a released lease still validates, and when verify reports violations", async () => {
    const stale = fakeService();
    const inner = stale.fetchFn;
    stale.fetchFn = async (req) => (req.url.endsWith("/fence") ? new Response(JSON.stringify({ valid: true })) : inner(req));
    expect(await runCanary({ ...base, fetchFn: stale.fetchFn })).toMatchObject({ ok: false, failed: "fence_after_release" });

    const corrupt = fakeService();
    corrupt.verifyOk = false;
    const r = await runCanary({ ...base, fetchFn: corrupt.fetchFn });
    expect(r).toMatchObject({ ok: false, failed: "verify" });
    expect(r.steps.at(-1)!.error).toBe("invariants violated: ledger_gap");
  });
});

describe("the scheduled run", () => {
  const env = (over: Partial<CanaryEnv> = {}): CanaryEnv => ({ CANARY_TOKEN: "t", CANARY_TARGET_URL: "https://target.test", ALERT_WEBHOOK_URL: "https://hooks.test/x", ...over });
  const network = () => {
    const sent: { url: string; body: any }[] = [];
    const fn: FetchFn = async (req) => {
      sent.push({ url: req.url, body: await req.json() });
      return new Response("ok");
    };
    return { fn, sent };
  };

  it("alerts the webhook when the target is down, with no secret in the text", async () => {
    const fake = fakeService();
    fake.fail.claim = "throw";
    fake.fail.verify = "throw";
    const net = network();
    const points: any[] = [];
    const result = await runScheduledCanary(env({ CANARY_METRICS: { writeDataPoint: (p) => points.push(p) } }), async () => new Response("self"), async (req) => (req.url.startsWith("https://hooks.test") ? net.fn(req) : fake.fetchFn(req)));
    expect(result?.ok).toBe(false);
    expect(net.sent).toHaveLength(1);
    expect(net.sent[0].url).toBe("https://hooks.test/x");
    expect(net.sent[0].body.text).toContain("canary FAILED against target.test");
    expect(JSON.stringify(net.sent)).not.toContain("canary-secret");
    expect(points).toHaveLength(1);
    expect(points[0]).toMatchObject({ indexes: ["target.test"], blobs: ["fail", "claim"] });
    expect(points[0].doubles[0]).toBe(0);
  });

  it("is quiet and records ok=1 when everything works", async () => {
    const fake = fakeService();
    const net = network();
    const points: any[] = [];
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const result = await runScheduledCanary(env({ CANARY_METRICS: { writeDataPoint: (p) => points.push(p) } }), async () => new Response("self"), async (req) => (req.url.startsWith("https://hooks.test") ? net.fn(req) : fake.fetchFn(req)));
    expect(result?.ok).toBe(true);
    expect(net.sent).toEqual([]);
    expect(points[0].doubles[0]).toBe(1);
    expect(JSON.parse(log.mock.calls[0][0] as string)).toMatchObject({ type: "ops_event", name: "canary_result", ok: true });
    log.mockRestore();
  });

  it("calls its own handler when no target is set, and does nothing without a token", async () => {
    const own = fakeService();
    const r = await runScheduledCanary({ CANARY_TOKEN: "t" }, own.fetchFn, async () => new Response("net", { status: 500 }));
    expect(r?.ok).toBe(true);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    expect(await runScheduledCanary({}, own.fetchFn)).toBeUndefined();
    expect(JSON.parse(log.mock.calls[0][0] as string)).toMatchObject({ name: "canary_result", ok: false, failed: "not_configured" });
    log.mockRestore();
  });
});

describe("sendAlert", () => {
  it("refuses a non-https URL and logs an ops_event instead, and reports a failed delivery", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    expect(await sendAlert({ ALERT_WEBHOOK_URL: "http://insecure.test" }, "x", async () => new Response("ok"))).toBe(false);
    expect(await sendAlert({ ALERT_WEBHOOK_URL: "https://hooks.test" }, "x", async () => new Response("no", { status: 500 }))).toBe(false);
    expect(await sendAlert({}, "x")).toBe(false);
    expect(log.mock.calls.map((c) => JSON.parse(c[0] as string).name)).toEqual(["canary_alert_failed", "canary_alert_failed"]);
    log.mockRestore();
  });

  it("alertText lists the failing steps", () => {
    const text = alertText({ ok: false, failed: "claim", target: "t.test", totalMs: 12, steps: [{ name: "claim", ok: false, ms: 5, error: "HTTP 503" }, { name: "verify", ok: true, ms: 1 }] });
    expect(text).toContain("claim: HTTP 503");
    expect(text).not.toContain("verify:");
  });
});

describe("the staging configuration", () => {
  it("lets the canary fetch a Worker on its own workers.dev subdomain, and leaves production's flags alone", () => {
    const text = readFileSync("wrangler.jsonc", "utf8").replace(/^\s*\/\/.*$/gm, "").replace(/\s\/\/ .*$/gm, "");
    const config = JSON.parse(text);
    expect(config.compatibility_flags).toEqual(["nodejs_compat"]);
    // An environment's list replaces the top-level one: every production flag must be repeated.
    expect(config.env.staging.compatibility_flags).toEqual([...config.compatibility_flags, "global_fetch_strictly_public"]);
  });
});

describe("structured events", () => {
  it("are one JSON line with type, name and the service's time; long strings are cut, undefined is dropped, reserved names cannot be overridden", () => {
    const lines: string[] = [];
    securityEvent("tenant_refused", { source: "http", stamped: "x".repeat(500), none: undefined, type: "evil", ts: 1 }, (l) => lines.push(l));
    opsEvent("verify_result", { ok: true }, (l) => lines.push(l));
    const [s, o] = lines.map((l) => JSON.parse(l));
    expect(s).toMatchObject({ type: "security_event", name: "tenant_refused", source: "http" });
    expect(s.stamped.length).toBe(201);
    expect(s).not.toHaveProperty("none");
    expect(s.ts).not.toBe(1);
    expect(o).toMatchObject({ type: "ops_event", name: "verify_result", ok: true });
    expect(buildEvent("ops_event", "n", {}, 7).ts).toBe(7);
  });
});
