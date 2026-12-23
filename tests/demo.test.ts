import { describe, expect, it } from "vitest";
import type { LedgerEvent } from "../src/core/types";
import { agentClaim, fenceClaims } from "../src/github/mapping";
import {
  AGENTS,
  DEFAULT_WORKSPACE,
  RESOURCES,
  SANDBOX_FILE,
  checkUrl,
  formatEvent,
  meetsNodeRequirement,
  mergeCheckPlan,
  mintAgentToken,
  parseArgs,
  parseState,
  runSetup,
  setupProbe,
  stateDir,
  verifyBeat,
  verifyExpiryRegrant,
  verifyMergeCheckLease,
  verifyPathConflict,
  verifyRankRefusal,
  verifyTakeover,
  withNames,
  withServerProbe,
  type DemoState,
} from "../examples/demo/lib";
import { answerDemoProbe } from "../examples/demo/probe";
import { PROBE_HEADERS, signProbeRequest, verifyProbeAnswer } from "../src/core/probe-protocol";
import commonPs1 from "../examples/demo/common.ps1?raw";
import dashboardTokenPs1 from "../examples/demo/dashboard-token.ps1?raw";
import joinPs1 from "../examples/demo/join.ps1?raw";
import setupPs1 from "../examples/demo/setup.ps1?raw";
import useAgentPs1 from "../examples/demo/use-agent.ps1?raw";
import sandboxNotes from "../examples/demo/sandbox/notes.md?raw";
import demoDoc from "../docs/demo.md?raw";

// Unit tests for the demo harness (docs/issues/008-demo.md, docs/demo.md). The beats themselves
// run against the real Worker in tests/runtime-operator/demo.test.ts.

const OPERATOR = "operator-secret-for-tests";
const STATE: DemoState = {
  url: "https://alm.example.test",
  workspace: "owner.repo",
  github: "some-login",
  agents: [
    { name: "laptop-alpha", machine: "machine-1", id: "a-1" },
    { name: "laptop-bravo", machine: "machine-1", id: "b-2" },
    { name: "cloud-charlie", machine: "machine-2", id: "c-3" },
  ],
};

let seq = 0;
const ev = (e: Omit<LedgerEvent, "ts" | "seq">): LedgerEvent => ({ seq: ++seq, ts: 1_700_000_000_000 + seq * 1000, ...e });

describe("Node version", () => {
  it("needs 22.18 or newer", () => {
    expect(meetsNodeRequirement("v22.18.0")).toBe(true);
    expect(meetsNodeRequirement("v22.20.1")).toBe(true);
    expect(meetsNodeRequirement("v24.16.0")).toBe(true);
    expect(meetsNodeRequirement("22.18.0")).toBe(true);
    expect(meetsNodeRequirement("v22.17.9")).toBe(false);
    expect(meetsNodeRequirement("v20.19.0")).toBe(false);
    expect(meetsNodeRequirement("v8.1.0")).toBe(false);
    expect(meetsNodeRequirement("nonsense")).toBe(false);
  });
});

describe("arguments and state", () => {
  it("parses flags and refuses unknown ones", () => {
    expect(parseArgs(["hold", "migrations", "--ttl", "30s", "--purpose=a b"])).toEqual({ positional: ["hold", "migrations"], flags: { ttl: "30s", purpose: "a b" } });
    expect(parseArgs(["setup", "--force"]).flags.force).toBe("true");
    expect(() => parseArgs(["setup", "--token", "x"])).toThrow(/Unknown option --token/);
    expect(() => parseArgs(["hold", "k", "--ttl"])).toThrow(/needs a value/);
  });

  it("validates the state file and keeps only known fields", () => {
    const parsed = parseState(JSON.stringify({ ...STATE, url: "https://alm.example.test/some/path", extra: 1 }));
    expect(parsed).toEqual(STATE);
    expect(() => parseState(JSON.stringify({ ...STATE, agents: [{ name: "mallory", id: "x" }] }))).toThrow(/Bad agent entry/);
    expect(() => parseState(JSON.stringify({ ...STATE, agents: [{ name: "laptop-alpha", id: "../x" }] }))).toThrow(/Bad agent entry/);
    for (const workspace of ["a/b", ".", ".."]) expect(() => parseState(JSON.stringify({ ...STATE, workspace })), workspace).toThrow(/workspace/);
    expect(() => parseState(JSON.stringify({ ...STATE, github: "bad login" }))).toThrow(/GitHub login/);
    expect(() => parseState(JSON.stringify({ ...STATE, agents: [] }))).toThrow(/no agents/);
  });

  it("refuses plain http except for localhost", () => {
    expect(checkUrl("https://agent-lock-manager.example.workers.dev/")).toBe("https://agent-lock-manager.example.workers.dev");
    expect(checkUrl("http://localhost:8787")).toBe("http://localhost:8787");
    expect(() => checkUrl("http://agent-lock-manager.example.workers.dev")).toThrow(/https/);
    expect(() => checkUrl("not a url")).toThrow(/Not a URL/);
  });

  it("keeps files outside the repository, one folder per workspace", () => {
    expect(stateDir({ LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local" }, DEFAULT_WORKSPACE, "\\")).toBe(
      "C:\\Users\\u\\AppData\\Local\\agent-lock-manager-demo\\HapkidoNinja.AgentLockManager",
    );
    expect(stateDir({ ALM_DEMO_HOME: "/tmp/demo", LOCALAPPDATA: "x" }, "w")).toBe("/tmp/demo/w");
    expect(stateDir({ HOME: "/home/u" }, "w")).toBe("/home/u/.alm-demo/w");
    expect(() => stateDir({}, "..\\evil")).toThrow(/workspace/);
  });
});

describe("setup", () => {
  /** A fake service that records requests and issues predictable tokens. */
  function fakeService(status = 200) {
    const calls: { url: string; auth: string | null; body: any }[] = [];
    let n = 0;
    const fetch = async (input: string, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ url: input, auth: headers.get("authorization"), body });
      if (status !== 200) return new Response(JSON.stringify({ error: "unauthorized", message: "bad token" }), { status });
      const route = input.split("/").pop();
      if (route === "tokens") return Response.json({ id: `tok-${++n}`, role: body.role, token: `alm_${body.role}_${n}` });
      if (route === "resources") return Response.json(body);
      if (route === "agents") return Response.json({ id: `agent-${++n}`, name: body.name, token: `alm_agent_${n}`, tokenId: `t${n}` });
      return new Response("not found", { status: 404 });
    };
    return { calls, fetch };
  }

  it("mints an admin token with the operator secret, then uses only the admin token", async () => {
    const svc = fakeService();
    const lines: string[] = [];
    const result = await runSetup({ url: "https://alm.example.test", workspace: "owner.repo", github: "some-login", operatorToken: OPERATOR, fetch: svc.fetch, log: (l) => lines.push(l) });

    expect(svc.calls[0]).toEqual({ url: "https://alm.example.test/v1/workspaces/owner.repo/tokens", auth: `Bearer ${OPERATOR}`, body: { role: "admin", label: "demo admin" } });
    // The operator secret is sent once, and only as a header.
    expect(svc.calls.filter((c) => c.auth === `Bearer ${OPERATOR}`)).toHaveLength(1);
    expect(svc.calls.slice(1).every((c) => c.auth === `Bearer ${result.adminToken}`)).toBe(true);
    expect(svc.calls.filter((c) => c.url.endsWith("/resources")).map((c) => c.body)).toEqual(RESOURCES);

    const registrations = svc.calls.filter((c) => c.url.endsWith("/agents")).map((c) => c.body);
    expect(registrations.map((r) => r.name)).toEqual(AGENTS.map((a) => a.name));
    expect(registrations.every((r) => r.meta.github === "some-login")).toBe(true);
    expect(result.state.agents.map((a) => [a.name, a.machine])).toEqual(AGENTS.map((a) => [a.name, a.machine]));
    expect(Object.keys(result.agentTokens)).toEqual(AGENTS.map((a) => a.name));

    // Nothing logged carries a secret.
    const secrets = [OPERATOR, result.adminToken, ...Object.values(result.agentTokens)];
    for (const line of lines) for (const s of secrets) expect(line).not.toContain(s);
    expect(JSON.stringify(result.state)).not.toMatch(/alm_/);
  });

  it("reports a refused operator secret without echoing it", async () => {
    const svc = fakeService(401);
    const error = await runSetup({ url: "https://alm.example.test", workspace: "owner.repo", github: "some-login", operatorToken: OPERATOR, fetch: svc.fetch }).then(() => new Error("no error"), (e: unknown) => e as Error);
    expect(error.message).toMatch(/unauthorized.*operator token/);
    expect(error.message).not.toContain(OPERATOR);
    expect(svc.calls).toHaveLength(1);
  });

  it("refuses bad input before any request", async () => {
    const svc = fakeService();
    await expect(runSetup({ url: "http://alm.example.test", workspace: "owner.repo", github: "x", operatorToken: OPERATOR, fetch: svc.fetch })).rejects.toThrow(/https/);
    await expect(runSetup({ url: "https://alm.example.test", workspace: "owner.repo", github: "x", operatorToken: "", fetch: svc.fetch })).rejects.toThrow(/empty/);
    await expect(mintAgentToken({ url: "https://alm.example.test", workspace: "w", operatorToken: OPERATOR, agentId: "a b", label: "l", fetch: svc.fetch })).rejects.toThrow(/agent id/);
    expect(svc.calls).toHaveLength(0);
  });

  it("mints an agent token for machine 2", async () => {
    const svc = fakeService();
    const token = await mintAgentToken({ url: "https://alm.example.test", workspace: "w", operatorToken: OPERATOR, agentId: "c-3", label: "demo machine-2", fetch: svc.fetch });
    expect(token).toBe("alm_agent_1");
    expect(svc.calls[0].body).toEqual({ role: "agent", agentId: "c-3", label: "demo machine-2" });
  });
});

describe("beat verifiers", () => {
  it("beat 1: finds a rank refusal and the grants before it", () => {
    const events = [
      ev({ event: "claim_granted", agentId: "a-1", key: "migrations", leaseId: "l1", fencingToken: 1 }),
      ev({ event: "claim_granted", agentId: "a-1", key: "deploy:staging", leaseId: "l2", fencingToken: 2 }),
      ev({ event: "claim_denied", agentId: "a-1", key: "db:schema", detail: "rank_violation: holds deploy:staging@30" }),
    ];
    const r = verifyRankRefusal(events);
    expect(r.ok).toBe(true);
    expect(r.excerpt.map((e) => e.event)).toEqual(["claim_granted", "claim_granted", "claim_denied"]);
    expect(verifyRankRefusal(events.slice(0, 2)).ok).toBe(false);
  });

  it("beat 2: finds a path conflict and the other agent's grant", () => {
    const events = [
      ev({ event: "claim_granted", agentId: "b-2", key: "path:examples/demo/sandbox/", leaseId: "l1", fencingToken: 3 }),
      ev({ event: "claim_denied", agentId: "c-3", key: "migrations", detail: "conflict" }),
      ev({ event: "claim_denied", agentId: "c-3", key: "path:examples/demo/sandbox/**/*.md", detail: "conflict" }),
    ];
    const r = verifyPathConflict(events);
    expect(r).toMatchObject({ ok: true, summary: "c-3 was refused path:examples/demo/sandbox/**/*.md while b-2 held path:examples/demo/sandbox/." });
    expect(r.excerpt).toHaveLength(2);
    expect(verifyPathConflict(events.slice(0, 2)).ok).toBe(false);
  });

  it("beats 3 and 4: an expiry followed by a re-grant with a higher token", () => {
    const events = [
      ev({ event: "claim_granted", agentId: "c-3", key: "migrations", leaseId: "l1", fencingToken: 7 }),
      ev({ event: "heartbeat", agentId: "c-3" }),
      ev({ event: "expire", agentId: "c-3", key: "migrations", leaseId: "l1", fencingToken: 7 }),
      ev({ event: "claim_granted", agentId: "a-1", key: "migrations", leaseId: "l2", fencingToken: 8 }),
    ];
    const r = verifyExpiryRegrant(events, "migrations");
    expect(r.ok).toBe(true);
    expect(r.excerpt.map((e) => e.fencingToken)).toEqual([7, 7, 8]);
    expect(verifyExpiryRegrant(events.slice(0, 3), "migrations").ok).toBe(false);
    // A regrant whose token is not higher is reported, not passed (it cannot happen with a correct service).
    const broken = [...events.slice(0, 3), ev({ event: "claim_granted", agentId: "a-1", key: "migrations", leaseId: "l3", fencingToken: 7 })];
    expect(verifyExpiryRegrant(broken, "migrations")).toMatchObject({ ok: false });

    // Beat 3 accepts any path under the sandbox prefix, so the re-grant may be on a narrower key.
    const paths = [
      ev({ event: "claim_granted", agentId: "b-2", key: "path:examples/demo/sandbox/", leaseId: "p1", fencingToken: 10 }),
      ev({ event: "expire", agentId: "b-2", key: "path:examples/demo/sandbox/", leaseId: "p1", fencingToken: 10 }),
      ev({ event: "claim_granted", agentId: "a-1", key: "path:examples/demo/sandbox/notes.md", leaseId: "p2", fencingToken: 11 }),
    ];
    expect(verifyBeat("3", paths).ok).toBe(true);
    expect(verifyBeat("4", paths).ok).toBe(false);
  });

  it("beat 5: a takeover with the refusals before it", () => {
    const events = [
      ev({ event: "claim_granted", agentId: "b-2", key: "deploy:staging", leaseId: "l1", fencingToken: 20 }),
      ev({ event: "takeover_denied", agentId: "c-3", key: "deploy:staging", leaseId: "l1", detail: "heartbeat_fresh" }),
    ];
    expect(verifyTakeover(events, "deploy:staging")).toMatchObject({ ok: false, summary: expect.stringMatching(/heartbeat_fresh/) });
    events.push(ev({ event: "takeover", agentId: "c-3", key: "deploy:staging", leaseId: "l2", fencingToken: 21, detail: "from b-2" }));
    const r = verifyTakeover(events, "deploy:staging");
    expect(r.ok).toBe(true);
    expect(r.excerpt.map((e) => e.event)).toEqual(["claim_granted", "takeover_denied", "takeover"]);
  });

  it("beat 5: adds the #34 rank refusal that follows the takeover, without requiring it", () => {
    const events = [
      ev({ event: "claim_granted", agentId: "b-2", key: "db:schema", leaseId: "l0", fencingToken: 19 }),
      ev({ event: "claim_granted", agentId: "b-2", key: "deploy:staging", leaseId: "l1", fencingToken: 20 }),
      ev({ event: "takeover", agentId: "c-3", key: "deploy:staging", leaseId: "l2", fencingToken: 21, detail: "from b-2" }),
    ];
    expect(verifyBeat("5", events)).toMatchObject({ ok: true, summary: expect.stringMatching(/no rank_violation refusal of a takeover of db:schema yet/) });
    // A refusal by another agent, or for another reason, is not the one this step shows.
    events.push(ev({ event: "takeover_denied", agentId: "a-1", key: "db:schema", leaseId: "l0", detail: "rank_violation: holds migrations@10" }));
    events.push(ev({ event: "takeover_denied", agentId: "c-3", key: "db:schema", leaseId: "l0", detail: "probe_not_confirmed" }));
    expect(verifyBeat("5", events).excerpt).toHaveLength(2);
    events.push(ev({ event: "takeover_denied", agentId: "c-3", key: "db:schema", leaseId: "l0", detail: "rank_violation: holds deploy:staging@30" }));
    const r = verifyBeat("5", events);
    expect(r).toMatchObject({ ok: true, summary: expect.stringMatching(/Holding it, c-3 was refused db:schema: rank_violation: holds deploy:staging@30\.$/) });
    expect(r.excerpt.map((e) => [e.event, e.key])).toEqual([
      ["claim_granted", "deploy:staging"],
      ["takeover", "deploy:staging"],
      ["takeover_denied", "db:schema"],
    ]);
    // No takeover yet: the report is the takeover verifier's, unchanged.
    expect(verifyBeat("5", events.slice(0, 2)).ok).toBe(false);
  });

  it("beat 5, part 3: adds the server probe's busy refusal and probe-verified takeover, only when present", () => {
    const base = { ok: true, summary: "c-3 took over deploy:staging.", excerpt: [] };
    const server = (verdict: "free" | "busy") => ({ source: "server" as const, verdict, latencyMs: 30, checks: [] });
    const events = [
      ev({ event: "claim_granted", agentId: "b-2", key: "db:schema", leaseId: "l0", fencingToken: 19 }),
      ev({ event: "takeover_denied", agentId: "c-3", key: "db:schema", leaseId: "l0", detail: "rank_violation: holds deploy:staging@30" }),
    ];
    expect(withServerProbe(base, events, "db:schema")).toBe(base); // optional: nothing to add
    events.push(ev({ event: "takeover_denied", agentId: "c-3", key: "db:schema", leaseId: "l0", detail: "probe_busy: db:", probe: server("busy") }));
    expect(withServerProbe(base, events, "db:schema").summary).toBe("c-3 took over deploy:staging. The service's probe said db:schema was busy, so c-3 was refused.");
    events.push(ev({ event: "takeover", agentId: "c-3", key: "db:schema", leaseId: "l3", fencingToken: 23, detail: "from b-2", probe: server("free") }));
    const r = withServerProbe(base, events, "db:schema");
    expect(r.summary).toMatch(/was refused\. Once it said free, c-3 took over db:schema with token 23\.$/);
    expect(r.excerpt.map((e) => e.event)).toEqual(["takeover_denied", "takeover"]);
    // A client-asserted takeover is not this step.
    const client = [ev({ event: "takeover", agentId: "c-3", key: "db:schema", leaseId: "l4", fencingToken: 24, probe: { source: "client", confirmed: true } })];
    expect(withServerProbe(base, client, "db:schema")).toBe(base);
    expect(withServerProbe({ ok: false, summary: "no", excerpt: [] }, events, "db:schema").ok).toBe(false);
  });

  it("labels how a takeover's resource was confirmed free", () => {
    const line = (probe: LedgerEvent["probe"]) => formatEvent(ev({ event: "takeover", agentId: "c-3", key: "db:schema", fencingToken: 5, detail: "from b-2", probe }));
    expect(line({ source: "client", confirmed: true })).toMatch(/probe=client-asserted$/);
    expect(line({ source: "server", verdict: "free", latencyMs: 120, checks: [] })).toMatch(/probe=server:free\(120ms\)$/);
  });

  it("beat 6: the lease that blocks the pull request, and its end", () => {
    const key = `path:${SANDBOX_FILE}`;
    const events = [ev({ event: "claim_granted", agentId: "b-2", key, leaseId: "l1", fencingToken: 30 })];
    expect(verifyMergeCheckLease(events, key).summary).toMatch(/should fail/);
    events.push(ev({ event: "release", agentId: "b-2", key, leaseId: "l1", fencingToken: 30 }));
    expect(verifyMergeCheckLease(events, key)).toMatchObject({ ok: true, summary: expect.stringMatching(/ended \(release\)/) });
  });

  it("prints rows with names, and agent text as an escaped string", () => {
    const line = formatEvent(ev({ event: "claim_granted", agentId: "b-2", key: "migrations", fencingToken: 4, detail: "run\u0007 it \"now\"" }), { "b-2": "laptop-bravo" });
    expect(line).toMatch(/claim_granted\s+laptop-bravo\s+migrations {2}token=4 {2}detail="run\\u0007 it \\"now\\""$/);
    expect(withNames("a-1 then b-2", { "a-1": "laptop-alpha", "b-2": "laptop-bravo" })).toBe("laptop-alpha then laptop-bravo");
  });
});

describe("beat 5, part 3: the demo probe", () => {
  const secret = "almprobe_demo-test";
  const request = { version: 1, probeId: "p1", prefix: "db:", key: "db:schema", leaseId: "l0", holder: "b-2", taker: "c-3", fencingToken: 19, heartbeatAt: 1, requestedAt: 2 };
  async function signed(body = JSON.stringify(request), key = secret, ts = String(Date.now())) {
    return { [PROBE_HEADERS.timestamp]: ts, [PROBE_HEADERS.signature]: await signProbeRequest(key, ts, body) };
  }

  it("answers signed requests from its switch, with a signed answer", async () => {
    const body = JSON.stringify(request);
    const busy = await answerDemoProbe({ secret, busy: true, headers: await signed(body), body });
    expect(busy.status).toBe(200);
    expect(JSON.parse(busy.body)).toMatchObject({ probeId: "p1", free: false });
    expect(await verifyProbeAnswer(secret, busy.body, busy.headers[PROBE_HEADERS.signature])).toBe(true);
    expect(busy.log).toBe("db:schema (lease l0, holder b-2, asked for c-3): busy");
    const free = await answerDemoProbe({ secret, busy: false, headers: await signed(body), body });
    expect(JSON.parse(free.body)).toMatchObject({ probeId: "p1", free: true });
  });

  it("refuses unsigned, wrongly signed, stale and unreadable requests, and never logs the secret", async () => {
    const body = JSON.stringify(request);
    expect((await answerDemoProbe({ secret, busy: false, headers: {}, body })).status).toBe(401);
    expect((await answerDemoProbe({ secret, busy: false, headers: await signed(body, "another-secret"), body })).status).toBe(401);
    expect((await answerDemoProbe({ secret, busy: false, headers: await signed(body, secret, String(Date.now() - 10 * 60_000)), body })).status).toBe(401);
    const junk = "not json";
    const unreadable = await answerDemoProbe({ secret, busy: false, headers: await signed(junk), body: junk });
    expect(unreadable.status).toBe(400);
    for (const r of [unreadable, await answerDemoProbe({ secret, busy: true, headers: await signed(body), body })]) expect(`${r.log}${r.body}`).not.toContain(secret);
  });

  it("points the service's probe at the demo probe, and issues a new secret only if this machine lacks one", async () => {
    const calls: { path: string; body: any }[] = [];
    let issued = false;
    const fetch = async (input: string, init?: RequestInit) => {
      const path = new URL(input).pathname.split("/").slice(4).join("/");
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ path, body });
      if (path === "probes") {
        const first = !issued;
        issued = true;
        return new Response(JSON.stringify({ probe: { ...body, host: "demo.trycloudflare.com" }, ...(first ? { secret: "almprobe_first" } : {}) }));
      }
      return new Response(JSON.stringify({ secret: "almprobe_rotated" }));
    };
    const opts = { url: "https://alm.example.test", workspace: "owner.repo", adminToken: "admin", probeUrl: "https://demo.trycloudflare.com", prefix: "db:", fetch };
    expect(await setupProbe({ ...opts, haveSecret: false })).toEqual({ host: "demo.trycloudflare.com", secret: "almprobe_first", rotated: false });
    expect(await setupProbe({ ...opts, haveSecret: true })).toEqual({ host: "demo.trycloudflare.com", rotated: false });
    expect(await setupProbe({ ...opts, haveSecret: false })).toEqual({ host: "demo.trycloudflare.com", secret: "almprobe_rotated", rotated: true });
    expect(calls.map((c) => c.path)).toEqual(["probes", "probes", "probes", "probes/secret"]);
    expect(calls[0].body).toEqual({ prefix: "db:", url: "https://demo.trycloudflare.com", timeoutMs: 5000, retries: 1 });
  });
});

describe("beat 6 pull request", () => {
  it("names the agent in a way the merge check recognises", () => {
    const plan = mergeCheckPlan(STATE, "laptop-alpha", "202612201530");
    expect(plan.branch).toBe("alm/a-1/demo-merge-check-202612201530");
    // The merge check's own parser reads the same agent from the branch and the description.
    expect(agentClaim(plan.branch, plan.body)).toEqual({ source: "branch", agentId: "a-1" });
    expect(plan.commands.join("\n")).toContain("examples\\demo\\sandbox\\notes.md");
    expect(plan.commands.some((c) => c.startsWith("gh pr create") && c.includes("ALM-Agent: a-1"))).toBe(true);
    // After the other agent's lease: a new token, declared in a line the merge check reads.
    const [claimed, edit, release] = plan.revalidate;
    expect(claimed).toContain(`alm claim path:${SANDBOX_FILE} `);
    const edited = edit.match(/--body "([^"]*)"/)![1].split("`n").join("\n").replace("$t", "57");
    expect(edited.startsWith(plan.body)).toBe(true);
    expect(fenceClaims(edited)).toEqual([{ key: `path:${SANDBOX_FILE}`, fencingToken: 57 }]);
    expect(release).toBe("alm-demo release-mine");
    expect(plan.cleanup).toEqual([`gh pr close ${plan.branch} --delete-branch`]);
    expect(() => mergeCheckPlan(STATE, "mallory", "1")).toThrow(/Unknown demo agent/);
    expect(() => mergeCheckPlan(STATE, "laptop-alpha", "1; rm")).toThrow(/stamp/);
  });

  it("edits a file that exists in the repository", () => {
    expect(SANDBOX_FILE).toBe("examples/demo/sandbox/notes.md");
    expect(sandboxNotes).toMatch(/^# Demo sandbox/);
  });
});

describe("PowerShell scripts and runbook", () => {
  const scripts = { "common.ps1": commonPs1, "setup.ps1": setupPs1, "join.ps1": joinPs1, "use-agent.ps1": useAgentPs1, "dashboard-token.ps1": dashboardTokenPs1 };

  it("are plain ASCII, which Windows PowerShell 5.1 reads correctly without a BOM", () => {
    for (const [name, text] of Object.entries(scripts)) expect([name, /^[\x09\x0a\x0d\x20-\x7e]*$/.test(text)]).toEqual([name, true]);
  });

  it("never use a bare top-level return as a stop condition", () => {
    for (const [name, text] of Object.entries(scripts)) expect([name, /^return\b/m.test(text)]).toEqual([name, false]);
    const blocks = [...demoDoc.matchAll(/```powershell\n([\s\S]*?)```/g)].map((m) => m[1]);
    expect(blocks.length).toBeGreaterThan(5);
    for (const block of blocks) expect(block).not.toMatch(/^\s*return\b/m);
  });

  it("never print or store the operator secret", () => {
    const all = Object.values(scripts).join("\n");
    expect(all).not.toMatch(/(Write-Host|Write-Output|echo|Out-File|Set-Content|Add-Content)[^\n]*ALM_API_TOKEN/i);
    expect(all).not.toMatch(/(Write-Host|Write-Output)[^\n]*ALM_TOKEN/);
    expect(setupPs1).toContain("Remove-Item Env:ALM_API_TOKEN");
    expect(joinPs1).toContain("Remove-Item Env:ALM_API_TOKEN");
    expect(commonPs1).toContain("Read-Host -AsSecureString");
  });

  it("check the Node version before running TypeScript", () => {
    expect(commonPs1).toMatch(/\$major -lt 22 -or \(\$major -eq 22 -and \$minor -lt 18\)/);
    for (const name of ["setup.ps1", "join.ps1", "use-agent.ps1", "dashboard-token.ps1"] as const) expect(scripts[name]).toContain("Assert-AlmNode");
  });

  it("the runbook covers all six beats and names no secret", () => {
    for (const beat of ["Beat 1", "Beat 2", "Beat 3", "Beat 4", "Beat 5", "Beat 6"]) expect(demoDoc).toContain(`## ${beat}`);
    expect(demoDoc).not.toMatch(/alm_[A-Za-z0-9_-]{16,}/);
    // Fencing goes through the product CLI (#44); the driver has no fence command of its own.
    expect(demoDoc).toContain("alm fence path:examples/demo/sandbox/notes.md $t1");
    expect(demoDoc).not.toContain("alm-demo fence");
  });
});
