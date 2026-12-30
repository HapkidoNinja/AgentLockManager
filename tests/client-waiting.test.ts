import { describe, expect, it, vi } from "vitest";
import { runCli, type CliIo } from "../src/client/cli";
import { AlmClient, LeaseDeniedError } from "../src/client/client";
import type { Lease, WaitReply } from "../src/core/types";

// Waiting from the client and the CLI (docs/issues/145), against a stand-in for the service: what is sent, when a wait
// is withdrawn, and what a failed withdrawal may not change. tests/runtime/client-waiting.test.ts runs the same client
// against the real Worker.

const lease: Lease = { id: "L1", key: "migrations", agentId: "a1", mode: "exclusive", rank: 10, fencingToken: 42, grantedAt: 0, heartbeatAt: 0, ttlMs: 600_000 };
const holders = [{ agentId: "a2", key: "migrations", mode: "exclusive", heartbeatAt: 1 }];
const WAIT: WaitReply = { id: "W1", since: 1, lapsesAt: 420_001 };

const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

interface Seen {
  path: string;
  body: any;
}

interface Service {
  /** The answer to the n-th claim, from 1. Default: a conflict that carries the wait. */
  claim?: (n: number, init: RequestInit) => Response | Promise<Response>;
  withdraw?: (init: RequestInit) => Response | Promise<Response>;
}

/** `null`: the reply of a service without waits, or to a claim that declared none. */
const conflict = (wait: WaitReply | null = WAIT) => reply({ status: "conflict", holders, ...(wait ? { wait } : {}) });
const granted = (alreadyHeld: string[] | undefined = []) => reply({ status: "granted", lease, alreadyHeld });
/** A request that is never answered. As with fetch, it ends only when its signal aborts. */
const hang = (init: RequestInit) => new Promise<Response>((_, reject) => init.signal?.addEventListener("abort", () => reject(init.signal!.reason), { once: true }));

function service(s: Service = {}) {
  const requests: Seen[] = [];
  let claims = 0;
  const fetch = async (input: string, init: RequestInit = {}) => {
    init.signal?.throwIfAborted(); // as fetch does: nothing is sent
    const path = new URL(input).pathname.replace("/v1/workspaces/ws/", "");
    requests.push({ path, body: init.body ? JSON.parse(init.body as string) : undefined });
    if (path === "claim" || path === "claim/batch") return s.claim ? s.claim(++claims, init) : conflict();
    if (path === "wait/withdraw") return s.withdraw ? s.withdraw(init) : reply({ withdrawn: true });
    if (path === "release") return reply({ released: true });
    return reply([lease]);
  };
  const paths = () => requests.map((r) => r.path);
  const sent = (path: string) => requests.filter((r) => r.path === path).map((r) => r.body);
  return { fetch, requests, paths, sent };
}

function client(svc: ReturnType<typeof service>, sleep: (ms: number, signal?: AbortSignal) => Promise<void> = async () => {}) {
  let n = 0;
  return new AlmClient({ baseUrl: "https://alm.test", workspace: "ws", token: "alm_tok", fetch: svc.fetch, sleep, retries: 0, newNonce: () => `nonce-${++n}` });
}

function cli(svc: ReturnType<typeof service>, sleep: CliIo["sleep"] = async () => {}) {
  const out: string[] = [];
  const err: string[] = [];
  const ran: string[] = [];
  const io: CliIo = {
    env: { ALM_URL: "https://alm.test", ALM_WORKSPACE: "ws", ALM_TOKEN: "alm_tok" },
    stdout: (t) => void out.push(t),
    stderr: (t) => void err.push(t),
    sleep,
    fetch: svc.fetch,
    runCommand: async (command) => (ran.push(command), 0),
  };
  return { io, ran, stdout: () => out.join(""), stderr: () => err.join("") };
}

/** Time passes only as the client sleeps, so that "time up" is exact. */
async function onAClock<T>(run: (sleep: (ms: number) => Promise<void>) => Promise<T>): Promise<T> {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    return await run(async (ms) => void vi.setSystemTime(Date.now() + ms));
  } finally {
    vi.useRealTimers();
  }
}

describe("declaring a wait", () => {
  it("is on every attempt, with the ping limit and a new nonce, and is not withdrawn once granted", async () => {
    const svc = service({ claim: (n) => (n < 3 ? conflict() : granted()) });
    const result = await client(svc).claimAndWait("migrations", { waitMs: 60_000, pingAfterMs: 120_000, purpose: "p" });
    expect(result).toEqual({ status: "granted", lease, alreadyHeld: [] });
    expect(svc.sent("claim")).toEqual([1, 2, 3].map((n) => ({ key: "migrations", purpose: "p", wait: { pingAfterMs: 120_000 }, nonce: `nonce-${n}` })));
    expect(svc.paths()).not.toContain("wait/withdraw");
  });

  it("sends an empty wait without a ping limit, and uses a caller's nonce only for the first attempt", async () => {
    const svc = service({ claim: (n) => (n < 2 ? conflict() : granted()) });
    await client(svc).claimAndWait("migrations", { waitMs: 60_000, nonce: "mine" });
    expect(svc.sent("claim").map((b) => [b.wait, b.nonce])).toEqual([[{}, "mine"], [{}, "nonce-1"]]);
  });

  it("is left out without waitMs, which is one claim", async () => {
    const svc = service({ claim: () => conflict(null) });
    expect(await client(svc).claimAndWait("migrations", { pingAfterMs: 120_000 })).toEqual({ status: "conflict", holders });
    expect(svc.requests).toEqual([{ path: "claim", body: { key: "migrations", nonce: "nonce-1" } }]);
    await expect(client(svc).withLease("migrations", () => 1)).rejects.toBeInstanceOf(LeaseDeniedError);
    expect(svc.sent("claim")[1]).not.toHaveProperty("wait");
  });

  it("is declared by withLease with waitMs", async () => {
    const svc = service({ claim: (n) => (n < 2 ? conflict() : granted()) });
    expect(await client(svc).withLease("migrations", ({ fencingToken }) => fencingToken, { waitMs: 60_000, pingAfterMs: 90_000 })).toBe(42);
    expect(svc.sent("claim").map((b) => b.wait)).toEqual([{ pingAfterMs: 90_000 }, { pingAfterMs: 90_000 }]);
    expect(svc.paths()).toEqual(["claim", "claim", "release"]);
  });
});

describe("withdrawing it", () => {
  it("happens once when the time is up", async () => {
    const svc = service();
    const err = await onAClock((sleep) => client(svc, sleep).withLease("migrations", () => 1, { waitMs: 5000 })).catch((e) => e);
    expect(err).toBeInstanceOf(LeaseDeniedError);
    expect(err.result).toEqual({ status: "conflict", holders, wait: WAIT });
    expect(svc.paths()).toEqual(["claim", "claim", "claim", "wait/withdraw"]);
    expect(svc.sent("wait/withdraw")).toEqual([{ waitId: "W1" }]);
  });

  it("names the latest wait, if the first one lapsed meanwhile", async () => {
    const svc = service({ claim: (n) => (n < 2 ? conflict() : conflict({ ...WAIT, id: "W2" })) });
    await onAClock((sleep) => client(svc, sleep).claimAndWait("migrations", { waitMs: 3000 }));
    expect(svc.sent("wait/withdraw")).toEqual([{ waitId: "W2" }]);
  });

  it.each(["escalated", "rank_violation", "upgrade_conflict"])("happens when a later attempt is refused as %s", async (status) => {
    const svc = service({ claim: (n) => (n < 2 ? conflict() : reply({ status })) });
    expect(await client(svc).claimAndWait("migrations", { waitMs: 60_000 })).toEqual({ status });
    expect(svc.paths()).toEqual(["claim", "claim", "wait/withdraw"]);
  });

  it("happens when a later attempt fails, and the failure is what comes back", async () => {
    const svc = service({ claim: (n) => (n < 2 ? conflict() : reply({ error: "forbidden", message: "No." }, 403)) });
    await expect(client(svc).claimAndWait("migrations", { waitMs: 60_000 })).rejects.toMatchObject({ code: "forbidden" });
    expect(svc.paths()).toEqual(["claim", "claim", "wait/withdraw"]);
  });

  it("happens when the caller's own code fails between attempts", async () => {
    const svc = service({ claim: () => conflict({ ...WAIT, notifiedAt: 2 }) });
    const onNotified = () => {
      throw new Error("callback broke");
    };
    await expect(client(svc).claimAndWait("migrations", { waitMs: 60_000, onNotified })).rejects.toThrow("callback broke");
    expect(svc.paths()).toEqual(["claim", "wait/withdraw"]);
  });

  it("happens when interrupted during the pause", async () => {
    const stop = new AbortController();
    const svc = service();
    const sleep = async () => stop.abort(new Error("stop"));
    await expect(client(svc, sleep).claimAndWait("migrations", { waitMs: 60_000, signal: stop.signal })).rejects.toThrow("stop");
    expect(svc.paths()).toEqual(["claim", "wait/withdraw"]);
  });

  it("happens when interrupted while the first attempt is on its way: the answer names the wait", async () => {
    const stop = new AbortController();
    const svc = service({
      claim: async (_n, init) => {
        stop.abort(new Error("stop"));
        expect(init.signal!.aborted).toBe(false);
        return conflict();
      },
    });
    await expect(client(svc).claimAndWait("migrations", { waitMs: 60_000, signal: stop.signal })).rejects.toThrow("stop");
    expect(svc.paths()).toEqual(["claim", "wait/withdraw"]);
  });

  it("releases a grant that arrives after the interruption, and runs nothing", async () => {
    const stop = new AbortController();
    const svc = service({ claim: (n) => (n < 2 ? conflict() : (stop.abort(new Error("stop")), granted())) });
    const fn = vi.fn();
    await expect(client(svc).withLease("migrations", fn, { waitMs: 60_000, signal: stop.signal })).rejects.toThrow("stop");
    expect(fn).not.toHaveBeenCalled();
    expect(svc.paths()).toEqual(["claim", "claim", "release"]);
    expect(svc.sent("release")).toEqual([{ leaseId: "L1" }]);
  });

  it.each([
    ["held before: it was only refreshed, and the agent may be working under it", ["L1"]],
    ["that an older service does not call new", undefined],
  ])("does not release a lease %s", async (_what, alreadyHeld) => {
    for (const refusals of [0, 1]) {
      const waits = [(c: AlmClient, o: object) => c.claimAndWait("migrations", o), (c: AlmClient, o: object) => c.withLease("migrations", () => { throw new Error("ran"); }, o)];
      for (const wait of waits) {
        const stop = new AbortController();
        const svc = service({ claim: (n) => (n <= refusals ? conflict() : (stop.abort(new Error("stop")), reply({ status: "granted", lease, alreadyHeld }))) });
        await expect(wait(client(svc), { waitMs: 60_000, signal: stop.signal })).rejects.toThrow("stop");
        expect(svc.paths()).toEqual(Array(refusals + 1).fill("claim"));
      }
    }
  });

  it("does not wait for an attempt that is never answered", async () => {
    const stop = new AbortController();
    const svc = service({
      claim: (n, init) => {
        if (n < 2) return conflict();
        setTimeout(() => stop.abort(new Error("stop")), 0);
        return hang(init);
      },
    });
    await expect(client(svc).claimAndWait("migrations", { waitMs: 60_000, signal: stop.signal })).rejects.toThrow("stop");
    expect(svc.paths()).toEqual(["claim", "claim", "wait/withdraw"]);
  }, 10_000);

  it.each<[string, Service["withdraw"]]>([
    ["refused", () => reply({ error: "internal", message: "boom" }, 500)],
    ["unreachable", () => Promise.reject(new Error("offline"))],
    ["too old to know it", () => reply({ error: "not_found" }, 404)],
    ["rate limiting", () => reply({ error: "rate_limited", retryAfterMs: 1 }, 429)],
    ["not answering", hang],
  ])(
    "may fail, the service being %s: the result and the exit code are the same",
    async (_name, withdraw) => {
      const svc = service({ withdraw });
      const h = cli(svc);
      expect(await onAClock((sleep) => runCli(["claim", "migrations", "--wait", "3s", "--", "npm", "test"], { ...h.io, sleep }))).toBe(3);
      expect(h.stderr()).toBe("alm: lease not granted: held by a2 on migrations\n");
      expect(h.stdout()).toBe("");
      expect(h.ran).toEqual([]);
      expect(svc.paths()).toContain("wait/withdraw");

      const failing = service({ withdraw, claim: (n) => (n < 2 ? conflict() : reply({ error: "forbidden", message: "No." }, 403)) });
      await expect(client(failing).claimAndWait("migrations", { waitMs: 60_000 })).rejects.toMatchObject({ code: "forbidden", message: "No." });
    },
    15_000,
  );
});

describe("several keys at once (docs/issues/013)", () => {
  const KEYS = ["path:README.md", "docs", "db"];
  const order = ["path:README.md", "db", "docs"];
  const leases = order.map((key, i) => ({ ...lease, id: `L${i}`, key }));
  const refused = (wait: WaitReply | null = WAIT) => reply({ status: "conflict", holders, failedKey: "db", order, ...(wait ? { wait } : {}) });

  it("are asked for together on every attempt, with one wait for them all", async () => {
    const svc = service({ claim: (n) => (n < 3 ? refused() : reply({ status: "granted", leases })) });
    expect(await client(svc).claimBatchAndWait(KEYS, { waitMs: 60_000, pingAfterMs: 120_000, purpose: "p", etaMs: 60_000 })).toEqual({ status: "granted", leases });
    expect(svc.requests).toEqual([1, 2, 3].map((n) => ({ path: "claim/batch", body: { keys: KEYS, purpose: "p", etaMs: 60_000, wait: { pingAfterMs: 120_000 }, nonce: `nonce-${n}` } })));
  });

  it("are one attempt that declares nothing without waitMs, and one that does with `wait`", async () => {
    const svc = service({ claim: () => refused(null) });
    expect(await client(svc).claimBatchAndWait(KEYS)).toEqual({ status: "conflict", holders, failedKey: "db", order });
    await client(svc).claimBatch(KEYS, { wait: {} });
    expect(svc.requests).toEqual([{ path: "claim/batch", body: { keys: KEYS, nonce: "nonce-1" } }, { path: "claim/batch", body: { keys: KEYS, wait: {}, nonce: "nonce-1" } }]);
  });

  it("are withdrawn once when the time is up, or when a later attempt is refused for another reason", async () => {
    const svc = service({ claim: () => refused() });
    expect(await onAClock((sleep) => client(svc, sleep).claimBatchAndWait(KEYS, { waitMs: 3000 }))).toMatchObject({ status: "conflict", failedKey: "db" });
    expect(svc.paths()).toEqual(["claim/batch", "claim/batch", "wait/withdraw"]);
    const other = service({ claim: (n) => (n < 2 ? refused() : reply({ status: "rank_violation", failedKey: "db", order })) });
    expect(await client(other).claimBatchAndWait(KEYS, { waitMs: 60_000 })).toMatchObject({ status: "rank_violation" });
    expect(other.sent("wait/withdraw")).toEqual([{ waitId: "W1" }]);
  });

  it.each([
    ["all released", [], ["L0", "L1", "L2"]],
    ["released but for one that the agent held before", ["L1"], ["L0", "L2"]],
    ["left alone if it held them all", ["L0", "L1", "L2"], []],
    ["left alone if an older service does not say which are new", undefined, []],
  ])("are, when granted after the interruption, %s", async (_what, alreadyHeld, released) => {
    const stop = new AbortController();
    const svc = service({ claim: (n) => (n < 2 ? refused() : (stop.abort(new Error("stop")), reply({ status: "granted", leases, alreadyHeld }))) });
    await expect(client(svc).claimBatchAndWait(KEYS, { waitMs: 60_000, signal: stop.signal })).rejects.toThrow("stop");
    expect(svc.sent("release").map((b) => b.leaseId).sort()).toEqual(released);
    expect(svc.paths()).not.toContain("wait/withdraw");
  });

  it("alm claim <key> <key>... --wait waits for them, and says once that a person was notified", async () => {
    const svc = service({ claim: (n) => (n < 2 ? refused() : n < 4 ? refused({ ...WAIT, notifiedAt: 5 }) : reply({ status: "granted", leases })) });
    const h = cli(svc);
    expect(await runCli(["claim", ...KEYS, "--wait", "1h", "--ping-after", "2m"], h.io)).toBe(0);
    expect(svc.requests.map((r) => [r.path, r.body.keys, r.body.wait])).toEqual(Array(4).fill(["claim/batch", KEYS, { pingAfterMs: 120_000 }]));
    expect(h.stderr()).toBe("alm: a person was notified about what is blocking these keys\n");
    expect(JSON.parse(h.stdout())).toEqual({ status: "granted", leases });
  });

  it("alm claim <key> <key>... --wait gives up as it does without a wait: exit 3, the last answer and the key that failed", async () => {
    const svc = service({ claim: () => refused() });
    const h = cli(svc);
    expect(await onAClock((sleep) => runCli(["claim", ...KEYS, "--wait", "3s"], { ...h.io, sleep }))).toBe(3);
    expect(svc.paths()).toEqual(["claim/batch", "claim/batch", "wait/withdraw"]);
    expect(h.stdout()).toBe(`${JSON.stringify({ status: "conflict", holders, failedKey: "db", order }, null, 2)}\n`);
    expect(h.stderr()).toBe("alm: nothing claimed: db: held by a2 on migrations\n");
  });

  it("wait as before at a service that does not know a batch's wait, with nothing to withdraw", async () => {
    const svc = service({ claim: (n) => (n < 3 ? refused(null) : reply({ status: "granted", leases })) });
    expect((await client(svc).claimBatchAndWait(KEYS, { waitMs: 60_000 })).status).toBe("granted");
    expect(svc.paths()).toEqual(["claim/batch", "claim/batch", "claim/batch"]);
  });
});

describe("alm claim --wait", () => {
  it("waits without a command too, and prints the last answer as it would without a wait", async () => {
    const svc = service();
    const h = cli(svc);
    expect(await onAClock((sleep) => runCli(["claim", "migrations", "--wait", "3s", "--ping-after", "2m"], { ...h.io, sleep }))).toBe(3);
    expect(svc.sent("claim").map((b) => b.wait)).toEqual([{ pingAfterMs: 120_000 }, { pingAfterMs: 120_000 }]);
    expect(svc.paths().at(-1)).toBe("wait/withdraw");
    expect(h.stdout()).toBe(`${JSON.stringify({ status: "conflict", holders }, null, 2)}\n`);
    expect(h.stderr()).toBe("");
  });

  it("prints the lease and exits 0 when it is granted while waiting", async () => {
    const svc = service({ claim: (n) => (n < 2 ? conflict() : granted()) });
    const h = cli(svc);
    expect(await runCli(["claim", "migrations", "--wait", "1h"], h.io)).toBe(0);
    expect(h.stdout()).toBe(`${JSON.stringify({ status: "granted", lease }, null, 2)}\n`);
  });

  it.each([[[]], [["--", "npm", "test"]]])("says once, on stderr, that a person was notified (%j)", async (command) => {
    const notified = { ...WAIT, notifiedAt: 5 };
    const svc = service({ claim: (n) => (n === 1 ? conflict() : n < 4 ? conflict(notified) : granted()) });
    const h = cli(svc);
    expect(await runCli(["claim", "migrations", "--wait", "1h", ...command], h.io)).toBe(0);
    const lines = h.stderr().split("\n").filter((l) => l.includes("notified"));
    expect(lines).toEqual(["alm: a person was notified about what is blocking migrations"]);
    expect(h.stdout()).not.toContain("notified");
  });

  it("is interrupted with the exit code it had before waits were declared", async () => {
    const stop = new AbortController();
    const svc = service();
    const h = cli(svc, async () => stop.abort());
    h.io.signal = stop.signal;
    expect(await runCli(["claim", "migrations", "--wait", "1h", "--", "npm", "test"], h.io)).toBe(1);
    expect(h.stderr()).toContain("aborted");
    expect(h.ran).toEqual([]);
    expect(svc.paths()).toEqual(["claim", "wait/withdraw"]);
  });

  it("declares nothing without --wait, and takes --ping-after only with it", async () => {
    const svc = service({ claim: () => conflict(null) });
    expect(await runCli(["claim", "migrations"], cli(svc).io)).toBe(3);
    expect(svc.sent("claim")[0]).not.toHaveProperty("wait");
    for (const args of [
      ["claim", "migrations", "--ping-after", "2m"],
      ["claim", "migrations", "--wait", "0", "--ping-after", "2m"],
      ["claim", "a", "b", "--ping-after", "2m"],
      ["claim", "a", "b", "--wait", "1m", "--heartbeat", "30s"],
      ["claim", "a", "b", "--wait", "1m", "--", "npm", "test"],
    ]) {
      const h = cli(svc);
      expect(await runCli(args, h.io), args.join(" ")).toBe(2);
    }
    expect(svc.requests).toHaveLength(1);
  });

  it("passes the service's refusal of a ping limit on", async () => {
    const svc = service({ claim: () => reply({ error: "invalid_input", field: "wait.pingAfterMs", message: "too short" }, 400) });
    const h = cli(svc);
    expect(await runCli(["claim", "migrations", "--wait", "1m", "--ping-after", "1s"], h.io)).toBe(1);
    expect(h.stderr()).toContain("invalid input in wait.pingAfterMs");
  });
});

// A service from before docs/issues/143 ignores `wait`: its conflict has none, and it has no withdraw route.
describe("against a service without waits", () => {
  const old: Service = { withdraw: () => reply({ error: "not_found" }, 404) };

  it("waits as before, until granted", async () => {
    const svc = service({ ...old, claim: (n) => (n < 3 ? conflict(null) : granted()) });
    const h = cli(svc);
    expect(await runCli(["claim", "migrations", "--wait", "1h", "--ping-after", "2m", "--", "npm", "test"], h.io)).toBe(0);
    expect(h.ran).toEqual(["npm"]);
    expect(svc.paths()).toEqual(["claim", "claim", "claim", "release"]);
    expect(h.stderr()).not.toContain("notified");
  });

  it("gives up as before, with nothing to withdraw", async () => {
    const svc = service({ ...old, claim: () => conflict(null) });
    const h = cli(svc);
    expect(await onAClock((sleep) => runCli(["claim", "migrations", "--wait", "3s", "--", "npm", "test"], { ...h.io, sleep }))).toBe(3);
    expect(h.stderr()).toBe("alm: lease not granted: held by a2 on migrations\n");
    expect(svc.paths()).toEqual(["claim", "claim"]);
  });
});

describe("a wait that was not recorded", () => {
  it("changes nothing: the client goes on asking and has nothing to withdraw", async () => {
    const svc = service({ claim: (n) => (n < 2 ? conflict({ notRecorded: "agent_limit" }) : conflict({ notRecorded: "workspace_limit" })) });
    const onNotRecorded = vi.fn();
    await onAClock((sleep) => client(svc, sleep).claimAndWait("migrations", { waitMs: 3000, onNotRecorded }));
    expect(svc.paths()).toEqual(["claim", "claim"]);
    expect(onNotRecorded.mock.calls).toEqual([["agent_limit"]]); // once
  });

  const ONE = ["claim", "migrations"];
  const SEVERAL = ["claim", "migrations", "db"];
  it.each([
    ["one key", ONE, [], "migrations", "agent_limit", "this agent has too many open waits, or too many keys in them"],
    ["one key", ONE, [], "migrations", "workspace_limit", "the workspace has too many open waits, or too many keys in them"],
    ["one key", ONE, [], "migrations", "error", "the service had a fault with it"],
    ["one key and a command", ONE, ["--", "npm", "test"], "migrations", "agent_limit", "this agent has too many open waits, or too many keys in them"],
    ["several keys", SEVERAL, [], "these keys", "agent_limit", "this agent has too many open waits, or too many keys in them"],
    ["several keys", SEVERAL, [], "these keys", "workspace_limit", "the workspace has too many open waits, or too many keys in them"],
    ["several keys", SEVERAL, [], "these keys", "error", "the service had a fault with it"],
    ["a reason from a newer service", ONE, [], "migrations", "new_reason", "the service gave no known reason"],
  ])("alm says so on stderr, once, with the reason: %s %j", async (_what, claim, command, named, reason, why) => {
    const wait = { notRecorded: reason } as WaitReply;
    const several = claim === SEVERAL;
    const won = several ? { status: "granted", leases: [lease], alreadyHeld: [] } : { status: "granted", lease, alreadyHeld: [] };
    const svc = service({ claim: (n) => (n < 4 ? reply({ status: "conflict", holders, ...(several ? { failedKey: "db", order: ["migrations", "db"] } : {}), wait }) : reply(won)) });
    const h = cli(svc);
    expect(await runCli([...claim, "--wait", "1h", ...command], h.io)).toBe(0);
    const [line, ...others] = h.stderr().split("\n");
    expect(line).toBe(`alm: your wait for ${named} is not on record, so it has no place in line, and nobody sees it or is told: ${why}. alm keeps asking until the time is up.`);
    expect(others).toEqual(command.length ? ["alm: holding migrations (fencing token 42)", ""] : [""]);
    // stdout is what it is without a wait
    expect(h.stdout()).toBe(command.length ? "" : `${JSON.stringify(several ? { status: "granted", leases: [lease] } : { status: "granted", lease }, null, 2)}\n`);
  });

  it("alm says nothing about it when the wait is on record, or the service is older", async () => {
    for (const wait of [WAIT, null]) {
      const h = cli(service({ claim: (n) => (n < 3 ? conflict(wait) : granted()) }));
      expect(await runCli([...ONE, "--wait", "1h"], h.io)).toBe(0);
      expect(h.stderr()).toBe("");
    }
  });
});
