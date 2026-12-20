import { env } from "cloudflare:test";
import { expect, it } from "vitest";
import { AlmClient, AlmError, LeaseDeniedError } from "../../src/client/client";
import worker from "../../src/index";

// Runs in the "runtime-operator" Vitest project: API_TOKEN is bound, as in a deployment.
// The client authenticates with real bearer tokens: operator, then admin, then agent.

const OPERATOR = env.API_TOKEN as string;
const workerFetch = (input: string, init?: RequestInit) => worker.fetch(new Request(input, init), env);
const make = (workspace: string, token?: string) => new AlmClient({ baseUrl: "https://example.test", workspace, token, fetch: workerFetch });

it("runs withLease with per-workspace tokens, and identity comes from the token", async () => {
  const ws = "client-op-1";
  const admin = make(ws, ((await (await workerFetch(`https://example.test/v1/workspaces/${ws}/tokens`, {
    method: "POST",
    headers: { authorization: `Bearer ${OPERATOR}` },
    body: JSON.stringify({ role: "admin" }),
  })).json()) as { token: string }).token);
  await admin.defineResource({ key: "migrations", rank: 10 });
  const a = await admin.registerAgent({ name: "a" });
  const b = await admin.registerAgent({ name: "b" });
  const ca = make(ws, a.token);
  const cb = make(ws, b.token);

  await ca.withLease("migrations", async ({ lease }) => {
    expect(lease.agentId).toBe(a.id);
    await expect(cb.withLease("migrations", () => {})).rejects.toBeInstanceOf(LeaseDeniedError);
  });
  expect((await admin.state()).leases).toEqual([]);

  // Wrong role and no token are refused with the service's error codes.
  await expect(admin.claim("migrations")).rejects.toMatchObject({ status: 403 });
  const anonymous = await make(ws).state().catch((e) => e);
  expect(anonymous).toBeInstanceOf(AlmError);
  expect(anonymous.status).toBe(401);
  // A token for one workspace does not work in another.
  await expect(make("client-op-2", a.token).claim("migrations")).rejects.toMatchObject({ status: 401 });
});
