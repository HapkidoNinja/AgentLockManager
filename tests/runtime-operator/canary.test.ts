import { env } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import worker from "../../src/index";

// The scheduled canary (docs/issues/075) end to end in the Workers runtime, with the operator secret bound: it calls
// the Worker's own handler as an agent of a canary workspace, and a stopped target is an alert.

const OPERATOR = env.API_TOKEN as string;
const ORIGIN = "https://example.test";

afterEach(() => vi.restoreAllMocks());

async function api(method: string, path: string, token: string, body?: unknown) {
  const res = await worker.fetch(new Request(`${ORIGIN}${path}`, { method, headers: { authorization: `Bearer ${token}`, ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined }), env);
  return { status: res.status, body: (await res.json()) as any };
}

async function canaryToken(workspace: string): Promise<string> {
  const agent = await api("POST", `/v1/workspaces/${workspace}/agents`, OPERATOR, { name: "canary" });
  expect(agent.status).toBe(200);
  return agent.body.token;
}

function runScheduled(over: Record<string, unknown>) {
  const waits: Promise<unknown>[] = [];
  const ctx = { waitUntil: (p: Promise<unknown>) => void waits.push(p), passThroughOnException() {} } as unknown as ExecutionContext;
  return worker.scheduled({} as ScheduledController, { ...env, ...over } as any, ctx).then(() => Promise.all(waits));
}

describe("scheduled canary", () => {
  it("passes against its own Worker and logs one ok ops_event, with no alert", async () => {
    const token = await canaryToken("canary");
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((l: unknown) => void lines.push(String(l)));
    const points: any[] = [];
    await runScheduled({ CANARY_TOKEN: token, CANARY_WORKSPACE: "canary", CANARY_TENANT: "", CANARY_METRICS: { writeDataPoint: (p: any) => points.push(p) } });
    const events = lines.map((l) => JSON.parse(l)).filter((e) => e.name === "canary_result");
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: "ops_event", ok: true });
    expect(points[0].blobs[0]).toBe("ok");
  });

  it("reports a failure with the failing step when the token is wrong", async () => {
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((l: unknown) => void lines.push(String(l)));
    const points: any[] = [];
    await runScheduled({ CANARY_TOKEN: "alm_not_a_token", CANARY_WORKSPACE: "canary", CANARY_TENANT: "", CANARY_METRICS: { writeDataPoint: (p: any) => points.push(p) } });
    const event = lines.map((l) => JSON.parse(l)).find((e) => e.name === "canary_result");
    expect(event).toMatchObject({ ok: false, failed: "claim" });
    expect(points[0].blobs).toEqual(["fail", "claim"]);
  });
});
