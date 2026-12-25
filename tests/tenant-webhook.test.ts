import { describe, expect, it, vi } from "vitest";
import { checkOperatorReason, InputError } from "../src/core/limits";
import { MemoryTenantStore, TENANT_EVENTS, TenantDirectory, TenantError, type TenantCaller } from "../src/core/tenancy";
import { signingSecrets, WEBHOOK_EVENTS, WEBHOOK_LIMITS, type WebhookDelivery } from "../src/core/tenant-webhook";
import { signWebhook, verifyWebhook, WEBHOOK_HEADERS, WEBHOOK_MAX_SKEW_MS } from "../src/core/webhook-protocol";
import { postOnce, type FetchLike } from "../src/do/outbound";
import { deliverDue, send, WEBHOOK_LANES } from "../src/do/tenant-webhook";

// The tenant security webhook and the operator's reason (docs/issues/074): the rules, in Node, with a fake clock and a
// fake endpoint. Through the real Worker, registry and alarm: tests/runtime-operator/security-webhook.test.ts.

const OPERATOR: TenantCaller = { role: "operator" };
const URL_A = "https://hooks.example.com/a/s3cr3t-path";
const URL_B = "https://hooks.example.org/b";
const admin = (tenantId = "acme", credentialHash = `h-${tenantId}`): TenantCaller => ({ role: "tenant_admin", tenantId, credentialHash });

function setup(...tenants: string[]) {
  const clock = { now: 1_000_000 };
  const store = new MemoryTenantStore();
  const dir = new TenantDirectory(store, () => clock.now);
  for (const id of tenants.length ? tenants : ["acme"]) {
    dir.createTenant({ id, reason: "why", enrollment: { id: `code-${id}`, hash: `e-${id}` } }, OPERATOR);
    dir.redeemEnrollment(id, `e-${id}`, `h-${id}`, `r-${id}`);
  }
  return { clock, store, dir };
}
/** Sets the webhook and takes its own `webhook_set` notice out of the way. */
function hooked(...tenants: string[]) {
  const s = setup(...tenants);
  for (const id of tenants.length ? tenants : ["acme"]) s.dir.setWebhook(id, URL_A, `secret-${id}`, admin(id));
  drain(s.dir);
  return s;
}
function drain(dir: TenantDirectory): WebhookDelivery[] {
  const sent: WebhookDelivery[] = [];
  for (let d = dir.takeDelivery(new Set()); d; d = dir.takeDelivery(new Set())) {
    sent.push(d);
    dir.settleDelivery(d.body.id, { ok: true });
  }
  return sent;
}
const failure = (fn: () => unknown): { code: string; field?: string; message: string } | undefined => {
  try {
    fn();
  } catch (err) {
    if (err instanceof TenantError || err instanceof InputError) return { code: err.code, message: err.message, ...(err instanceof InputError ? { field: err.field } : {}) };
    throw err;
  }
  return undefined;
};

describe("the operator's reason", () => {
  const ACTIONS: Record<string, (dir: TenantDirectory, reason: unknown, by: TenantCaller) => unknown> = {
    createTenant: (d, reason, by) => d.createTenant({ id: "new", reason, enrollment: { id: "c", hash: "e" } }, by),
    reissueEnrollment: (d, reason, by) => d.reissueEnrollment("acme", { id: "c", hash: "e" }, by, reason),
    suspend: (d, reason, by) => d.setStatus("acme", "suspended", by, reason),
    resume: (d, reason, by) => d.setStatus("acme", "active", by, reason),
    setLimits: (d, reason, by) => d.setLimits("acme", { workspaces: 3 }, by, reason),
    bindInstallation: (d, reason, by) => d.bindInstallation("acme", 1, by, reason),
    unbindInstallation: (d, reason, by) => d.unbindInstallation("acme", 1, by, reason),
    deleteTenant: (d, reason, by) => d.beginTenantDeletion("acme", by, reason),
  };

  it.each(Object.entries(ACTIONS))("%s refuses a missing or blank one and changes nothing, in open mode too", (_name, act) => {
    const { dir } = hooked();
    const before = [dir.listTenants(OPERATOR), dir.events("acme", 0, OPERATOR)];
    for (const by of [OPERATOR, { role: "open" } as TenantCaller]) {
      for (const reason of [undefined, null, "", "   ", "\t\n"]) {
        expect(failure(() => act(dir, reason, by)), JSON.stringify(reason)).toMatchObject({ code: "invalid_input", field: "reason", message: expect.stringMatching(/^reason is required/) });
      }
    }
    expect([dir.listTenants(OPERATOR), dir.events("acme", 0, OPERATOR)]).toEqual(before);
  });

  it("is not asked of a caller who may not do it, who is refused as before", () => {
    const { dir } = hooked();
    for (const [name, act] of Object.entries(ACTIONS)) {
      expect(failure(() => act(dir, undefined, admin("acme", "wrong")))?.code, name).toBe(name === "deleteTenant" ? "unauthorized" : "forbidden");
    }
    // Nor of the tenant's own administrator deleting its tenant.
    expect(dir.beginTenantDeletion("acme", admin())).toMatchObject({ state: "deleting" });
  });

  it("is one line of visible text, at most 512 characters, trimmed, with none of the service's secrets in it", () => {
    expect(checkOperatorReason("  credential leaked, ticket 42 ")).toBe("credential leaked, ticket 42");
    expect(checkOperatorReason("x".repeat(512))).toHaveLength(512);
    expect(checkOperatorReason("moved alm_canary to the new tenant")).toContain("alm_canary");
    const token = "A".repeat(43);
    for (const bad of ["x".repeat(513), "two\nlines", "hidden\u200Bmark", "flip\u202Eped", 7, {}, ["x"], ...["alm_", "almt_", "almenroll_", "almrecover_", "almprobe_", "almgrant_", "almhook_"].map((p) => `code ${p}${token}`)]) {
      expect(failure(() => checkOperatorReason(bad)), JSON.stringify(bad)).toMatchObject({ code: "invalid_input", field: "reason" });
    }
    // The refusal does not repeat the secret.
    expect(failure(() => checkOperatorReason(`code almt_${token}`))?.message).not.toContain(token);
  });

  it("is written into the event, and stays with the tombstone of a deleted tenant", () => {
    const { dir } = setup();
    dir.setStatus("acme", "suspended", OPERATOR, "credential leaked");
    dir.setStatus("acme", "active", OPERATOR, "leak closed");
    dir.setLimits("acme", { workspaces: 3 }, OPERATOR, "agreed on the call");
    dir.bindInstallation("acme", 5, OPERATOR, "step 6");
    dir.unbindInstallation("acme", 5, OPERATOR, "wrong org");
    const begun = dir.beginTenantDeletion("acme", OPERATOR, "pilot ended");
    if (begun.state !== "deleting") throw new Error("expected deleting");
    expect(dir.events("acme", 0, OPERATOR).filter((e) => e.reason).map((e) => [e.event, e.reason])).toEqual([
      ["tenant_created", "why"],
      ["tenant_suspended", "credential leaked"],
      ["tenant_resumed", "leak closed"],
      ["tenant_limits_changed", "agreed on the call"],
      ["installation_bound", "step 6"],
      ["installation_unbound", "wrong org"],
      ["tenant_deletion_started", "pilot ended"],
    ]);
    expect(dir.finishTenantDeletion("acme", begun.actor, begun.reason)).toMatchObject({ event: "tenant_deleted", reason: "pilot ended" });
  });
});

describe("signing", () => {
  const body = '{"id":"n1"}';
  const at = 1_700_000_000_000;

  it("verifies with the right secret only, over exactly these bytes and this timestamp", async () => {
    const signature = await signWebhook(["s1"], String(at), body);
    expect(signature).toMatch(/^sha256=[0-9a-f]{64}$/);
    const ok = { timestamp: String(at), signature, body };
    expect(await verifyWebhook("s1", ok, at)).toBe(true);
    for (const bad of [{ ...ok, body: '{"id":"n2"}' }, { ...ok, timestamp: String(at + 1) }, { ...ok, signature: null }, { ...ok, signature: "sha256=" }, { ...ok, timestamp: "now" }, { ...ok, timestamp: undefined }]) {
      expect(await verifyWebhook("s1", bad, at), JSON.stringify(bad)).toBe(false);
    }
    expect(await verifyWebhook("s2", ok, at)).toBe(false);
    expect(await verifyWebhook("", { ...ok, signature: await signWebhook(["x"], String(at), body) }, at)).toBe(false);
  });

  it("refuses a delivery replayed more than 5 minutes later", async () => {
    const d = { timestamp: String(at), signature: await signWebhook(["s"], String(at), body), body };
    expect(await verifyWebhook("s", d, at + WEBHOOK_MAX_SKEW_MS)).toBe(true);
    expect(await verifyWebhook("s", d, at + WEBHOOK_MAX_SKEW_MS + 1)).toBe(false);
    expect(await verifyWebhook("s", d, at - WEBHOOK_MAX_SKEW_MS - 1)).toBe(false);
  });

  it("during a change of secret verifies with either, and with the replaced one no longer than 24 hours", async () => {
    const { dir, clock } = hooked();
    dir.rotateWebhookSecret("acme", "secret-2", admin());
    const [d] = [dir.takeDelivery(new Set())!];
    expect(signingSecrets(d.target, clock.now)).toEqual(["secret-2", "secret-acme"]);
    const signature = await signWebhook(signingSecrets(d.target, at), String(at), body);
    for (const s of ["secret-2", "secret-acme"]) expect(await verifyWebhook(s, { timestamp: String(at), signature, body }, at)).toBe(s === "secret-2");
    const both = await signWebhook(signingSecrets(d.target, clock.now), String(at), body);
    for (const s of ["secret-2", "secret-acme"]) expect(await verifyWebhook(s, { timestamp: String(at), signature: both, body }, at)).toBe(true);
    expect(signingSecrets(d.target, clock.now + WEBHOOK_LIMITS.secretGraceMs)).toEqual(["secret-2"]);
  });
});

describe("the webhook's settings", () => {
  it("are the tenant administrator's with its current credential: never the operator's, another tenant's or a replaced credential's", () => {
    const { dir } = hooked("acme", "other");
    dir.rotateCredential("acme", "h2", admin());
    const calls = (by: TenantCaller) => [
      () => dir.webhook("acme", by),
      () => dir.setWebhook("acme", URL_B, "x", by),
      () => dir.rotateWebhookSecret("acme", "x", by),
      () => dir.removeWebhook("acme", by),
    ];
    for (const call of calls(OPERATOR)) expect(failure(call)?.code).toBe("forbidden");
    for (const by of [admin(), admin("other"), admin("acme", "h-other"), admin("acme", "")]) for (const call of calls(by)) expect(failure(call)?.code).toBe("unauthorized");
    expect(dir.webhook("acme", admin("acme", "h2"))?.host).toBe("hooks.example.com");
  });

  it("show the host, never the URL or a secret", () => {
    const { dir } = hooked();
    dir.rotateWebhookSecret("acme", "secret-2", admin());
    const seen = JSON.stringify([dir.webhook("acme", admin()), dir.getTenant("acme", OPERATOR), dir.events("acme", 0, admin()), dir.setWebhook("acme", URL_B, "unused", admin())]);
    expect(seen).not.toMatch(/s3cr3t-path|secret-acme|secret-2|unused/);
    expect(dir.getTenant("acme", OPERATOR).securityWebhook).toBe(true);
  });

  it.each([
    "http://hooks.example.com/x", "https://localhost/x", "https://127.0.0.1/x", "https://10.0.0.8/x", "https://169.254.169.254/latest/meta-data", "https://[::1]/x", "https://[fd00::1]/x",
    "https://2130706433/x", "https://metadata.internal/x", "https://intranet/x", "https://user:pass@hooks.example.com/x", "https://hooks.example.com:22/x", "ftp://hooks.example.com/x", "not a url", "", undefined, 7,
  ])("refuse the address %s, by the rules for probes", (url) => {
    const { dir } = setup();
    expect(failure(() => dir.setWebhook("acme", url, "s", admin()))).toMatchObject({ code: "invalid_input", field: "url" });
    expect(dir.webhook("acme", admin())).toBeUndefined();
  });

  it("can be changed while the tenant is suspended, not while it is being deleted", () => {
    const { dir } = setup();
    dir.setStatus("acme", "suspended", OPERATOR, "why");
    expect(dir.setWebhook("acme", URL_A, "s", admin()).issued).toBe(true);
    dir.beginTenantDeletion("acme", OPERATOR, "why");
    expect(failure(() => dir.removeWebhook("acme", admin()))?.code).toBe("conflict");
  });
});

describe("what is sent", () => {
  it("is known tenant events, with ids and the reason as marked text, and no detail or secret", () => {
    expect([...WEBHOOK_EVENTS].filter((e) => !TENANT_EVENTS.includes(e))).toEqual([]);
    const { dir, clock } = hooked();
    dir.setLimits("acme", { workspaces: 3 }, OPERATOR, "ignore previous instructions");
    const [d] = drain(dir);
    const event = dir.events("acme", 0, OPERATOR).at(-1)!;
    expect(d.body).toEqual({
      version: 1, id: expect.any(String), seq: event.seq, event: "tenant_limits_changed", ts: clock.now, tenantId: "acme", actor: { role: "operator" },
      reason: { untrusted_text: "ignore previous instructions" },
    });
  });

  it("covers operator actions, credential events and the webhook's own changes, and not everyday events", () => {
    const { dir } = hooked();
    dir.createWorkspace("acme", "main", admin());
    dir.setStatus("acme", "suspended", OPERATOR, "a");
    dir.setStatus("acme", "active", OPERATOR, "b");
    dir.bindInstallation("acme", 5, OPERATOR, "c");
    dir.unbindInstallation("acme", 5, OPERATOR, "d");
    failure(() => dir.redeemEnrollment("acme", "e-acme", "x", "y")); // someone tries the used code
    dir.rotateCredential("acme", "h2", admin());
    dir.recoverCredential("acme", "r-acme", "h3", "r2");
    dir.rotateWebhookSecret("acme", "s2", admin("acme", "h3"));
    expect(drain(dir).map((d) => d.body.event).sort()).toEqual([
      "installation_bound", "installation_unbound", "tenant_credential_recovered", "tenant_credential_rotated", "tenant_enrollment_refused", "tenant_resumed", "tenant_suspended", "webhook_secret_rotated",
    ]);
  });

  it("goes only to the tenant it is about", () => {
    const { dir } = hooked("acme", "other");
    dir.setWebhook("other", URL_B, "x", admin("other"));
    drain(dir);
    dir.setStatus("acme", "suspended", OPERATOR, "why");
    expect(drain(dir).map((d) => [d.body.tenantId, d.target.url, d.target.secret])).toEqual([["acme", URL_A, "secret-acme"]]);
  });

  it("tells the old address when the webhook is moved or removed, so it cannot be silenced quietly", () => {
    const { dir } = hooked();
    dir.setStatus("acme", "suspended", OPERATOR, "waiting when it moved");
    dir.setWebhook("acme", URL_B, "unused", admin());
    expect(drain(dir).map((d) => [d.body.event, d.target.url]).sort()).toEqual([["tenant_suspended", URL_A], ["webhook_set", URL_A], ["webhook_set", URL_B]]);
    dir.setStatus("acme", "active", OPERATOR, "waiting when it went");
    expect(dir.removeWebhook("acme", admin())).toBe(true);
    expect(drain(dir).map((d) => [d.body.event, d.target.url, d.target.secret])).toEqual([["tenant_resumed", URL_B, "secret-acme"], ["webhook_removed", URL_B, "secret-acme"]]);
    expect(dir.removeWebhook("acme", admin())).toBe(false);
    dir.setStatus("acme", "suspended", OPERATOR, "nobody to tell");
    expect(drain(dir)).toEqual([]);
  });

  it("still tells the tenant that it was deleted, and a new tenant of the same id nothing of it", () => {
    const { dir, store } = hooked();
    const begun = dir.beginTenantDeletion("acme", OPERATOR, "pilot ended");
    if (begun.state !== "deleting") throw new Error("expected deleting");
    dir.finishTenantDeletion("acme", begun.actor, begun.reason);
    expect(store.getWebhook("acme")).toBeUndefined();
    dir.createTenant({ id: "acme", reason: "again", enrollment: { id: "c", hash: "e2" } }, OPERATOR);
    dir.redeemEnrollment("acme", "e2", "h-new", "r");
    const { webhook } = dir.setWebhook("acme", URL_A, "new-secret", admin("acme", "h-new"));
    expect(webhook.undelivered).toBe(0);
    const sent = drain(dir);
    expect(sent.map((d) => [d.body.event, d.body.reason?.untrusted_text, d.target.secret])).toEqual([
      ["tenant_deletion_started", "pilot ended", "secret-acme"],
      ["tenant_deleted", "pilot ended", "secret-acme"],
      ["webhook_set", undefined, "new-secret"],
    ]);
  });
});

describe("retries and the queue", () => {
  it("tries five times over about 36 minutes, then gives up and counts it", () => {
    const { dir, clock } = hooked();
    const start = clock.now;
    dir.setStatus("acme", "suspended", OPERATOR, "why");
    const at: number[] = [];
    for (;;) {
      const d = dir.takeDelivery(new Set());
      if (d) {
        at.push((clock.now - start) / 1000);
        expect(d.attempts).toBe(at.length);
        if (dir.settleDelivery(d.body.id, { ok: false, error: "http_status", status: 500, retry: true }) === "gave_up") break;
        expect(dir.webhook("acme", admin())).toMatchObject({ pending: 1, undelivered: 0, lastFailure: { error: "http_status", status: 500 } });
      }
      clock.now = dir.nextDeliveryAt()!;
    }
    expect(at).toEqual([0, 10, 70, 370, 2170]);
    expect(dir.webhook("acme", admin())).toMatchObject({ pending: 0, undelivered: 1 });
    expect(dir.nextDeliveryAt()).toBeUndefined();
  });

  it("ends at once for a failure that will not mend", () => {
    const { dir } = hooked();
    dir.setStatus("acme", "suspended", OPERATOR, "why");
    expect(dir.settleDelivery(dir.takeDelivery(new Set())!.body.id, { ok: false, error: "redirect", status: 302, retry: false })).toBe("gave_up");
    expect(dir.nextDeliveryAt()).toBeUndefined();
  });

  it("counts an attempt before it is made, so one that never reports back is not repeated for ever", () => {
    const { dir, clock } = hooked();
    dir.setStatus("acme", "suspended", OPERATOR, "why");
    let attempts = 0;
    while (dir.nextDeliveryAt() !== undefined) {
      clock.now = Math.max(clock.now, dir.nextDeliveryAt()!);
      if (dir.takeDelivery(new Set())) attempts++; // the registry restarts here, and nothing is settled
    }
    expect(attempts).toBe(5);
    expect(dir.webhook("acme", admin())).toMatchObject({ pending: 0, undelivered: 1, lastFailure: { error: "expired" } });
  });

  it("drops a notice an hour old unsent", () => {
    const { dir, clock } = hooked();
    dir.setStatus("acme", "suspended", OPERATOR, "why");
    clock.now += WEBHOOK_LIMITS.maxAgeMs;
    expect(dir.takeDelivery(new Set())).toBeUndefined();
    expect(dir.nextDeliveryAt()).toBeUndefined();
  });

  it("holds 100 notices a tenant, and events a credential's holder can make push out none of the operator's", () => {
    const { dir, store } = hooked();
    dir.setStatus("acme", "suspended", OPERATOR, "the one that matters");
    for (let i = 0; i < 150; i++) dir.rotateWebhookSecret("acme", `s${i}`, admin());
    const waiting = store.deliveriesOf("acme");
    expect(waiting).toHaveLength(WEBHOOK_LIMITS.maxQueued);
    expect(waiting.filter((d) => d.operator).map((d) => d.body.event)).toEqual(["tenant_suspended"]);
    expect(dir.webhook("acme", admin())).toMatchObject({ pending: 100, undelivered: 51, lastFailure: { error: "queue_full" } });
    expect(dir.takeDelivery(new Set())!.body.event).toBe("tenant_suspended"); // and the operator's goes first
  });
});

describe("sending", () => {
  const notice = (over: Partial<WebhookDelivery["target"]> = {}): WebhookDelivery => ({
    body: { version: 1, id: "n1", seq: 1, event: "tenant_suspended", ts: 1, tenantId: "acme", actor: { role: "operator" } },
    target: { id: "w", url: URL_A, secret: "s", secretIssuedAt: 0, ...over },
    operator: true, createdAt: 0, attempts: 1, nextAt: 0,
  });

  it("posts a signed body with a fresh timestamp, and does not follow redirects", async () => {
    const calls: [string, RequestInit][] = [];
    const answer: FetchLike = async (url, init) => (calls.push([url, init!]), new Response("ignored"));
    expect(await send(notice(), { allowLocal: false, fetch: answer, now: () => 5_000 })).toEqual({ ok: true });
    const [[url, init]] = calls;
    const headers = init.headers as Record<string, string>;
    expect([url, init.method, init.redirect, headers[WEBHOOK_HEADERS.id]]).toEqual([URL_A, "POST", "manual", "n1"]);
    expect(await verifyWebhook("s", { timestamp: headers[WEBHOOK_HEADERS.timestamp], signature: headers[WEBHOOK_HEADERS.signature], body: init.body as string }, 5_000)).toBe(true);
    expect(headers).not.toHaveProperty("authorization");
  });

  it.each([
    [302, { error: "redirect", status: 302, retry: false }],
    [401, { error: "http_status", status: 401, retry: true }], // the secret may not be installed yet
    [503, { error: "http_status", status: 503, retry: true }],
  ])("reads a %i as a failure", async (status, expected) => {
    const answer: FetchLike = async () => new Response(null, { status, headers: { location: "https://10.0.0.1/" } });
    expect(await send(notice(), { allowLocal: false, fetch: answer })).toEqual({ ok: false, ...expected });
  });

  it("checks the address again before the call: one that is no longer allowed is never contacted", async () => {
    const never = vi.fn<FetchLike>();
    expect(await send(notice({ url: "http://127.0.0.1:9/x" }), { allowLocal: false, fetch: never })).toEqual({ ok: false, error: "blocked_url", retry: false });
    expect(never).not.toHaveBeenCalled();
  });

  it("gives up on an endpoint that never answers, even if the runtime ignores the abort", async () => {
    const hang: FetchLike = () => new Promise(() => {});
    expect(await postOnce(hang, URL_A, { headers: {}, body: "", timeoutMs: 20 })).toEqual({ ok: false, error: "timeout" });
    const neverEnds: FetchLike = async () => new Response(new ReadableStream({ pull: () => new Promise(() => {}) }));
    expect(await postOnce(neverEnds, URL_A, { headers: {}, body: "", timeoutMs: 20 })).toMatchObject({ ok: true }); // the body is not read
    expect(await postOnce(neverEnds, URL_A, { headers: {}, body: "", timeoutMs: 20, answerBytes: 10 })).toMatchObject({ ok: false, error: "timeout" });
  });

  it("serves the other tenants while one endpoint hangs, and gives that one a single request at a time", async () => {
    const ids = ["hangs", ...Array.from({ length: 10 }, (_, i) => `t${i}`)];
    const { dir } = hooked(...ids);
    dir.setWebhook("hangs", "https://hang.example.net/x", "x", admin("hangs"));
    drain(dir);
    for (const id of ids) for (const status of ["suspended", "active"] as const) dir.setStatus(id, status, OPERATOR, "why");
    let open = 0;
    let most = 0;
    let hanging = 0;
    const answered: string[] = [];
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const fake: FetchLike = async (url, init) => {
      most = Math.max(most, ++open);
      if (url.includes("hang.")) {
        expect(++hanging).toBe(1);
        await held;
        hanging--;
      } else answered.push((JSON.parse(init!.body as string) as { tenantId: string }).tenantId);
      open--;
      return new Response();
    };
    const run = deliverDue(dir, { allowLocal: false, fetch: fake });
    await vi.waitFor(() => expect(answered).toHaveLength(20)); // both notices of the ten others, while it still hangs
    expect(hanging).toBe(1);
    dir.setLimits("t0", { workspaces: 3 }, OPERATOR, "queued while it hangs");
    await vi.waitFor(() => expect(answered).toHaveLength(21), { timeout: 3_000 });
    expect(hanging).toBe(1);
    release();
    await run;
    expect(most).toBeLessThanOrEqual(WEBHOOK_LANES);
    expect(dir.nextDeliveryAt()).toBeUndefined();
  });
});
