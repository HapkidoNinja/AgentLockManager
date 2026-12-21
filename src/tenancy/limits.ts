// Limits the Worker applies before and after it asks the tenant registry (docs/issues/072, docs/design.md "Limits").
//
//   1. Per client address, before anything reads the registry: a flood of made-up tokens stops here.
//   2. Per tenant, after the registry (or the cache below) said which limits the tenant has.
//   3. A cache of positive registry answers, so a flood that gets past (1) does not become registry calls.
//
// (1) and (2) use Workers Rate Limiting bindings (wrangler.jsonc). Their counts are approximate and kept per
// Cloudflare location, so they are guards, not safety properties. The exact per-token and per-workspace limits
// stay in each workspace's Coordinator (src/core/limits.ts).
//
// No Cloudflare imports: unit tests run this in Node.

import type { Resolution } from "../core/tenancy";
import { errorFields } from "../ops/events";

/** The part of a Workers Rate Limiting binding used here. */
export interface RateLimitBinding {
  limit(options: { key: string; delta?: number }): Promise<{ success: boolean }>;
}

export interface LimitEnv {
  /** Per client address. Unset (a configuration without the binding): no such limit. */
  CLIENT_RATE_LIMIT?: RateLimitBinding;
  /** Per tenant. Its configured limit must be TENANT_RATE_UNITS per 60 seconds. */
  TENANT_RATE_LIMIT?: RateLimitBinding;
}

/**
 * The TENANT_RATE_LIMIT binding's `simple.limit` in wrangler.jsonc. A binding's limit is fixed at deploy time, but
 * each tenant has its own, so a request costs TENANT_RATE_UNITS / requestsPerMinute units instead of one.
 */
export const TENANT_RATE_UNITS = 600_000;

/** What a limited caller is told to wait. A hint: the binding does not say when its window ends. */
export const RETRY_AFTER_MS = 10_000;

/** How long a positive registry answer is reused: the most a change made elsewhere can lag in the Worker. */
export const RESOLVE_CACHE_MS = 5_000;

/**
 * The client a request is counted against: its address as Cloudflare reports it, which a client cannot set. An IPv6
 * client usually holds a whole /64, so that is counted as one. Requests without an address share one bucket.
 */
export function clientKey(request: Pick<Request, "headers">): string {
  const ip = (request.headers.get("cf-connecting-ip") ?? "").trim().toLowerCase();
  if (ip === "") return "ip:none";
  if (!ip.includes(":") || ip.includes(".")) return `ip:${ip}`;
  const [head, tail] = ip.split("::");
  const groups = head === "" ? [] : head.split(":");
  if (tail !== undefined) {
    const rest = tail === "" ? [] : tail.split(":");
    while (groups.length + rest.length < 8) groups.push("0");
    groups.push(...rest);
  }
  return `ip:${groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, "")).join(":")}/64`;
}

/** The units one request of a tenant with this limit costs. */
export function tenantCost(requestsPerMinute: number): number {
  return Math.max(1, Math.round(TENANT_RATE_UNITS / requestsPerMinute));
}

/** False when the binding says the key is over its limit. A binding that is missing or fails lets the request on: it is a guard. */
async function take(binding: RateLimitBinding | undefined, options: { key: string; delta?: number }): Promise<boolean> {
  if (!binding) return true;
  try {
    return (await binding.limit(options)).success;
  } catch (err) {
    console.error("rate limit binding failed; the request was let through", errorFields(err));
    return true;
  }
}

function refusal(body: Record<string, unknown>): Response {
  return new Response(JSON.stringify({ ...body, retryAfterMs: RETRY_AFTER_MS }), {
    status: 429,
    headers: { "content-type": "application/json", "retry-after": String(Math.ceil(RETRY_AFTER_MS / 1000)) },
  });
}

/** Charges the client's address. A Response is the refusal to send. */
export async function limitClient(env: LimitEnv, request: Pick<Request, "headers">): Promise<Response | undefined> {
  if (await take(env.CLIENT_RATE_LIMIT, { key: clientKey(request) })) return undefined;
  return refusal({ error: "rate_limited", scope: "client", message: "Too many requests from this address. Retry later." });
}

/** Charges the tenant. A Response is the refusal to send. */
export async function limitTenant(env: LimitEnv, tenant: string, requestsPerMinute: number): Promise<Response | undefined> {
  if (await take(env.TENANT_RATE_LIMIT, { key: `tenant:${tenant}`, delta: tenantCost(requestsPerMinute) })) return undefined;
  return refusal({ error: "tenant_limit", limit: "requestsPerMinute", scope: "tenant", message: "This tenant is over its requests per minute. Retry later." });
}

interface Entry {
  resolution: Resolution;
  expiresAt: number;
}

/**
 * Positive registry answers, in this isolate's memory, for at most RESOLVE_CACHE_MS from the moment the registry was
 * asked. Only an active tenant's existing workspace is kept, and for a tenant credential only if it is the
 * administrator's, so a refusal is never cached and a made-up credential never takes a place.
 */
export class ResolveCache {
  private readonly tenants = new Map<string, Map<string, Entry>>();

  constructor(
    private readonly now: () => number = () => Date.now(),
    /** Most tenants, and most entries per tenant, kept. The oldest go first. */
    private readonly max = 500,
  ) {}

  get(tenant: string, workspace: string, credentialHash: string): Resolution | undefined {
    const entries = this.tenants.get(tenant);
    const key = `${workspace}\u0000${credentialHash}`;
    const entry = entries?.get(key);
    if (!entry) return undefined;
    if (this.now() < entry.expiresAt) return entry.resolution;
    entries!.delete(key);
    return undefined;
  }

  /** `askedAt` is when the registry was asked, not when it answered, so the lag never exceeds RESOLVE_CACHE_MS. */
  put(tenant: string, workspace: string, credentialHash: string, resolution: Resolution, askedAt: number): void {
    if (resolution.tenant !== "active" || !resolution.workspace || (credentialHash !== "" && !resolution.admin)) return;
    let entries = this.tenants.get(tenant);
    if (!entries) this.tenants.set(tenant, (entries = new Map()));
    const key = `${workspace}\u0000${credentialHash}`;
    entries.delete(key);
    entries.set(key, { resolution, expiresAt: askedAt + RESOLVE_CACHE_MS });
    if (entries.size > this.max) entries.delete(entries.keys().next().value!);
    if (this.tenants.size > this.max) this.tenants.delete(this.tenants.keys().next().value!);
  }

  /** Drops a tenant's answers, after a change made through this isolate. Without a tenant, everything. */
  forget(tenant?: string): void {
    if (tenant === undefined) this.tenants.clear();
    else this.tenants.delete(tenant);
  }
}
