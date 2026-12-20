import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AlmClient, AlmError, AlmNetworkError, LeaseDeniedError, LeaseLostError, pathKey } from "../src/client/client";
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

describe("takeover", () => {
  it("sends the probe claim and a nonce", async () => {
    const m = mock(() => reply({ status: "denied", reason: "heartbeat_fresh" }));
    const result = await client(m).takeover({ leaseId: "L9", probeConfirmedFree: true });
    expect(result).toEqual({ status: "denied", reason: "heartbeat_fresh" });
    expect(m.calls[0].body).toEqual({ leaseId: "L9", probeConfirmedFree: true, nonce: "nonce-1" });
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
