import { describe, expect, it } from "vitest";
import { LIMITS } from "../src/core/limits";
import type { Env } from "../src/do/coordinator";
import { signWebhookBody } from "../src/github/signature";
import { handleGitHubWebhook, tasksFor } from "../src/github/webhook";
import { addSignatureFailure, HOUR_MS, MAX_SIGNATURE_FAILURES_PER_HOUR, type SignatureFailures } from "../src/ops/signature-failures";
import { eventOf, fixture, HEAD_SHA, REPO, type FixtureName } from "./github-fixtures";

// The webhook route in the Worker (docs/issues/007), run in Node against a fake Coordinator
// namespace. End-to-end runs through the real Durable Object are in tests/runtime-operator.

const SECRET = "test-webhook-secret";
const ORIGIN = "https://alm.example.test";

function fakeEnv(over: Partial<Env> = {}) {
  const calls: { workspace: string; method: string; args: unknown[] }[] = [];
  const namespace = {
    idFromName: (name: string) => ({ name }),
    get: (id: { name: string }) => ({
      githubTrack: async (...args: unknown[]) => void calls.push({ workspace: id.name, method: "githubTrack", args }),
      githubForget: async (...args: unknown[]) => void calls.push({ workspace: id.name, method: "githubForget", args }),
      githubForgetInstallation: async (...args: unknown[]) => (calls.push({ workspace: id.name, method: "githubForgetInstallation", args }), 1),
    }),
  };
  // The tenant registry: `installations` maps an installation id to the tenant that owns it and the workspaces that tenant has.
  const installations = new Map<number, { tenantId: string; status: "active" | "suspended"; workspaces: string[] }>();
  const registryCalls: string[] = [];
  const registry = {
    idFromName: (name: string) => ({ name }),
    get: () => ({
      githubSignatureFailed: async () => void registryCalls.push("signatureFailed"),
      githubInstallationCreated: async (installationId: number) => (registryCalls.push(`created ${installationId}`), { ok: true, value: { status: "pending" } }),
      githubInstallationDeleted: async (installationId: number) => (registryCalls.push(`deleted ${installationId}`), { ok: true, value: {} }),
      githubBinding: async (installationId: number) => {
        const t = installations.get(installationId);
        return t ? { installationId, ...t } : undefined;
      },
      githubTarget: async (installationId: number, workspace: string) => {
        const t = installations.get(installationId);
        return t ? { tenantId: t.tenantId, status: t.status, workspace: t.workspaces.includes(workspace) } : undefined;
      },
    }),
  };
  const env = {
    COORDINATOR: namespace as unknown as Env["COORDINATOR"],
    TENANTS: registry as unknown as Env["TENANTS"],
    GITHUB_WEBHOOK_SECRET: SECRET,
    GITHUB_APP_ID: "12345",
    GITHUB_APP_PRIVATE_KEY: "unused here: the Worker never calls GitHub",
    ...over,
  } as Env;
  return { env, calls, installations, registryCalls };
}

async function deliver(env: Env, event: string, payload: unknown, opts: { secret?: string; signature?: string | null; origin?: string } = {}) {
  const body = typeof payload === "string" ? payload : JSON.stringify(payload);
  const headers: Record<string, string> = { "content-type": "application/json", "x-github-event": event, "x-github-delivery": "d-1" };
  const signature = opts.signature === undefined ? await signWebhookBody(opts.secret ?? SECRET, body) : opts.signature;
  if (signature !== null) headers["x-hub-signature-256"] = signature;
  const res = await handleGitHubWebhook(new Request(`${opts.origin ?? ORIGIN}/github/webhook`, { method: "POST", headers, body }), env);
  return { status: res.status, body: (await res.json()) as any };
}

const send = (env: Env, name: FixtureName, agentId = "agent-a") => deliver(env, eventOf(name), fixture(name, agentId));

describe("webhook authentication", () => {
  it("does not exist until the App's secrets are set", async () => {
    for (const missing of ["GITHUB_WEBHOOK_SECRET", "GITHUB_APP_ID", "GITHUB_APP_PRIVATE_KEY"] as const) {
      const { env } = fakeEnv({ [missing]: undefined });
      expect((await send(env, "pull_request.opened")).status).toBe(404);
    }
  });

  it("refuses unsigned, wrongly signed and non-POST deliveries before reading them", async () => {
    const { env, calls } = fakeEnv();
    expect((await deliver(env, "pull_request", fixture("pull_request.opened"), { signature: null })).status).toBe(401);
    expect((await deliver(env, "pull_request", fixture("pull_request.opened"), { secret: "wrong" })).status).toBe(401);
    expect((await deliver(env, "pull_request", "{not json", { signature: "sha256=" + "0".repeat(64) })).status).toBe(401);
    const get = await handleGitHubWebhook(new Request(`${ORIGIN}/github/webhook`), env);
    expect(get.status).toBe(405);
    expect(calls).toEqual([]);
  });

  it("refuses oversized bodies, by Content-Length or as they stream, and signed bodies that are not JSON", async () => {
    const { env, calls } = fakeEnv();
    const declared = await handleGitHubWebhook(
      new Request(`${ORIGIN}/github/webhook`, { method: "POST", headers: { "content-length": String(LIMITS.webhookBytes + 1) }, body: "x" }),
      env,
    );
    expect(declared.status).toBe(413);
    expect(await declared.json()).toMatchObject({ error: "payload_too_large", field: "body" });

    // No length header: the shared reader counts bytes as they arrive and stops past the cap.
    const chunk = new Uint8Array(64 * 1024).fill(0x20);
    let sent = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(c) {
        if (sent > LIMITS.webhookBytes) return c.close();
        sent += chunk.byteLength;
        c.enqueue(chunk);
      },
    });
    const streamed = await handleGitHubWebhook(new Request(`${ORIGIN}/github/webhook`, { method: "POST", body: stream, duplex: "half" } as RequestInit), env);
    expect(streamed.status).toBe(413);

    expect((await deliver(env, "pull_request", "{not json")).status).toBe(400);
    expect(calls).toEqual([]);
  });

  it("accepts a signed delivery larger than the API's 64 KiB body cap", async () => {
    const { env, calls } = fakeEnv();
    const payload = fixture("pull_request.opened") as any;
    payload.pull_request.body = `${payload.pull_request.body ?? ""}\n\n${"Long description. ".repeat(6000)}`;
    expect(JSON.stringify(payload).length).toBeGreaterThan(LIMITS.bodyBytes);
    const res = await deliver(env, "pull_request", payload);
    expect(res.status).toBe(202);
    expect(calls.map((c) => c.method)).toEqual(["githubTrack"]);
  });

  it("ignores whitespace around the stored secret", async () => {
    const { env } = fakeEnv({ GITHUB_WEBHOOK_SECRET: `${SECRET}\r\n` });
    expect((await send(env, "ping")).status).toBe(200);
  });

  it("answers GitHub's ping", async () => {
    const { env, calls } = fakeEnv();
    expect(await send(env, "ping")).toEqual({ status: 200, body: { ok: true, event: "ping" } });
    expect(calls).toEqual([]);
  });
});

describe("webhook routing", () => {
  it("hands an opened pull request to its workspace's Coordinator with what the check needs", async () => {
    const { env, calls } = fakeEnv();
    const res = await send(env, "pull_request.opened");
    expect(res).toEqual({ status: 202, body: { ok: true, event: "pull_request", action: "opened", tasks: 1 } });
    expect(calls).toEqual([
      {
        workspace: "example-org.example-repo",
        method: "githubTrack",
        args: [
          {
            ref: { workspace: "example-org.example-repo", repoId: REPO.id, repo: REPO.fullName, number: 7, installationId: REPO.installationId },
            facts: {
              number: 7, state: "open", headSha: HEAD_SHA, headRef: "alm/agent-a/api-client", author: "agent-a-bot[bot]",
              changedFiles: 3, agent: { source: "branch", agentId: "agent-a" }, fences: [],
            },
            detailsUrl: `${ORIGIN}/dashboard/example-org.example-repo`,
          },
          "default", // the tenant the Coordinator checks against its own (docs/issues/049)
        ],
      },
    ]);
  });

  it("checks again on synchronize, reopened, edited and ready_for_review, and ignores other actions", async () => {
    const { env, calls } = fakeEnv();
    for (const action of ["synchronize", "reopened", "edited", "ready_for_review", "labeled", "assigned"]) {
      await deliver(env, "pull_request", { ...fixture("pull_request.opened"), action });
    }
    expect(calls.map((c) => c.method)).toEqual(["githubTrack", "githubTrack", "githubTrack", "githubTrack"]);
  });

  it("forgets a closed pull request", async () => {
    const { env, calls } = fakeEnv();
    await send(env, "pull_request.closed");
    expect(calls).toEqual([{ workspace: "example-org.example-repo", method: "githubForget", args: [REPO.id, 7, "default"] }]);
  });

  it("re-runs on check_suite and check_run re-requests, fetching the pull request afresh", async () => {
    const { env, calls } = fakeEnv();
    await send(env, "check_suite.rerequested");
    await send(env, "check_run.rerequested");
    for (const c of calls) {
      expect(c.method).toBe("githubTrack");
      expect(c.args[0]).toEqual({
        ref: { workspace: "example-org.example-repo", repoId: REPO.id, repo: REPO.fullName, number: 7, installationId: REPO.installationId },
        detailsUrl: `${ORIGIN}/dashboard/example-org.example-repo`,
      });
    }
    expect(calls).toHaveLength(2);
  });

  it("ignores check_suite.requested, other apps' check runs, and unrelated events", async () => {
    const { env, calls } = fakeEnv();
    await deliver(env, "check_suite", { ...fixture("check_suite.rerequested"), action: "requested" });
    const other = fixture("check_run.rerequested");
    other.check_run.name = "Some other check";
    await deliver(env, "check_run", other);
    const res = await deliver(env, "issues", { action: "opened", repository: fixture("pull_request.opened").repository, installation: { id: 4242 } });
    expect(res).toMatchObject({ status: 202, body: { tasks: 0, note: "issues events need no check" } });
    expect(calls).toEqual([]);
  });

  it("uses GITHUB_WORKSPACES and skips repositories it does not list", async () => {
    const listed = fakeEnv({ GITHUB_WORKSPACES: JSON.stringify({ "example-org/example-repo": "team" }) });
    await send(listed.env, "pull_request.opened");
    expect(listed.calls[0].workspace).toBe("team");

    const unlisted = fakeEnv({ GITHUB_WORKSPACES: JSON.stringify({ "other/repo": "team" }) });
    expect((await send(unlisted.env, "pull_request.opened")).body).toMatchObject({ tasks: 0, note: "repository not mapped to a workspace" });
    expect(unlisted.calls).toEqual([]);

    const broken = fakeEnv({ GITHUB_WORKSPACES: "{oops" });
    expect((await send(broken.env, "pull_request.opened")).status).toBe(500);
  });

  it("leaves out details_url for a non-https origin", () => {
    const { tasks } = tasksFor("pull_request", fixture("pull_request.opened"), {}, "http://localhost:8787");
    expect(tasks[0]).toMatchObject({ kind: "track" });
    expect((tasks[0] as any).request.detailsUrl).toBeUndefined();
  });

  it("tolerates payloads without a repository or installation", () => {
    expect(tasksFor("pull_request", { action: "opened" }, {}, ORIGIN)).toEqual({ tasks: [], note: "no repository or installation in payload" });
  });
});

// Tenants (docs/issues/049): the installation that sent a delivery decides which tenant's workspaces it may reach.
describe("webhook routing by tenant", () => {
  const WS = "example-org.example-repo";
  const INSTALLATION = REPO.installationId;

  it("sends an installation a tenant owns to that tenant's workspace of the derived name, and names the tenant to the Coordinator", async () => {
    const { env, calls, installations } = fakeEnv();
    installations.set(INSTALLATION, { tenantId: "acme", status: "active", workspaces: [WS] });
    const res = await send(env, "pull_request.opened");
    expect(res.body).toMatchObject({ tasks: 1 });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ workspace: `acme:${WS}`, method: "githubTrack" });
    expect(calls[0].args[1]).toBe("acme");
    expect((calls[0].args[0] as any).detailsUrl).toBe(`${ORIGIN}/dashboard/acme/${WS}`);
  });

  it("forgets a closed pull request in the tenant's workspace only", async () => {
    const { env, calls, installations } = fakeEnv();
    installations.set(INSTALLATION, { tenantId: "acme", status: "active", workspaces: [WS] });
    await send(env, "pull_request.closed");
    expect(calls).toEqual([{ workspace: `acme:${WS}`, method: "githubForget", args: [REPO.id, 7, "acme"] }]);
  });

  it("never reaches the default tenant's workspace of the same name, or another tenant's", async () => {
    const { env, calls, installations } = fakeEnv();
    // The tenant has no workspace for this repository: nothing is tracked anywhere, not even in the default tenant's "example-org.example-repo".
    installations.set(INSTALLATION, { tenantId: "acme", status: "active", workspaces: [] });
    expect((await send(env, "pull_request.opened")).body).toMatchObject({ tasks: 0, note: "repository not mapped to a workspace of the tenant" });
    expect(calls).toEqual([]);
  });

  it("ignores GITHUB_WORKSPACES for a tenant's installation, so the operator's mapping cannot point a tenant at a workspace outside it", async () => {
    const { env, calls, installations } = fakeEnv({ GITHUB_WORKSPACES: JSON.stringify({ "example-org/example-repo": "victim-team" }) });
    installations.set(INSTALLATION, { tenantId: "acme", status: "active", workspaces: [WS] });
    await send(env, "pull_request.opened");
    expect(calls.map((c) => c.workspace)).toEqual([`acme:${WS}`]);
  });

  it("does nothing for a suspended tenant", async () => {
    const { env, calls, installations } = fakeEnv();
    installations.set(INSTALLATION, { tenantId: "acme", status: "suspended", workspaces: [WS] });
    expect((await send(env, "pull_request.opened")).body).toMatchObject({ tasks: 0, note: "tenant suspended" });
    expect(calls).toEqual([]);
  });

  it("keeps an unowned installation in the default tenant, as before tenants, unless the deployment requires an owner", async () => {
    const legacy = fakeEnv();
    await send(legacy.env, "pull_request.opened");
    expect(legacy.calls[0]).toMatchObject({ workspace: WS });
    expect(legacy.calls[0].args[1]).toBe("default");

    const strict = fakeEnv({ GITHUB_REQUIRE_TENANT: "true" });
    const res = await send(strict.env, "pull_request.opened");
    expect(res).toMatchObject({ status: 403, body: { error: "unknown_installation" } });
    expect(strict.calls).toEqual([]);
  });

  it("still lets a tenant's own installation through when the deployment requires an owner", async () => {
    const { env, calls, installations } = fakeEnv({ GITHUB_REQUIRE_TENANT: "true" });
    installations.set(INSTALLATION, { tenantId: "acme", status: "active", workspaces: [WS] });
    expect((await send(env, "pull_request.opened")).status).toBe(202);
    expect(calls).toHaveLength(1);
  });

  it("decides by the installation, so another installation's delivery for the same repository goes to its own tenant", async () => {
    const { env, calls, installations } = fakeEnv();
    installations.set(INSTALLATION, { tenantId: "acme", status: "active", workspaces: [WS] });
    installations.set(9999, { tenantId: "beta", status: "active", workspaces: [WS] });
    const payload = fixture("pull_request.opened");
    payload.installation.id = 9999;
    await deliver(env, "pull_request", payload);
    expect(calls.map((c) => c.workspace)).toEqual([`beta:${WS}`]);
  });

  it("maps the repository by name only for a valid derived workspace", () => {
    const tenant = { tenantId: "acme", workspace: undefined };
    expect(tasksFor("pull_request", fixture("pull_request.opened"), {}, ORIGIN, tenant)).toEqual({ tasks: [], note: "repository not mapped to a workspace of the tenant" });
  });
});

describe("installation events (docs/issues/076)", () => {
  const WS = "example-org.example-repo";

  it("an uninstall forgets the watches in every workspace of the tenant, then unbinds", async () => {
    const { env, calls, installations, registryCalls } = fakeEnv();
    installations.set(REPO.installationId, { tenantId: "acme", status: "suspended", workspaces: [WS, "renamed"] });
    expect(await send(env, "installation.deleted")).toEqual({ status: 202, body: { ok: true, event: "installation", action: "deleted", forgotten: 2 } });
    expect(calls).toEqual([`acme:${WS}`, "acme:renamed"].map((workspace) => ({ workspace, method: "githubForgetInstallation", args: [REPO.installationId, undefined, "acme"] })));
    expect(registryCalls).toEqual([`deleted ${REPO.installationId}`]);
  });

  it("a repository removal names the repositories, and unbinds nothing", async () => {
    const { env, calls, installations, registryCalls } = fakeEnv();
    installations.set(REPO.installationId, { tenantId: "acme", status: "active", workspaces: [WS] });
    expect((await send(env, "installation_repositories.removed")).status).toBe(202);
    expect(calls).toEqual([{ workspace: `acme:${WS}`, method: "githubForgetInstallation", args: [REPO.installationId, [REPO.id], "acme"] }]);
    expect(registryCalls).toEqual([]);
  });

  it("an installation no tenant owns reaches the default tenant only where a tenant is not required", async () => {
    const open = fakeEnv();
    await send(open.env, "installation.deleted");
    expect(open.calls).toEqual([{ workspace: WS, method: "githubForgetInstallation", args: [REPO.installationId, undefined, "default"] }]);
    const strict = fakeEnv({ GITHUB_REQUIRE_TENANT: "true" });
    expect((await send(strict.env, "installation.deleted")).status).toBe(202);
    expect(strict.calls).toEqual([]);
  });

  it("an install is recorded with the registry; other actions and malformed payloads do nothing", async () => {
    const { env, calls, registryCalls } = fakeEnv();
    expect((await send(env, "installation.created")).body).toMatchObject({ installation: "pending" });
    expect(registryCalls).toEqual(["created 4343"]);
    for (const action of ["suspend", "unsuspend", "new_permissions_accepted"]) {
      expect((await deliver(env, "installation", { ...fixture("installation.deleted"), action })).body.note).toContain("needs no action");
    }
    expect((await deliver(env, "installation_repositories", { ...fixture("installation_repositories.removed"), action: "added" })).body.note).toContain("needs no action");
    expect((await deliver(env, "installation", { action: "deleted" })).body.note).toBe("no installation in payload");
    expect(calls).toEqual([]);
    expect(registryCalls).toHaveLength(1);
  });
});

describe("signature failures (docs/issues/076)", () => {
  /** Feeds failures at the given times and returns the times that alerted. */
  function alertsAt(times: number[]): number[] {
    let state: SignatureFailures | undefined;
    return times.filter((t) => {
      const r = addSignatureFailure(state, t);
      state = r.alert ? { ...r.state, alertedAt: t } : r.state;
      return r.alert;
    });
  }
  const every = (ms: number, n: number) => Array.from({ length: n }, (_, i) => i * ms);

  it("alerts on the 11th failure within an hour, not the 10th, and once an hour while it goes on", () => {
    expect(alertsAt(every(1000, MAX_SIGNATURE_FAILURES_PER_HOUR))).toEqual([]);
    expect(alertsAt(every(1000, 200))).toEqual([10_000]);
    expect(alertsAt(every(60_000, 121))).toEqual([10 * 60_000, 70 * 60_000]);
  });

  it("counts a sliding hour, so failures either side of a clock hour add up and slow ones never do", () => {
    const burst = [...every(1000, 6).map((t) => t + HOUR_MS - 6000), ...every(1000, 6).map((t) => t + HOUR_MS)];
    expect(alertsAt(burst)).toHaveLength(1);
    expect(alertsAt(every(HOUR_MS / 10 + 1, 100))).toEqual([]);
  });

  it("still answers 401 when the count cannot be kept, and stops asking the registry in a flood", async () => {
    const broken = { idFromName: () => ({}), get: () => ({ githubSignatureFailed: () => Promise.reject(new Error("injected")) }) };
    expect((await deliver(fakeEnv({ TENANTS: broken as unknown as Env["TENANTS"] }).env, "pull_request", "{}", { signature: null })).status).toBe(401);
    const { env, registryCalls } = fakeEnv();
    for (let i = 0; i < 60; i++) expect((await deliver(env, "pull_request", "{}", { signature: null })).status).toBe(401);
    expect(registryCalls.length).toBeGreaterThan(MAX_SIGNATURE_FAILURES_PER_HOUR);
    expect(registryCalls.length).toBeLessThanOrEqual(3 * MAX_SIGNATURE_FAILURES_PER_HOUR);
  });
});
