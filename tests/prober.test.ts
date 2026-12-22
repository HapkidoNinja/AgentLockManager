import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PROBE_HEADERS } from "../src/core/probe-protocol";
import type { ProbeSpec } from "../src/core/probes";
import type { Lease } from "../src/core/types";
import { callProbe, runProbes, type ProberOptions } from "../src/do/prober";
import { FakeProbe } from "./probe-fake";

// Calling probe webhooks (src/do/prober.ts, docs/issues/016) against a fake probe endpoint.

const SECRET = "almprobe_unit-secret";
const lease: Lease = { id: "L1", key: "db:schema", agentId: "holder-1", mode: "exclusive", rank: 20, fencingToken: 7, grantedAt: 1, heartbeatAt: 1000, ttlMs: 900_000 };
const spec = (over: Partial<ProbeSpec> = {}): ProbeSpec => ({ prefix: "db:", url: "https://probe.example.com/check", timeoutMs: 500, retries: 1, definedAt: 0, ...over });

let fake: FakeProbe;
let options: ProberOptions;
let warn: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  fake = new FakeProbe(SECRET);
  let ids = 0;
  options = { allowLocal: false, fetch: fake.fetch, newId: () => `probe-${++ids}`, sleep: async () => {} };
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => warn.mockRestore());

const call = (s = spec()) => callProbe(s, SECRET, { lease, taker: "taker-2" }, options);

describe("calling a probe", () => {
  it("sends a signed POST describing the takeover, without following redirects, and reads a free answer", async () => {
    fake.note = "nothing running";
    const check = await call();
    expect(check).toMatchObject({ prefix: "db:", host: "probe.example.com", verdict: "free", attempts: 1, status: 200, note: "nothing running" });
    expect(check.latencyMs).toBeGreaterThanOrEqual(0);
    const [req] = fake.seen;
    expect(req.method).toBe("POST");
    expect(req.redirect).toBe("manual");
    expect(req.signatureValid).toBe(true);
    expect(req.headers[PROBE_HEADERS.id]).toBe("probe-1");
    expect(req.headers["content-type"]).toBe("application/json");
    expect(req.body).toEqual({
      version: 1,
      probeId: "probe-1",
      prefix: "db:",
      key: "db:schema",
      leaseId: "L1",
      holder: "holder-1",
      taker: "taker-2",
      fencingToken: 7,
      heartbeatAt: 1000,
      requestedAt: Number(req.headers[PROBE_HEADERS.timestamp]),
    });
  });

  it("reads a busy answer", async () => {
    fake.mode = "busy";
    expect(await call()).toMatchObject({ verdict: "busy", attempts: 1 });
  });

  it("gives up after the timeout on every attempt, retrying the configured number of times", async () => {
    fake.mode = "hang";
    const check = await call(spec({ retries: 1 }));
    expect(check).toMatchObject({ verdict: "error", error: "timeout", attempts: 2 });
    expect(fake.seen).toHaveLength(2);
    expect(fake.seen[1].body.probeId).toBe(fake.seen[0].body.probeId); // a retry is the same request
  });

  it("times out on an answer whose body never finishes", async () => {
    fake.mode = "stall-body";
    expect(await call(spec({ retries: 0 }))).toMatchObject({ verdict: "error", error: "timeout", attempts: 1 });
  });

  it("retries a timeout and takes a later answer", async () => {
    fake.modes = ["hang", "busy"];
    expect(await call(spec({ retries: 2 }))).toMatchObject({ verdict: "busy", attempts: 2 });
  });

  it("retries 5xx, 429 and network errors, but not other statuses", async () => {
    fake.modes = [{ status: 503 }, { status: 429 }, "free"];
    expect(await call(spec({ retries: 2 }))).toMatchObject({ verdict: "free", attempts: 3 });

    fake = new FakeProbe(SECRET);
    options.fetch = fake.fetch;
    fake.mode = { status: 500 };
    expect(await call(spec({ retries: 2 }))).toMatchObject({ verdict: "error", error: "http_status", status: 500, attempts: 3 });

    fake = new FakeProbe(SECRET);
    options.fetch = fake.fetch;
    fake.mode = { status: 404 };
    expect(await call(spec({ retries: 2 }))).toMatchObject({ verdict: "error", error: "http_status", status: 404, attempts: 1 });

    fake = new FakeProbe(SECRET);
    options.fetch = fake.fetch;
    fake.mode = "network";
    expect(await call(spec({ retries: 1 }))).toMatchObject({ verdict: "error", error: "network", attempts: 2 });
  });

  it("refuses an answer signed with another secret, for another probeId, too large, or a redirect", async () => {
    for (const [mode, error] of [["bad-signature", "bad_signature"], ["wrong-id", "bad_response"], ["huge", "too_large"], ["redirect", "redirect"]] as const) {
      fake = new FakeProbe(SECRET);
      options.fetch = fake.fetch;
      fake.mode = mode;
      expect(await call(spec({ retries: 2 })), mode).toMatchObject({ verdict: "error", error, attempts: 1 });
    }
  });

  it("is refused by a probe that checks signatures when the service signs with a stale secret", async () => {
    // The probe was given a rotated secret the service does not have (or the reverse): it answers 401.
    const check = await callProbe(spec(), "almprobe_old-secret", { lease, taker: "taker-2" }, options);
    expect(fake.seen[0].signatureValid).toBe(false);
    expect(check).toMatchObject({ verdict: "error", error: "http_status", status: 401, attempts: 1 });
  });

  it("does not call a URL the rules refuse, or call anything without a secret", async () => {
    expect(await call(spec({ url: "https://169.254.169.254/latest" }))).toMatchObject({ verdict: "error", error: "blocked_url", attempts: 0 });
    expect(await call(spec({ url: "http://localhost:8788/probe" }))).toMatchObject({ verdict: "error", error: "blocked_url" });
    expect(await callProbe(spec(), undefined, { lease, taker: "t" }, options)).toMatchObject({ verdict: "error", error: "no_secret", attempts: 0 });
    expect(fake.seen).toHaveLength(0);
  });

  it("never logs the secret or a signature", async () => {
    fake.mode = "bad-signature";
    await call();
    fake.mode = { status: 500 };
    await call();
    const logged = JSON.stringify(warn.mock.calls);
    expect(logged).toContain(lease.id);
    // Ids only: the prefix is a resource key and the host is the customer's (docs/issues/079).
    expect(logged).not.toMatch(/probe\.example\.com|"db:/);
    expect(logged).not.toContain(SECRET);
    expect(logged).not.toMatch(/sha256=/);
  });
});

describe("running every probe for a takeover", () => {
  it("calls them in parallel and pairs each outcome with the spec it called", async () => {
    const a = spec({ prefix: "db:" });
    const b = spec({ prefix: "db:schema", url: "https://probe.example.com/other" });
    const outcomes = await runProbes([a, b], SECRET, { lease, taker: "t" }, options);
    expect(outcomes.map((o) => [o.spec.prefix, o.spec.url, o.check.verdict])).toEqual([
      ["db:", a.url, "free"],
      ["db:schema", b.url, "free"],
    ]);
    expect(fake.seen.map((s) => s.body.prefix).sort()).toEqual(["db:", "db:schema"]);
  });
});
