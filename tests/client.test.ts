import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AlmClient, AlmError, AlmNetworkError, EscalationDeniedError, InvalidInputError, LeaseDeniedError, LeaseLostError, PayloadTooLargeError, RateLimitedError, pathKey } from "../src/client/client";
import type { Lease } from "../src/core/types";

// Unit tests for the client with a mocked fetch. The service's rules are tested elsewhere;
// here we check what the client sends, how it retries, and what withLease does around fn.

const realSetTimeout = setTimeout; // fake timers replace the global one inside tests

interface Call {
  method: string;
  path: string;
  headers: Record<string, string>;
  body: any;
}

function lease(over: Partial<Lease> = {}): Lease {
  return { id: "L1", key: "migrations", agentId: "a1", mode: "exclusive", rank: 10, fencingToken: 7, grantedAt: 0, heartbeatAt: 0, ttlMs: 30_000, ...over };
}

const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** A fetch mock that records calls and answers from a handler. */
function mock(handler: (call: Call, n: number) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fetchFn = async (input: string, init?: RequestInit) => {
    const url = new URL(input);
    const call: Call = {
      method: init?.method ?? "GET",
      path: url.pathname.replace("/v1/workspaces/ws/", "") + url.search,
      headers: init?.headers as Record<string, string>,
      body: init?.body ? JSON.parse(init.body as string) : undefined,
    };
    calls.push(call);
    return handler(call, calls.length);
  };
  return { calls, fetch: fetchFn };
}

function client(m: ReturnType<typeof mock>, extra: Partial<ConstructorParameters<typeof AlmClient>[0]> = {}) {
  let n = 0;
  return new AlmClient({
    baseUrl: "https://alm.test/",
    workspace: "ws",
    token: "alm_secret",
    fetch: m.fetch,
    newNonce: () => `nonce-${++n}`,
    sleep: async () => {},
    ...extra,
  });
}

describe("requests", () => {
  it("sends the bearer token and never an agent id", async () => {
    const m = mock(() => reply({ status: "granted", lease: lease() }));
    await client(m).claim("migrations", { ttlMs: 60_000, purpose: "migrate", mode: "shared" });
    expect(m.calls).toHaveLength(1);
    expect(m.calls[0]).toMatchObject({
      method: "POST",
      path: "claim",
      headers: { authorization: "Bearer alm_secret", "content-type": "application/json" },
      body: { key: "migrations", ttlMs: 60_000, purpose: "migrate", mode: "shared", nonce: "nonce-1" },
    });
    expect(m.calls[0].body).not.toHaveProperty("agentId");
  });

  it("sends no authorization header without a token, and no body on GET", async () => {
    const m = mock(() => reply({ resources: [], leases: [] }));
    await client(m, { token: undefined }).state();
    expect(m.calls[0].headers.authorization).toBeUndefined();
    expect(m.calls[0].body).toBeUndefined();
  });

  it("encodes the workspace and passes since to the ledger", async () => {
    let seen = "";
    const c = new AlmClient({ baseUrl: "https://alm.test", workspace: "my repo", fetch: async (u) => ((seen = u), reply([])) });
    await c.ledger(12);
    expect(seen).toBe("https://alm.test/v1/workspaces/my%20repo/ledger?since=12");
  });

  it("refuses '.' and '..' as a workspace or tenant, which would send the token to another route", () => {
    for (const dots of [".", ".."]) {
      expect(() => new AlmClient({ baseUrl: "https://alm.test", workspace: dots }), dots).toThrow(/workspace cannot be/);
      expect(() => new AlmClient({ baseUrl: "https://alm.test", workspace: "main", tenant: dots }), dots).toThrow(/tenant cannot be/);
    }
  });

  it("puts a tenant in the path (docs/issues/049), and leaves a workspace with no tenant where it always was", async () => {
    const seen: string[] = [];
    const fetch = async (u: string) => (seen.push(u), reply([]));
    await new AlmClient({ baseUrl: "https://alm.test/", workspace: "main", tenant: "acme", fetch }).ledger(3);
    await new AlmClient({ baseUrl: "https://alm.test", workspace: "main", tenant: "a b", fetch }).ledger();
    await new AlmClient({ baseUrl: "https://alm.test", workspace: "main", fetch }).ledger();
    expect(seen).toEqual([
      "https://alm.test/v1/tenants/acme/workspaces/main/ledger?since=3",
      "https://alm.test/v1/tenants/a%20b/workspaces/main/ledger?since=0",
      "https://alm.test/v1/workspaces/main/ledger?since=0",
    ]);
  });

  it("passes path: keys through unchanged, and pathKey only adds the prefix", async () => {
    const m = mock(() => reply({ status: "granted", lease: lease({ key: "path:src/api/" }) }));
    await client(m).claim(pathKey("src/api/"));
    await client(m).claim(pathKey("path:src/**/*.test.ts"));
    expect(m.calls.map((c) => c.body.key)).toEqual(["path:src/api/", "path:src/**/*.test.ts"]);
  });

  it("returns conflicts as results, not exceptions", async () => {
    const m = mock(() => reply({ status: "conflict", holders: [] }));
    expect(await client(m).claim("migrations")).toEqual({ status: "conflict", holders: [] });
  });

  it("throws AlmError with the service's code on an error status", async () => {
    const m = mock(() => reply({ error: "forbidden", message: "Agents only." }, 403));
    const err = await client(m).claim("x").catch((e) => e);
    expect(err).toBeInstanceOf(AlmError);
    expect(err).toMatchObject({ status: 403, code: "forbidden", message: "Agents only." });
    expect(m.calls).toHaveLength(1); // 4xx is final, not retried
  });

  it("handles a non-JSON error body", async () => {
    const m = mock(() => new Response("upstream exploded", { status: 500 }));
    await expect(client(m).heartbeat()).rejects.toMatchObject({ status: 500, code: "http_error" });
  });
});

describe("retries", () => {
  it("retries a network error with the same nonce", async () => {
    const m = mock((_c, n) => {
      if (n < 3) throw new TypeError("fetch failed");
      return reply({ status: "granted", lease: lease() });
    });
    const result = await client(m).claim("migrations");
    expect(result.status).toBe("granted");
    expect(m.calls.map((c) => c.body.nonce)).toEqual(["nonce-1", "nonce-1", "nonce-1"]);
  });

  it("retries 503 and gives up with the last status", async () => {
    const m = mock(() => reply({}, 503));
    const err = await client(m, { retries: 2 }).heartbeat().catch((e) => e);
    expect(err).toMatchObject({ status: 503 });
    expect(m.calls).toHaveLength(3);
  });

  it("throws AlmNetworkError when the network never comes back", async () => {
    const m = mock(() => {
      throw new TypeError("fetch failed");
    });
    const err = await client(m, { retries: 1 }).release("L1").catch((e) => e);
    expect(err).toBeInstanceOf(AlmNetworkError);
    expect(m.calls).toHaveLength(2);
  });

  it("backs off exponentially", async () => {
    const delays: number[] = [];
    const m = mock(() => reply({}, 502));
    await client(m, { retries: 3, retryDelayMs: 100, sleep: async (ms) => void delays.push(ms) }).state().catch(() => {});
    expect(delays).toEqual([100, 200, 400]);
  });

  it("does not retry once the caller aborted", async () => {
    const ac = new AbortController();
    const m = mock(() => {
      ac.abort();
      throw new DOMException("aborted", "AbortError");
    });
    await expect(client(m).claim("x", {}, ac.signal)).rejects.toThrow("aborted");
    expect(m.calls).toHaveLength(1);
  });
});

const limited = (retryAfterMs = 2500, extra: Record<string, string> = {}) =>
  new Response(JSON.stringify({ error: "rate_limited", scope: "token", retryAfterMs, message: "Too many requests" }), {
    status: 429,
    headers: { "content-type": "application/json", "retry-after": String(Math.ceil(retryAfterMs / 1000)), ...extra },
  });

describe("rate limits (429)", () => {
  it("waits for Retry-After and retries with the same nonce and body", async () => {
    const sleeps: number[] = [];
    const m = mock((_c, n) => (n < 3 ? limited(2500) : reply({ status: "granted", lease: lease() })));
    const res = await client(m, { sleep: async (ms) => void sleeps.push(ms) }).claim("migrations");
    expect(res.status).toBe("granted");
    expect(m.calls).toHaveLength(3);
    expect(sleeps).toEqual([2500, 2500]);
    expect(new Set(m.calls.map((c) => c.body.nonce))).toEqual(new Set(["nonce-1"]));
  });

  it("falls back to the Retry-After header when the body has no retryAfterMs", async () => {
    const sleeps: number[] = [];
    const m = mock((_c, n) => (n === 1 ? new Response("{}", { status: 429, headers: { "retry-after": "3" } }) : reply([])));
    await client(m, { sleep: async (ms) => void sleeps.push(ms) }).heartbeat();
    expect(sleeps).toEqual([3000]);
  });

  it("caps the wait", async () => {
    const sleeps: number[] = [];
    const m = mock((_c, n) => (n === 1 ? limited(600_000) : reply([])));
    await client(m, { maxRetryAfterMs: 5000, sleep: async (ms) => void sleeps.push(ms) }).heartbeat();
    expect(sleeps).toEqual([5000]);
  });

  it("gives up after rateLimitRetries and throws RateLimitedError with the service's hint", async () => {
    const m = mock(() => limited(1200));
    const err = await client(m, { rateLimitRetries: 2 }).claim("migrations").catch((e) => e);
    expect(err).toBeInstanceOf(RateLimitedError);
    expect(err).toBeInstanceOf(AlmError);
    expect(err).toMatchObject({ status: 429, code: "rate_limited", scope: "token", retryAfterMs: 1200 });
    expect(m.calls).toHaveLength(3);
  });

  it("stops waiting when the caller's signal aborts", async () => {
    const ac = new AbortController();
    const m = mock(() => limited(60_000));
    const sleep = (_ms: number, signal?: AbortSignal) =>
      new Promise<void>((_resolve, reject) => {
        signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
        ac.abort(new Error("stop"));
      });
    await expect(client(m, { sleep }).claim("migrations", {}, ac.signal)).rejects.toThrow("stop");
    expect(m.calls).toHaveLength(1);
  });

  it("does not use up the network-retry budget", async () => {
    let n = 0;
    const m = mock(() => (++n === 1 ? limited(10) : n === 2 ? reply({}, 503) : reply([])));
    await expect(client(m, { retries: 1 }).heartbeat()).resolves.toEqual([]);
  });
});

describe("invalid input and oversized bodies", () => {
  it("throws InvalidInputError with the field, and never retries", async () => {
    const m = mock(() => reply({ error: "invalid_input", field: "purpose", message: "purpose is too long" }, 400));
    const err = await client(m).claim("migrations", { purpose: "x" }).catch((e) => e);
    expect(err).toBeInstanceOf(InvalidInputError);
    expect(err).toMatchObject({ status: 400, code: "invalid_input", field: "purpose", message: "purpose is too long" });
    expect(m.calls).toHaveLength(1);
  });

  it("throws PayloadTooLargeError on 413, and never retries", async () => {
    const m = mock(() => reply({ error: "payload_too_large", field: "body", message: "too big" }, 413));
    const err = await client(m).defineResource({ key: "k", rank: 1 }).catch((e) => e);
    expect(err).toBeInstanceOf(PayloadTooLargeError);
    expect(err).toMatchObject({ status: 413, code: "payload_too_large" });
    expect(m.calls).toHaveLength(1);
  });

  it("leaves other 400s as plain AlmError", async () => {
    const m = mock(() => reply({ error: "bad_request", message: "nope" }, 400));
    const err = await client(m).heartbeat().catch((e) => e);
    expect(err).not.toBeInstanceOf(InvalidInputError);
    expect(err).toBeInstanceOf(AlmError);
  });
});

describe("takeover", () => {
  it("sends the probe claim and a nonce", async () => {
    const m = mock(() => reply({ status: "denied", reason: "heartbeat_fresh" }));
    const result = await client(m).takeover({ leaseId: "L9", probeConfirmedFree: true });
    expect(result).toEqual({ status: "denied", reason: "heartbeat_fresh" });
    expect(m.calls[0].body).toEqual({ leaseId: "L9", probeConfirmedFree: true, nonce: "nonce-1" });
  });
});

describe("reachability (docs/issues/019)", () => {
  it("reads every agent, or one by id, with a GET and no body", async () => {
    const view = { serverTime: 1, quietAfterMs: 90_000, darkAfterMs: 180_000, agents: [] };
    const m = mock(() => reply(view));
    await expect(client(m).reachability()).resolves.toEqual(view);
    await client(m).reachability("agent/1");
    expect(m.calls.map((c) => [c.method, c.path, c.body])).toEqual([["GET", "reachability", undefined], ["GET", "reachability?agentId=agent%2F1", undefined]]);
    expect(m.calls[0].headers.authorization).toBe("Bearer alm_secret");
  });
});

describe("signing off (docs/issues/148)", () => {
  it("posts the leases to release, or none, and returns the outcome as it is", async () => {
    const holding = { status: "holding", leases: [lease()] };
    const m = mock((_c, n) => (n === 1 ? reply(holding) : reply({ status: "signed_off", signedOffAt: 5, released: [lease()] })));
    await expect(client(m).signOff()).resolves.toEqual(holding);
    await expect(client(m).signOff({ releaseLeaseIds: ["L1"] })).resolves.toMatchObject({ status: "signed_off", signedOffAt: 5 });
    expect(m.calls.map((c) => [c.method, c.path, c.body])).toEqual([["POST", "sign-off", {}], ["POST", "sign-off", { releaseLeaseIds: ["L1"] }]]);
  });
});

describe("refused writes (docs/issues/130)", () => {
  const receipt = { id: "r1", reportedAt: 5, finding: "superseded", confidence: "verified" };

  it("reports with a nonce that a retry repeats", async () => {
    const m = mock((_c, n) => (n === 1 ? reply({}, 503) : reply(receipt)));
    await expect(client(m).reportRefusedWrite({ key: "migrations", fencingToken: 41, reason: "stale_token" })).resolves.toEqual(receipt);
    expect(m.calls.map((c) => [c.method, c.path, c.body])).toEqual(Array(2).fill(["POST", "write-refused", { key: "migrations", fencingToken: 41, reason: "stale_token", nonce: "nonce-1" }]));
    await client(m).reportRefusedWrite({ key: "migrations", fencingToken: null, reason: "missing_token", attemptedBy: "a1", nonce: "mine" });
    expect(m.calls[2].body).toEqual({ key: "migrations", fencingToken: null, reason: "missing_token", attemptedBy: "a1", nonce: "mine" });
  });

  it("reads the reports, a page at a time", async () => {
    const m = mock(() => reply({ reports: [] }));
    await client(m).refusedWrites();
    await client(m).refusedWrites({ limit: 10, before: 7 });
    expect(m.calls.map((c) => [c.method, c.path])).toEqual([["GET", "write-refused"], ["GET", "write-refused?limit=10&before=7"]]);
  });
});

describe("fence", () => {
  const valid = { key: "path:src/api/user.ts", fencingToken: 7, valid: true, lease: { id: "L1", key: "path:src/api/", agentId: "a1", mode: "exclusive", fencingToken: 7 } };

  it("posts the key and token with the bearer token, and no nonce or agent id", async () => {
    const m = mock(() => reply(valid));
    await expect(client(m).fence("path:src/api/user.ts", 7)).resolves.toEqual(valid);
    expect(m.calls).toHaveLength(1);
    expect(m.calls[0]).toMatchObject({ method: "POST", path: "fence", headers: { authorization: "Bearer alm_secret", "content-type": "application/json" } });
    expect(m.calls[0].body).toEqual({ key: "path:src/api/user.ts", fencingToken: 7 });
  });

  it.each([
    { key: "migrations", fencingToken: 3, valid: false, problem: "superseded", currentToken: 5 },
    { key: "migrations", fencingToken: 3, valid: false, problem: "not_held" },
    { key: "path:src/", fencingToken: 7, valid: false, problem: "not_covering", lease: valid.lease, currentToken: 9 },
  ])("returns a $problem refusal as a result, not an exception", async (refusal) => {
    const m = mock(() => reply(refusal));
    await expect(client(m).fence(refusal.key, refusal.fencingToken)).resolves.toEqual(refusal);
  });

  it("retries a network error and a 503 with the same body", async () => {
    const m = mock((_c, n) => {
      if (n === 1) throw new TypeError("fetch failed");
      return n === 2 ? reply({}, 503) : reply(valid);
    });
    await expect(client(m).fence("path:src/api/user.ts", 7)).resolves.toEqual(valid);
    expect(m.calls).toHaveLength(3);
    expect(new Set(m.calls.map((c) => JSON.stringify(c.body))).size).toBe(1);
  });

  it("waits out a 429 and retries, then gives up with RateLimitedError", async () => {
    const waits: number[] = [];
    let n = 0;
    const m = mock(() => (++n === 1 ? reply({ error: "rate_limited", scope: "token", retryAfterMs: 40 }, 429) : reply(valid)));
    await expect(client(m, { sleep: async (ms) => void waits.push(ms) }).fence("k", 1)).resolves.toEqual(valid);
    expect(waits).toEqual([40]);

    const always = mock(() => reply({ error: "rate_limited", scope: "token", retryAfterMs: 40 }, 429));
    await expect(client(always, { rateLimitRetries: 1 }).fence("k", 1)).rejects.toBeInstanceOf(RateLimitedError);
    expect(always.calls).toHaveLength(2);
  });

  it("throws InvalidInputError on 400 and PayloadTooLargeError on 413, without retrying", async () => {
    const bad = mock(() => reply({ error: "invalid_input", field: "fencingToken", message: "fencingToken must be an integer." }, 400));
    await expect(client(bad).fence("k", 1.5)).rejects.toMatchObject({ name: "InvalidInputError", field: "fencingToken" });
    expect(bad.calls).toHaveLength(1);
    const big = mock(() => reply({ error: "payload_too_large", message: "too big" }, 413));
    await expect(client(big).fence("k", 1)).rejects.toBeInstanceOf(PayloadTooLargeError);
    expect(big.calls).toHaveLength(1);
  });
});

describe("withLease", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  /** A service stub: grants one lease, heartbeats list it unless `drop` is set. */
  function service(opts: { ttlMs?: number; drop?: () => boolean; claim?: (n: number) => unknown } = {}) {
    let claims = 0;
    const m = mock(({ path }) => {
      if (path === "claim") return reply(opts.claim ? opts.claim(++claims) : { status: "granted", lease: lease({ ttlMs: opts.ttlMs ?? 30_000 }) });
      if (path === "heartbeat") return reply(opts.drop?.() ? [] : [lease()]);
      if (path === "release") return reply({ released: true });
      return reply({ error: "not_found" }, 404);
    });
    return m;
  }
  const paths = (m: ReturnType<typeof mock>) => m.calls.map((c) => c.path);

  it("claims, runs fn with the fencing token, then releases", async () => {
    const m = service();
    const seen: number[] = [];
    const result = await client(m).withLease("migrations", ({ fencingToken, lease: l }) => {
      seen.push(fencingToken, l.fencingToken);
      return "done";
    });
    expect(result).toBe("done");
    expect(seen).toEqual([7, 7]);
    expect(paths(m)).toEqual(["claim", "release"]);
    expect(m.calls[1].body).toEqual({ leaseId: "L1" });
  });

  it("heartbeats in the background, a third of the TTL apart", async () => {
    const m = service({ ttlMs: 30_000 });
    await client(m).withLease("migrations", async () => {
      await vi.advanceTimersByTimeAsync(35_000);
    });
    expect(paths(m)).toEqual(["claim", "heartbeat", "heartbeat", "heartbeat", "release"]); // at 10 s, 20 s, 30 s
  });

  it("caps the heartbeat interval at 60 s and honours an override", async () => {
    const long = service({ ttlMs: 3_600_000 });
    await client(long).withLease("k", () => vi.advanceTimersByTimeAsync(61_000));
    expect(paths(long).filter((p) => p === "heartbeat")).toHaveLength(1);

    const fast = service();
    await client(fast).withLease("k", () => vi.advanceTimersByTimeAsync(1_050), { heartbeatIntervalMs: 500 });
    expect(paths(fast).filter((p) => p === "heartbeat")).toHaveLength(2);
  });

  it("stops heartbeating after fn returns", async () => {
    const m = service();
    await client(m).withLease("k", () => {});
    const n = m.calls.length;
    await vi.advanceTimersByTimeAsync(120_000);
    expect(m.calls).toHaveLength(n);
  });

  it("releases and rethrows when fn throws", async () => {
    const m = service();
    await expect(
      client(m).withLease("k", () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(paths(m)).toEqual(["claim", "release"]);
  });

  it("does not let a failed release hide fn's error, but reports it after success", async () => {
    const failing = mock(({ path }) => (path === "claim" ? reply({ status: "granted", lease: lease() }) : reply({ error: "boom" }, 400)));
    await expect(client(failing).withLease("k", () => Promise.reject(new Error("fn failed")))).rejects.toThrow("fn failed");
    await expect(client(failing).withLease("k", () => "ok")).rejects.toBeInstanceOf(AlmError);
  });

  it("throws LeaseDeniedError on a conflict by default, without running fn", async () => {
    const m = service({ claim: () => ({ status: "conflict", holders: [{ agentId: "a2", key: "migrations", mode: "exclusive", heartbeatAt: 1 }] }) });
    const fn = vi.fn();
    const err = await client(m).withLease("migrations", fn).catch((e) => e);
    expect(err).toBeInstanceOf(LeaseDeniedError);
    expect(err.result.status).toBe("conflict");
    expect(fn).not.toHaveBeenCalled();
    expect(paths(m)).toEqual(["claim"]);
  });

  it("throws LeaseDeniedError on a rank violation even when waiting", async () => {
    const m = service({ claim: () => ({ status: "rank_violation", requested: { key: "a", rank: 1 }, highestHeld: { key: "b", rank: 2 } }) });
    await expect(client(m).withLease("a", () => {}, { waitMs: 60_000 })).rejects.toBeInstanceOf(LeaseDeniedError);
    expect(paths(m)).toEqual(["claim"]);
  });

  it("waits through a conflict with a fresh nonce per attempt", async () => {
    const m = service({
      claim: (n) => (n < 3 ? { status: "conflict", holders: [] } : { status: "granted", lease: lease() }),
    });
    const sleeps: number[] = [];
    const c = client(m, { sleep: async (ms) => void sleeps.push(ms) });
    await c.withLease("migrations", () => {}, { waitMs: 60_000, pollMs: 1000 });
    expect(m.calls.filter((x) => x.path === "claim").map((x) => x.body.nonce)).toEqual(["nonce-1", "nonce-2", "nonce-3"]);
    expect(sleeps).toEqual([1000, 1000]);
  });

  it("gives up waiting when the time is up", async () => {
    const m = service({ claim: () => ({ status: "conflict", holders: [] }) });
    let now = 0;
    const c = client(m, {
      sleep: async (ms) => {
        now += ms;
        vi.setSystemTime(now);
      },
    });
    vi.setSystemTime(0);
    await expect(c.withLease("k", () => {}, { waitMs: 2500, pollMs: 1000 })).rejects.toBeInstanceOf(LeaseDeniedError);
    expect(m.calls.filter((x) => x.path === "claim")).toHaveLength(3);
  });

  it("aborts fn's signal and throws LeaseLostError when the service stops listing the lease", async () => {
    const m = service({ drop: () => true });
    let aborted = false;
    const err = await client(m)
      .withLease("migrations", async ({ signal, assertHeld }) => {
        signal.addEventListener("abort", () => (aborted = true));
        await vi.advanceTimersByTimeAsync(11_000);
        expect(() => assertHeld()).toThrow(LeaseLostError);
        return "finished anyway";
      })
      .catch((e) => e);
    expect(aborted).toBe(true);
    expect(err).toBeInstanceOf(LeaseLostError);
    expect(err).toMatchObject({ lease: { fencingToken: 7 } });
    expect(paths(m).at(-1)).toBe("release"); // still released (a no-op if already gone)
  });

  it("treats a refused heartbeat (revoked token) as lost at once", async () => {
    const m = mock(({ path }) => {
      if (path === "claim") return reply({ status: "granted", lease: lease() });
      if (path === "heartbeat") return reply({ error: "unauthorized" }, 401);
      return reply({ released: false });
    });
    const errors: unknown[] = [];
    const err = await client(m)
      .withLease("k", () => vi.advanceTimersByTimeAsync(11_000), { onHeartbeatError: (e) => errors.push(e) })
      .catch((e) => e);
    expect(err).toBeInstanceOf(LeaseLostError);
    expect(err.reason).toContain("unauthorized");
    expect(errors).toHaveLength(1);
  });

  it("tolerates heartbeat network errors until the TTL could have run out", async () => {
    const m = mock(({ path }) => {
      if (path === "claim") return reply({ status: "granted", lease: lease({ ttlMs: 30_000 }) });
      if (path === "heartbeat") throw new TypeError("offline");
      return reply({ released: true });
    });
    let lostAt: number | undefined;
    const start = Date.now();
    const err = await client(m, { retries: 0 })
      .withLease("k", async ({ signal }) => {
        signal.addEventListener("abort", () => (lostAt = Date.now() - start));
        await vi.advanceTimersByTimeAsync(25_000);
        expect(signal.aborted).toBe(false); // still inside the TTL
        await vi.advanceTimersByTimeAsync(10_000);
      })
      .catch((e) => e);
    expect(err).toBeInstanceOf(LeaseLostError);
    expect(lostAt).toBeGreaterThanOrEqual(30_000);
  });

  it("does not treat a 429 on heartbeat as a lost lease while inside the TTL", async () => {
    let beats = 0;
    const m = mock(({ path }) => {
      if (path === "claim") return reply({ status: "granted", lease: lease({ ttlMs: 30_000 }) });
      if (path === "heartbeat") return ++beats <= 2 ? limited(1000) : reply([lease()]);
      return reply({ released: true });
    });
    const errors: unknown[] = [];
    await expect(
      client(m, { rateLimitRetries: 0 }).withLease(
        "k",
        async ({ signal }) => {
          await vi.advanceTimersByTimeAsync(25_000); // two limited beats, then a good one
          expect(signal.aborted).toBe(false);
          return "kept";
        },
        { onHeartbeatError: (e) => errors.push(e) },
      ),
    ).resolves.toBe("kept");
    expect(errors.length).toBeGreaterThanOrEqual(1);
    expect(errors[0]).toBeInstanceOf(RateLimitedError);
  });

  it("still gives up when 429s outlast the TTL", async () => {
    const m = mock(({ path }) => {
      if (path === "claim") return reply({ status: "granted", lease: lease({ ttlMs: 30_000 }) });
      if (path === "heartbeat") return limited(1000);
      return reply({ released: true });
    });
    const err = await client(m, { rateLimitRetries: 0 })
      .withLease("k", () => vi.advanceTimersByTimeAsync(40_000))
      .catch((e) => e);
    expect(err).toBeInstanceOf(LeaseLostError);
    expect(err.reason).toContain("longer than the lease TTL");
  });

  it("retries a rate-limited claim inside withLease with the same nonce", async () => {
    let claims = 0;
    const m = mock(({ path }) => {
      if (path === "claim") return ++claims === 1 ? limited(10) : reply({ status: "granted", lease: lease() });
      return path === "heartbeat" ? reply([lease()]) : reply({ released: true });
    });
    await client(m).withLease("k", () => "ok");
    const claimCalls = m.calls.filter((c) => c.path === "claim");
    expect(claimCalls).toHaveLength(2);
    expect(claimCalls[0].body.nonce).toBe(claimCalls[1].body.nonce);
  });

  it("recovers from a transient heartbeat failure", async () => {
    let beats = 0;
    const m = mock(({ path }) => {
      if (path === "claim") return reply({ status: "granted", lease: lease() });
      if (path === "heartbeat") {
        if (++beats === 1) throw new TypeError("blip");
        return reply([lease()]);
      }
      return reply({ released: true });
    });
    await expect(
      client(m, { retries: 0 }).withLease("k", async () => {
        await vi.advanceTimersByTimeAsync(45_000);
        return "survived";
      }),
    ).resolves.toBe("survived");
  });

  it("aborts fn's signal when the caller's signal aborts, and still releases", async () => {
    const m = service();
    const ac = new AbortController();
    const err = await client(m)
      .withLease(
        "k",
        async ({ signal }) => {
          ac.abort();
          expect(signal.aborted).toBe(true);
        },
        { signal: ac.signal },
      )
      .catch((e) => e);
    expect(err).toBeInstanceOf(LeaseLostError);
    expect(paths(m).at(-1)).toBe("release");
  });

  it("does not release before an in-flight heartbeat has settled", async () => {
    let finishBeat!: () => void;
    const order: string[] = [];
    let releasedEarly = true;
    const m = mock(async ({ path }) => {
      order.push(path);
      if (path === "claim") return reply({ status: "granted", lease: lease() });
      if (path === "heartbeat") {
        await new Promise<void>((r) => (finishBeat = r));
        return reply([lease()]);
      }
      return reply({ released: true });
    });
    await client(m).withLease("k", async () => {
      await vi.advanceTimersByTimeAsync(10_000); // a heartbeat is now in flight
      expect(order).toEqual(["claim", "heartbeat"]);
      // fn returns now. After a real delay, check that no release has gone out, then finish the heartbeat.
      realSetTimeout(() => {
        releasedEarly = order.includes("release");
        finishBeat();
      }, 30);
    });
    expect(releasedEarly).toBe(false);
    expect(order).toEqual(["claim", "heartbeat", "release"]);
  });
});

describe("escalation (docs/issues/017)", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const esc = (over: Partial<Lease> = {}): Lease =>
    lease({ id: "E1", key: "alm:escalation", rank: Number.MIN_SAFE_INTEGER, fencingToken: 0, ttlMs: 300_000, purpose: "drop tables", escalation: { state: "pending", requestedAt: 0 }, ...over });
  const active = esc({ fencingToken: 99, escalation: { state: "active", requestedAt: 0 } });
  const pending = { status: "pending", lease: esc(), waitingOn: [{ agentId: "a2", key: "migrations", mode: "exclusive", heartbeatAt: 0 }] };
  /** Sleeping moves the fake clock, so the client's heartbeat schedule sees time pass. */
  const ticking = { sleep: async (ms: number) => void vi.advanceTimersByTime(ms) };

  it("escalate sends the reason, options and a nonce, and returns refusals as results", async () => {
    const m = mock(() => reply({ status: "escalation_conflict", escalation: active }));
    const r = await client(m).escalate("drop tables", { ttlMs: 120_000 });
    expect(r.status).toBe("escalation_conflict");
    expect(m.calls[0]).toMatchObject({ method: "POST", path: "escalate", body: { reason: "drop tables", ttlMs: 120_000, nonce: "nonce-1" } });
    expect(m.calls[0].body).not.toHaveProperty("agentId");
  });

  it("withEscalation waits while pending, heartbeating, then runs fn with the active token and releases", async () => {
    let asks = 0;
    const m = mock(({ path }) => {
      if (path === "escalate") return reply(++asks < 60 ? pending : { status: "granted", lease: active });
      if (path === "heartbeat") return reply([esc()]);
      return reply({ released: true });
    });
    const seen: number[] = [];
    const out = await client(m, ticking).withEscalation("drop tables", ({ fencingToken }) => (seen.push(fencingToken), "ok"), { waitMs: 600_000, pollMs: 2000 });
    expect(out).toBe("ok");
    expect(seen).toEqual([99]);
    const p = m.calls.map((c) => c.path);
    expect(p.filter((x) => x === "escalate")).toHaveLength(60);
    // 59 polls 2 s apart is about two minutes: a heartbeat every third of the 5-minute TTL (100 s).
    expect(p.filter((x) => x === "heartbeat")).toHaveLength(1);
    expect(p.at(-1)).toBe("release");
    expect(m.calls.at(-1)?.body).toEqual({ leaseId: "E1" });
    // Each attempt has its own nonce: a pending answer is stored under the nonce.
    expect(new Set(m.calls.filter((c) => c.path === "escalate").map((c) => c.body.nonce)).size).toBe(60);
  });

  it("gives up after waitMs, releases the pending escalation and throws EscalationDeniedError", async () => {
    const m = mock(({ path }) => (path === "escalate" ? reply(pending) : path === "heartbeat" ? reply([esc()]) : reply({ released: true })));
    let ran = false;
    const err = await client(m, ticking)
      .withEscalation("drop tables", () => void (ran = true), { waitMs: 10_000, pollMs: 2000 })
      .catch((e) => e);
    expect(err).toBeInstanceOf(EscalationDeniedError);
    expect(err.result.status).toBe("pending");
    expect(ran).toBe(false);
    expect(m.calls.at(-1)).toMatchObject({ path: "release", body: { leaseId: "E1" } });
  });

  it("does not wait on a rank violation, and releases nothing it does not hold", async () => {
    const m = mock(() => reply({ status: "rank_violation", requested: { key: "alm:escalation", rank: 0 }, highestHeld: { key: "migrations", rank: 10 } }));
    const err = await client(m).withEscalation("x", () => 1, { waitMs: 60_000 }).catch((e) => e);
    expect(err).toBeInstanceOf(EscalationDeniedError);
    expect(m.calls.map((c) => c.path)).toEqual(["escalate"]);
  });

  it("releases a pending escalation when the caller aborts while waiting", async () => {
    const ac = new AbortController();
    let asks = 0;
    const m = mock(({ path }) => {
      if (path === "escalate" && ++asks === 3) ac.abort(new Error("stop"));
      return path === "escalate" ? reply(pending) : reply({ released: true });
    });
    const sleep = async (ms: number, signal?: AbortSignal) => {
      if (signal?.aborted) throw signal.reason;
      vi.advanceTimersByTime(ms);
    };
    const err = await client(m, { sleep }).withEscalation("x", () => 1, { waitMs: 600_000, signal: ac.signal }).catch((e) => e);
    expect(err.message).toBe("stop");
    expect(m.calls.at(-1)).toMatchObject({ path: "release", body: { leaseId: "E1" } });
  });
});

describe("batch claims and the key order (docs/issues/096)", () => {
  it("claimBatch posts every key once with one nonce, and returns a refusal as a result", async () => {
    const refused = { status: "conflict", holders: [{ agentId: "west", key: "path:docs/design.md", mode: "exclusive", heartbeatAt: 1 }], failedKey: "path:docs/design.md", order: ["path:docs/design.md", "path:README.md"] };
    const m = mock((_c, n) => (n < 2 ? Promise.reject(new TypeError("fetch failed")) : reply(refused)));
    const result = await client(m).claimBatch(["path:README.md", "path:docs/design.md"], { ttlMs: 60_000, purpose: "batch" });
    expect(result).toEqual(refused);
    expect(m.calls).toHaveLength(2);
    for (const c of m.calls) {
      expect(c).toMatchObject({ method: "POST", path: "claim/batch", body: { keys: ["path:README.md", "path:docs/design.md"], ttlMs: 60_000, purpose: "batch", nonce: "nonce-1" } });
      expect(c.body).not.toHaveProperty("agentId");
    }
  });

  it("claimBatch passes a caller's nonce through", async () => {
    const m = mock(() => reply({ status: "granted", leases: [lease()] }));
    expect(await client(m).claimBatch(["migrations"], { nonce: "mine" })).toEqual({ status: "granted", leases: [lease()] });
    expect(m.calls[0].body.nonce).toBe("mine");
  });

  it("sortKeys asks the service for its order (no ordering rules in the client)", async () => {
    const order = { order: [{ key: "path:docs/design.md", rank: 0 }, { key: "path:README.md", rank: 0 }], invalid: [] };
    const m = mock(() => reply(order));
    expect(await client(m).sortKeys(["path:README.md", "path:docs/design.md"])).toEqual(order);
    expect(m.calls[0]).toMatchObject({ method: "POST", path: "sort", body: { keys: ["path:README.md", "path:docs/design.md"] } });
    expect(m.calls[0].body).not.toHaveProperty("nonce");
  });
});
