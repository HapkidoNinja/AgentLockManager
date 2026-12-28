import { describe, expect, it } from "vitest";
import { runCli } from "../src/client/cli";
import { formatDoctor, runDoctor, type DoctorCheck, type DoctorSettings } from "../src/client/doctor";

// docs/issues/082: `alm doctor`. A fake service behind `fetch` plays a healthy deployment, then
// each seeded misconfiguration; the doctor must name it (check, problem and fix) and exit non-zero.
// tests/runtime-operator/doctor.test.ts runs the same checks against the real Worker.

const GOOD: DoctorSettings = { baseUrl: "https://alm.example.test", workspace: "ws", token: "alm_agent" };

interface Service {
  hosted?: boolean;
  /** Token -> role. Unknown tokens get 401. */
  tokens?: Record<string, "agent" | "admin">;
  github?: boolean;
  mergeGate?: string;
  requireGithubBinding?: boolean;
  noMcp?: boolean;
  secured?: boolean;
  /** Replaces every reply. */
  network?: () => never;
}

function fakeService(s: Service = {}) {
  const tokens = s.tokens ?? { alm_agent: "agent", alm_admin: "admin" };
  const sent: { url: string; auth: string | null; body?: any }[] = [];
  const released: string[] = [];
  const fetch = async (input: string, init?: RequestInit): Promise<Response> => {
    if (s.network) s.network();
    const url = new URL(input);
    const auth = new Headers(init?.headers).get("authorization");
    sent.push({ url: input, auth, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    if (url.pathname === "/health") return Response.json({ service: "agent-lock-manager", version: "0.1.0", secured: s.secured ?? true });
    if (url.pathname === "/github/webhook") return s.github === false ? Response.json({ error: "not_found" }, { status: 404 }) : Response.json({ error: "method_not_allowed" }, { status: 405 });
    if (s.hosted && /^\/(v1\/workspaces|mcp\/[^/]+$)/.test(url.pathname)) return Response.json({ error: "not_found" }, { status: 404 });
    const role = tokens[auth?.replace(/^Bearer /, "") ?? ""];
    if (url.pathname.startsWith("/mcp/")) {
      if (s.noMcp) return new Response("not found", { status: 404 });
      if (!role) return Response.json({ error: "unauthorized" }, { status: 401 });
      return new Response(`event: message\ndata: {"result":{"tools":[{"name":"claim"},{"name":"heartbeat"}]},"jsonrpc":"2.0","id":1}\n\n`, { headers: { "content-type": "text/event-stream" } });
    }
    const m = url.pathname.match(/^\/v1\/(?:tenants\/[^/]+\/)?workspaces\/([^/]+)\/(.+)$/);
    if (!m) return Response.json({ error: "not_found" }, { status: 404 });
    if (!role) return Response.json({ error: "unauthorized" }, { status: 401 });
    const op = `${init?.method ?? "GET"} ${m[2]}`;
    if (op === "GET settings") return Response.json({ pathCase: "sensitive", mergeGate: s.mergeGate ?? "off", requireGithubBinding: s.requireGithubBinding ?? false });
    if (role !== "agent") return Response.json({ error: "forbidden" }, { status: 403 });
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    if (op === "POST heartbeat") return Response.json([]);
    if (op === "POST claim") return Response.json({ status: "granted", lease: { id: "lease-1", key: body.key, agentId: "agent-1", fencingToken: 42 } });
    if (op === "POST release") {
      released.push(body.leaseId);
      return Response.json({ released: true });
    }
    return Response.json({ error: "not_found" }, { status: 404 });
  };
  return { fetch, sent, released };
}

async function doctor(settings: DoctorSettings, service: Service = {}) {
  const fake = fakeService(service);
  const checks = await runDoctor(settings, { fetch: fake.fetch, newId: () => "fixed" });
  return { checks, fake, by: (name: string) => checks.find((c) => c.name === name)! };
}

const failed = (checks: DoctorCheck[]) => checks.filter((c) => c.status === "fail").map((c) => c.name);

function netError(code: string): never {
  throw new TypeError("fetch failed", { cause: Object.assign(new Error(code), { code }) });
}

describe("alm doctor", () => {
  it("passes a healthy setup, claiming and releasing a canary key", async () => {
    const { checks, fake, by } = await doctor(GOOD);
    expect(checks.map((c) => [c.name, c.status])).toEqual([
      ["url", "ok"],
      ["tls", "ok"],
      ["workspace", "ok"],
      ["token", "ok"],
      ["mcp", "ok"],
      ["github", "ok"],
      ["canary", "ok"],
    ]);
    expect(by("canary").detail).toContain("path:~alm-doctor/fixed");
    expect(by("canary").detail).toContain("fencing token 42");
    expect(fake.released).toEqual(["lease-1"]);
    expect(fake.sent.find((s) => s.url.endsWith("/claim"))!.body).toMatchObject({ key: "path:~alm-doctor/fixed", mode: "exclusive", ttlMs: 60_000 });
  });

  // ----- The five seeded misconfigurations (issue 082 acceptance), and more -----

  it("seeded 1: names an unreachable URL", async () => {
    const { checks, by } = await doctor(GOOD, { network: () => netError("ECONNREFUSED") });
    expect(failed(checks)).toEqual(["url"]);
    expect(by("url").detail).toBe("cannot reach https://alm.example.test (ECONNREFUSED).");
    expect(by("url").fix).toContain("Check ALM_URL");
    expect(checks.filter((c) => c.name !== "url").every((c) => c.status === "skip")).toBe(true);
  });

  it("seeded 2: names a TLS failure", async () => {
    const { checks, by } = await doctor(GOOD, { network: () => netError("CERT_HAS_EXPIRED") });
    expect(failed(checks)).toEqual(["tls"]);
    expect(by("tls").detail).toContain("TLS handshake with alm.example.test failed (CERT_HAS_EXPIRED)");
  });

  it("seeded 2b: refuses plain http to a remote host, and never sends the token over it", async () => {
    const { checks, by, fake } = await doctor({ ...GOOD, baseUrl: "http://alm.example.test" });
    expect(failed(checks)).toEqual(["tls"]);
    expect(by("tls").detail).toContain("plain http");
    expect(by("tls").fix).toContain("https://alm.example.test");
    expect(fake.sent.every((s) => s.auth === null)).toBe(true);
  });

  it("seeded 3: names an admin token used where an agent token belongs", async () => {
    const { checks, by } = await doctor({ ...GOOD, token: "alm_admin" });
    expect(failed(checks)).toEqual(["token"]);
    expect(by("token").detail).toContain("admin token, not an agent token");
    expect(by("token").fix).toContain("Register an agent");
    expect(by("workspace").status).toBe("ok");
    expect(by("canary").status).toBe("skip");
  });

  it("seeded 4: names a token the workspace refuses (another workspace's, revoked or expired)", async () => {
    const { checks, by } = await doctor({ ...GOOD, token: "alm_other_workspace" });
    expect(failed(checks)).toEqual(["token"]);
    expect(by("token").detail).toContain("refused ALM_TOKEN for workspace ws");
    expect(by("token").fix).toContain("ALM_WORKSPACE and ALM_TENANT");
  });

  it("seeded 5: names a hosted deployment reached without ALM_TENANT", async () => {
    const { checks, by } = await doctor(GOOD, { hosted: true });
    expect(failed(checks)).toEqual(["workspace"]);
    expect(by("workspace").detail).toContain("does not serve workspaces outside a tenant");
    expect(by("workspace").fix).toBe("export ALM_TENANT=<your tenant id>.");
    // With the tenant set, the same deployment passes.
    const fixed = await doctor({ ...GOOD, tenant: "acme" }, { hosted: true });
    expect(failed(fixed.checks)).toEqual([]);
    expect(fixed.fake.sent.some((s) => s.url === "https://alm.example.test/mcp/acme/ws")).toBe(true);
  });

  it("seeded 6: names a broken MCP endpoint", async () => {
    const { checks, by } = await doctor(GOOD, { noMcp: true });
    expect(failed(checks)).toEqual(["mcp"]);
    expect(by("mcp").detail).toBe("no MCP endpoint at https://alm.example.test/mcp/ws (HTTP 404).");
  });

  it("seeded 7: names a URL that is not the service, or that has a path", async () => {
    const notAlm = await runDoctor(GOOD, { fetch: async () => new Response("<html>", { status: 200 }) });
    expect(failed(notAlm)).toEqual(["url"]);
    expect(notAlm[0].detail).toContain("not as Agent Lock Manager");
    const withPath = await doctor({ ...GOOD, baseUrl: "https://alm.example.test/mcp/ws" });
    expect(failed(withPath.checks)).toEqual(["url"]);
    expect(withPath.by("url").fix).toBe("Set ALM_URL to the origin only: https://alm.example.test.");
    expect(withPath.fake.sent).toHaveLength(0);
  });

  it("seeded 8: names missing settings and the wrong kind of credential, without calling the service with them", async () => {
    expect(failed((await doctor({ ...GOOD, baseUrl: undefined })).checks)).toEqual(["url"]);
    const noToken = await doctor({ ...GOOD, token: undefined });
    expect(failed(noToken.checks)).toEqual(["token"]);
    expect(noToken.by("token").detail).toBe("ALM_TOKEN is not set.");
    expect(failed((await doctor({ ...GOOD, workspace: undefined })).checks)).toEqual(["workspace"]);
    for (const workspace of ["bad/name", ".", ".."]) expect(failed((await doctor({ ...GOOD, workspace })).checks), workspace).toEqual(["workspace"]);
    expect((await doctor({ ...GOOD, token: "almt_tenantcred" })).by("token").detail).toContain("tenant administrator's credential");
    const operator = await doctor({ ...GOOD, token: "0123abcd".repeat(8) });
    expect(operator.by("token").detail).toContain("operator secret");
    expect(operator.fake.sent.every((s) => s.auth === null)).toBe(true);
  });

  it("warns about a deployment without the GitHub App, and fails when the workspace requires one", async () => {
    const off = await doctor(GOOD, { github: false });
    expect(off.by("github").status).toBe("warn");
    expect(failed(off.checks)).toEqual([]);
    const required = await doctor(GOOD, { github: false, mergeGate: "required" });
    expect(failed(required.checks)).toEqual(["github"]);
    expect(required.by("github").detail).toContain("mergeGate required");
  });

  it("with requireGithubBinding on: fails without the GitHub App, and warns about the binding with it", async () => {
    const noApp = await doctor(GOOD, { github: false, requireGithubBinding: true });
    expect(failed(noApp.checks)).toEqual(["github"]);
    expect(noApp.by("github").detail).toContain("requireGithubBinding");
    const withApp = await doctor(GOOD, { requireGithubBinding: true });
    expect(failed(withApp.checks)).toEqual([]);
    expect(withApp.by("github")).toMatchObject({ status: "warn" });
    expect(withApp.by("github").fix).toContain("meta.github");
  });

  it("flags open mode: a warning on localhost, a failure elsewhere", async () => {
    expect((await doctor(GOOD, { secured: false })).by("tls").status).toBe("fail");
    const local = await doctor({ ...GOOD, baseUrl: "http://localhost:8787" }, { secured: false });
    expect(local.by("tls").status).toBe("warn");
    expect(failed(local.checks)).toEqual([]);
  });

  it("prints one line per check, each failure with its fix, and exits 1 on any failure", async () => {
    const { checks } = await doctor({ ...GOOD, token: "alm_admin" });
    const text = formatDoctor(checks);
    const fail = text.split("\n").filter((l) => l.startsWith("FAIL"));
    expect(fail).toHaveLength(1);
    expect(fail[0]).toMatch(/^FAIL  token +ALM_TOKEN is an admin token.* Fix: Register an agent/);
    expect(text).toContain("alm doctor: 1 check(s) failed.");

    const out: string[] = [];
    const io = (token: string) => ({
      env: { ALM_URL: GOOD.baseUrl, ALM_WORKSPACE: "ws", ALM_TOKEN: token },
      stdout: (t: string) => void out.push(t),
      stderr: () => undefined,
      runCommand: async () => 0,
      fetch: fakeService().fetch,
    });
    expect(await runCli(["doctor"], io("alm_admin"))).toBe(1);
    expect(await runCli(["doctor"], io("alm_agent"))).toBe(0);
    expect(out.join("")).toContain("alm doctor: all checks passed.");
    out.length = 0;
    expect(await runCli(["doctor", "--json"], io("alm_admin"))).toBe(1);
    expect(JSON.parse(out.join("")).failed).toEqual(["token"]);
    out.length = 0;
    // The agent holds a key with a hidden character, from before issue 156: it shows as in every other message of alm.
    const holding = (input: string, init?: RequestInit) =>
      input.endsWith("/claim") ? Promise.resolve(Response.json({ status: "rank_violation", highestHeld: { key: "db\u00ADx", rank: 1 } })) : fakeService().fetch(input, init);
    expect(await runCli(["doctor"], { ...io("alm_agent"), fetch: holding })).toBe(0);
    expect(out.join("")).toContain("not claimed: you hold db<U+00AD>x, which");
    expect(out.join("")).toMatch(/\nalm: characters that people cannot see are shown as codes, such as <U\+00AD>\n$/);
    out.length = 0;
    await runCli(["doctor", "--json"], { ...io("alm_agent"), fetch: holding });
    expect(out.join("")).toContain("you hold db\\u00adx, which");
    // doctor needs no URL to run: it reports the missing one itself.
    expect(await runCli(["doctor"], { ...io("alm_agent"), env: {} })).toBe(1);
  });
});
