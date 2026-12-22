import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { checkAgentQuota, limitsFor, MemoryTenantStore, TENANT_LIMITS, TenantDirectory, TenantError, type Resolution, type TenantCaller } from "../src/core/tenancy";
import { MAX_WATCHES } from "../src/github/watcher";
import { clientKey, limitClient, limitTenant, RESOLVE_CACHE_MS, ResolveCache, TENANT_RATE_UNITS, tenantCost } from "../src/tenancy/limits";

// Limits per client and per tenant (docs/issues/072): the rules, in Node. Through the real Worker:
// tests/runtime-operator/tenant-limits.test.ts.

const OPERATOR: TenantCaller = { role: "operator" };
const ADMIN: TenantCaller = { role: "tenant_admin", tenantId: "acme", credentialHash: "h" };

function directory() {
  let t = 1000;
  const dir = new TenantDirectory(new MemoryTenantStore(), () => ++t);
  dir.createTenant({ id: "acme", reason: "why", enrollment: { id: "c", hash: "e" } }, OPERATOR);
  dir.redeemEnrollment("acme", "e", "h", "r");
  return dir;
}
const failure = (fn: () => unknown) => {
  try {
    fn();
  } catch (err) {
    if (err instanceof TenantError) return { code: err.code, limit: err.limit };
    throw err;
  }
  return undefined;
};
const request = (ip?: string) => ({ headers: new Headers(ip === undefined ? {} : { "cf-connecting-ip": ip }) });

describe("a tenant's limits record", () => {
  it("starts at the defaults, and the tenant's administrator sees it", () => {
    expect(directory().getTenant("acme", ADMIN).limits).toEqual({ workspaces: 50, agentsPerWorkspace: 100, requestsPerMinute: 6000, watchesPerWorkspace: 500 });
  });

  it("is changed by the operator only, in part, and null restores a default", () => {
    const dir = directory();
    expect(failure(() => dir.setLimits("acme", { workspaces: 200 }, ADMIN, "why"))?.code).toBe("forbidden");
    expect(dir.setLimits("acme", { workspaces: 2, requestsPerMinute: 60 }, OPERATOR, "why").limits).toEqual({ ...limitsFor(), workspaces: 2, requestsPerMinute: 60 });
    expect(dir.setLimits("acme", { workspaces: null }, OPERATOR, "why").limits).toEqual({ ...limitsFor(), requestsPerMinute: 60 });
    expect(dir.resolve("acme", "w", "h").limits).toEqual({ ...limitsFor(), requestsPerMinute: 60 });
    expect(failure(() => dir.setLimits("nope", { workspaces: 2 }, OPERATOR, "why"))?.code).toBe("not_found");
  });

  it("writes one event the tenant can read, and none when nothing changed", () => {
    const dir = directory();
    dir.setLimits("acme", { workspaces: 2, agentsPerWorkspace: 5 }, OPERATOR, "why");
    dir.setLimits("acme", { workspaces: 2 }, OPERATOR, "why");
    const events = dir.events("acme", 0, ADMIN).filter((e) => e.event === "tenant_limits_changed");
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ actor: { role: "operator" }, detail: "workspaces: 50 -> 2; agentsPerWorkspace: 100 -> 5" });
  });

  it("refuses anything but whole numbers from 1 to the maximum, and applies nothing of a bad change", () => {
    const dir = directory();
    for (const bad of [{}, null, [], "x", { nope: 1 }, { constructor: 1 }, { workspaces: 0 }, { workspaces: -1 }, { workspaces: 1.5 }, { workspaces: "5" }, { workspaces: 201 }, { agentsPerWorkspace: 3, requestsPerMinute: 60_001 }]) {
      expect(failure(() => dir.setLimits("acme", bad, OPERATOR, "why"))?.code, JSON.stringify(bad)).toBe("invalid_input");
    }
    expect(dir.getTenant("acme", OPERATOR).limits).toEqual(limitsFor());
  });

  it("refuses the workspace past the limit with tenant_limit; a lower limit removes nothing", () => {
    const dir = directory();
    dir.setLimits("acme", { workspaces: 2 }, OPERATOR, "why");
    dir.createWorkspace("acme", "a", ADMIN);
    dir.createWorkspace("acme", "b", ADMIN);
    expect(failure(() => dir.createWorkspace("acme", "c", ADMIN))).toEqual({ code: "tenant_limit", limit: "workspaces" });
    expect(dir.createWorkspace("acme", "a", ADMIN).created).toBe(false); // a repeat is not a new one
    dir.setLimits("acme", { workspaces: 1 }, OPERATOR, "why");
    expect(dir.listWorkspaces("acme", ADMIN)).toHaveLength(2);
  });

  it("allows agents up to the limit", () => {
    expect(failure(() => checkAgentQuota(4, 5))).toBeUndefined();
    expect(failure(() => checkAgentQuota(5, 5))).toEqual({ code: "tenant_limit", limit: "agentsPerWorkspace" });
  });

  it("never allows more watches than the watcher keeps", () => {
    expect(TENANT_LIMITS.watchesPerWorkspace.max).toBe(MAX_WATCHES);
  });
});

describe("the client a request is counted against", () => {
  it("is its IPv4 address, or its IPv6 /64 however it is written", () => {
    expect(clientKey(request("192.0.2.1"))).toBe("ip:192.0.2.1");
    const a = clientKey(request("2001:db8:0:1::5"));
    expect(a).toBe("ip:2001:db8:0:1/64");
    expect(clientKey(request("2001:0DB8:0000:0001:aaaa:bbbb:cccc:dddd"))).toBe(a);
    expect(clientKey(request("2001:db8:0:2::5"))).not.toBe(a);
    expect(clientKey(request("::1"))).toBe("ip:0:0:0:0/64");
  });

  it("is one shared bucket when no address is given, so a missing header is no way around the limit", () => {
    expect(clientKey(request())).toBe("ip:none");
    expect(clientKey(request(" "))).toBe("ip:none");
  });
});

describe("the rate limiting bindings", () => {
  it("charges a tenant so that its own requests per minute fit in the binding's one fixed limit", () => {
    for (const rpm of [1, 60, 6000, TENANT_LIMITS.requestsPerMinute.max]) expect(Math.ceil(TENANT_RATE_UNITS / tenantCost(rpm)), String(rpm)).toBe(rpm);
    for (const rpm of [7, 999, 7001, 55_000]) expect(Math.abs(TENANT_RATE_UNITS / tenantCost(rpm) / rpm - 1), String(rpm)).toBeLessThan(0.05);
  });

  it("answers 429 with Retry-After: rate_limited for a client, tenant_limit for a tenant", async () => {
    const full = { limit: async () => ({ success: false }) };
    const client = await limitClient({ CLIENT_RATE_LIMIT: full }, request("192.0.2.1"));
    expect([client?.status, client?.headers.get("retry-after")]).toEqual([429, "10"]);
    expect(await client!.json()).toMatchObject({ error: "rate_limited", scope: "client", retryAfterMs: 10_000 });
    const tenant = await limitTenant({ TENANT_RATE_LIMIT: full }, "acme", 60);
    expect(tenant?.status).toBe(429);
    expect(await tenant!.json()).toMatchObject({ error: "tenant_limit", limit: "requestsPerMinute", retryAfterMs: 10_000 });
  });

  it("lets requests through when the binding is missing or fails: it is a guard, not a safety property", async () => {
    const broken = { limit: async () => Promise.reject(new Error("down")) };
    expect(await limitClient({}, request("192.0.2.1"))).toBeUndefined();
    expect(await limitClient({ CLIENT_RATE_LIMIT: broken }, request("192.0.2.1"))).toBeUndefined();
    expect(await limitTenant({ TENANT_RATE_LIMIT: broken }, "acme", 60)).toBeUndefined();
  });

  it("are configured for production and staging alike, with namespaces of their own", () => {
    const text = readFileSync("wrangler.jsonc", "utf8").replace(/^\s*\/\/.*$/gm, "").replace(/\s\/\/ .*$/gm, "");
    const config = JSON.parse(text) as any;
    const environments = [config, config.env.staging];
    for (const c of environments) {
      expect(c.ratelimits.map((r: any) => [r.name, r.simple])).toEqual([
        ["CLIENT_RATE_LIMIT", { limit: 600, period: 10 }],
        ["TENANT_RATE_LIMIT", { limit: TENANT_RATE_UNITS, period: 60 }],
      ]);
    }
    const ids = environments.flatMap((c) => c.ratelimits.map((r: any) => r.namespace_id));
    expect(new Set(ids).size).toBe(4);
    for (const id of ids) expect(id).toMatch(/^[1-9]\d*$/);
  });
});

describe("the cache of registry answers", () => {
  const active: Resolution = { tenant: "active", workspace: true, admin: false };

  it("keeps an answer for at most 5 seconds from when the registry was asked", () => {
    expect(RESOLVE_CACHE_MS).toBeLessThanOrEqual(5000);
    const clock = { now: 10_000 };
    const cache = new ResolveCache(() => clock.now);
    cache.put("acme", "main", "", active, 9_000); // asked a second before it was stored
    clock.now = 13_999;
    expect(cache.get("acme", "main", "")).toEqual(active);
    clock.now = 14_000;
    expect(cache.get("acme", "main", "")).toBeUndefined();
  });

  it("keeps positive answers only", () => {
    const cache = new ResolveCache(() => 0);
    cache.put("a", "w", "", { tenant: "unknown", workspace: false, admin: false }, 0);
    cache.put("b", "w", "", { tenant: "suspended", workspace: true, admin: false }, 0);
    cache.put("c", "w", "", { tenant: "active", workspace: false, admin: false }, 0);
    cache.put("d", "w", "made-up", active, 0); // a credential that is not the administrator's
    for (const t of ["a", "b", "c"]) expect(cache.get(t, "w", "")).toBeUndefined();
    expect(cache.get("d", "w", "made-up")).toBeUndefined();
    cache.put("d", "w", "real", { ...active, admin: true }, 0);
    expect(cache.get("d", "w", "real")?.admin).toBe(true);
    expect(cache.get("d", "w", "other")).toBeUndefined(); // another credential is another question
    expect(cache.get("d", "w", "")).toBeUndefined();
  });

  it("forgets one tenant, or everything, and never grows past its bound", () => {
    const cache = new ResolveCache(() => 0, 2);
    for (const t of ["a", "b"]) cache.put(t, "w", "", active, 0);
    cache.forget("a");
    expect([cache.get("a", "w", ""), cache.get("b", "w", "")]).toEqual([undefined, active]);
    for (const w of ["1", "2", "3"]) cache.put("b", w, "", active, 0);
    expect([cache.get("b", "w", ""), cache.get("b", "1", ""), cache.get("b", "3", "")]).toEqual([undefined, undefined, active]);
    for (const t of ["c", "d"]) cache.put(t, "w", "", active, 0);
    expect(cache.get("b", "3", "")).toBeUndefined();
    cache.forget();
    expect(cache.get("d", "w", "")).toBeUndefined();
  });
});
