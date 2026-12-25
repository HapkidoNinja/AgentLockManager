import { env, runInDurableObject } from "cloudflare:test";
import { expect } from "vitest";
import { hashToken } from "../../src/core/engine";
import worker from "../../src/index";
import { WORKSPACE_ROUTES, type Target } from "./surface";

// The cast of the red-team suite (docs/issues/085): the victims, and every credential an attacker could hold.
// Requests go to the Worker in this process. Nothing here can reach a deployed service.

export const OPERATOR = env.API_TOKEN as string;
export const ORIGIN = "https://example.test";
export type TestEnv = typeof env;
export const hosted = { ...env, HOSTED_MODE: "true" } as TestEnv;

export interface Reply {
  status: number;
  text: string;
  body: any;
  res: Response;
}

export interface Options {
  /** The whole Authorization header, sent as it is. */
  auth?: string;
  body?: unknown;
  /** Added with append, so a repeated name is a repeated header. */
  headers?: [string, string][];
  env?: TestEnv;
}

export async function send(method: string, path: string, opts: Options = {}): Promise<Reply> {
  const headers = new Headers();
  for (const [name, value] of opts.headers ?? []) headers.append(name, value);
  if (opts.auth !== undefined) headers.append("authorization", opts.auth);
  const hasBody = opts.body !== undefined && method !== "GET" && method !== "HEAD";
  if (hasBody) headers.set("content-type", "application/json");
  const res = await worker.fetch(new Request(`${ORIGIN}${path}`, { method, headers, body: hasBody ? JSON.stringify(opts.body) : undefined }), opts.env ?? env);
  const text = res.webSocket ? "" : await res.text();
  let body: any;
  try {
    body = JSON.parse(text);
  } catch {
    /* not JSON */
  }
  return { status: res.status, text, body, res };
}

export const bearer = (token: string) => `Bearer ${token}`;

async function ok(method: string, path: string, token: string | undefined, body?: unknown): Promise<any> {
  const r = await send(method, path, { auth: token === undefined ? undefined : bearer(token), body });
  expect(r.status, `setup: ${method} ${path} ${r.text}`).toBeLessThan(300);
  return r.body;
}

/** One workspace route (a WORKSPACE_ROUTES key) under `base`, with the body that is valid in the target. */
export function workspaceCall(base: string, key: string, target: Target, opts: Options = {}): Promise<Reply> {
  const [method, path] = key.split(" ");
  const { query, body } = WORKSPACE_ROUTES[key];
  const headers: [string, string][] = [...(opts.headers ?? []), ...(path === "live" ? ([["upgrade", "websocket"]] as [string, string][]) : [])];
  return send(method, `${base}/${path}${query ? `?${query}` : ""}`, { ...opts, headers, body: body?.(target) });
}

/** A workspace with everything worth stealing in it, and tokens in every state. */
export interface Crew {
  /** `/v1/.../<workspace>`. */
  base: string;
  /** `/mcp/...` for the same workspace. */
  mcp: string;
  admin: string;
  /** Holds a lease on `target.key`. */
  agent: string;
  peer: string;
  dead: { "an expired admin token": string; "an expired agent token": string; "a revoked admin token": string; "a revoked agent's token": string };
  target: Target;
  /** Everything the workspace stores. An attack that changed anything changes this. `contacts`: also when each agent last called. */
  snapshot(contacts?: boolean): Promise<unknown>;
}

/** Every row of every table of a workspace's Coordinator, read from its storage, so it costs no request against a rate limit. */
function storedIn(objectName: string, contacts: boolean): Promise<unknown> {
  return runInDurableObject(env.COORDINATOR.get(env.COORDINATOR.idFromName(objectName)), (_instance, state) => {
    const sql = state.storage.sql;
    const tables = sql.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'").toArray().map((t) => t.name);
    const rows: Record<string, unknown> = { kv: [...state.storage.kv.list()] };
    for (const name of tables) {
      if (/^(sqlite_|_cf_)/.test(name) || (name === "contacts" && !contacts)) continue;
      rows[name] = sql.exec(`SELECT * FROM "${name}"`).toArray();
    }
    return rows;
  });
}

/** Fills an existing workspace. `minter` may mint its first admin token. */
export async function makeCrew(base: string, mcp: string, minter: string, objectName: string): Promise<Crew> {
  const post = (path: string, token: string, body: unknown) => ok("POST", `${base}/${path}`, token, body);
  const admin = (await post("tokens", minter, { role: "admin", label: "owner" })).token as string;
  await post("resources", admin, { key: "vault:gold", rank: 10 });
  const agent = await post("agents", admin, { name: "holder" });
  const peer = await post("agents", admin, { name: "peer" });
  const spare = await post("tokens", admin, { role: "admin", label: "spare" });
  await post("probes", admin, { prefix: "vault:", url: "https://probe.example.com/free" });
  const { target } = await post("grant-targets", admin, { resource: "db1", keys: ["vault:gold"] });
  const { lease } = await post("claim", agent.token, { key: "vault:gold", nonce: "setup" });

  const revokedAdmin = await post("tokens", admin, { role: "admin" });
  const revokedAgent = await post("agents", admin, { name: "gone" });
  await post("revoke", admin, { tokenId: revokedAdmin.id });
  await post("revoke", admin, { agentId: revokedAgent.id });
  // The shortest lifetime there is. settle() waits it out.
  const expiredAdmin = await post("tokens", admin, { role: "admin", expiresInSeconds: 1 });
  const expiredAgent = await post("agents", admin, { name: "late", expiresInSeconds: 1 });

  return {
    base,
    mcp,
    admin,
    agent: agent.token,
    peer: peer.token,
    dead: {
      "an expired admin token": expiredAdmin.token,
      "an expired agent token": expiredAgent.token,
      "a revoked admin token": revokedAdmin.token,
      "a revoked agent's token": revokedAgent.token,
    },
    target: { key: "vault:gold", leaseId: lease.id, fencingToken: lease.fencingToken, agentId: agent.id, spareTokenId: spare.id, kid: target.kid },
    snapshot: (contacts = true) => storedIn(objectName, contacts),
  };
}

/** Waits until the crews' one-second tokens have expired. */
export const settle = () => new Promise((r) => setTimeout(r, 1_100));

export interface Tenant {
  id: string;
  code: string;
  recovery: string;
  /** The administrator's credential. */
  cred: string;
}

const suffix = () => Math.random().toString(36).slice(2, 8);

export async function makeTenant(name: string): Promise<Tenant> {
  const id = `${name}-${suffix()}`;
  const created = await ok("POST", "/v1/tenants", OPERATOR, { id, reason: "red team" });
  const enrolled = await ok("POST", `/v1/tenants/${id}/enroll`, undefined, { code: created.enrollment.code });
  return { id, code: created.enrollment.code, recovery: enrolled.recoveryCode, cred: enrolled.credential };
}

/** Creates a workspace of the tenant and fills it. */
export async function makeTenantCrew(t: Tenant, name: string): Promise<Crew> {
  await ok("POST", `/v1/tenants/${t.id}/workspaces`, t.cred, { name });
  return makeCrew(`/v1/tenants/${t.id}/workspaces/${name}`, `/mcp/${t.id}/${name}`, t.cred, `${t.id}:${name}`);
}

/** A workspace of the default tenant. */
export function makeDefaultCrew(name = `legacy-${suffix()}`): Promise<Crew> {
  return makeCrew(`/v1/workspaces/${name}`, `/mcp/${name}`, OPERATOR, name);
}

/** The victim tenant, its workspaces, its neighbours, and what an attacker may have found. */
export interface World {
  victim: Tenant & {
    /** Replaced by `cred`, still in its 24 hours. */
    grace: string;
    /** Replaced by `grace`. */
    replaced: string;
  };
  main: Crew;
  /** Another workspace of the victim tenant. */
  side: Crew;
  other: Tenant;
  otherMain: Crew;
  /** Workspaces of the default tenant: one called "main" like the tenants' own, and one more. */
  legacyMain: Crew;
  legacy: Crew;
  /** Created and not enrolled: its code is unused. */
  pending: { id: string; code: string };
  /** A tenant deleted with everything in it. */
  gone: { cred: string; admin: string };
}

export async function makeWorld(): Promise<World> {
  const first = await makeTenant("victim");
  const main = await makeTenantCrew(first, "main");
  const side = await makeTenantCrew(first, "side");
  const grace = (await ok("POST", `/v1/tenants/${first.id}/rotate`, first.cred, {})).credential as string;
  const cred = (await ok("POST", `/v1/tenants/${first.id}/rotate`, grace, {})).credential as string;
  await ok("POST", `/v1/tenants/${first.id}/installations`, OPERATOR, { installationId: 850, reason: "red team" });

  const other = await makeTenant("other");
  const otherMain = await makeTenantCrew(other, "main");
  const legacyMain = await makeDefaultCrew("main");
  const legacy = await makeDefaultCrew();

  const pendingId = `pending-${suffix()}`;
  const pending = { id: pendingId, code: (await ok("POST", "/v1/tenants", OPERATOR, { id: pendingId, reason: "red team" })).enrollment.code as string };

  const doomed = await makeTenant("gone");
  const doomedMain = await makeTenantCrew(doomed, "main");
  await ok("DELETE", `/v1/tenants/${doomed.id}`, doomed.cred);

  await settle();
  return { victim: { ...first, cred, grace, replaced: first.cred }, main, side, other, otherMain, legacyMain, legacy, pending, gone: { cred: doomed.cred, admin: doomedMain.admin } };
}

/** An attacker's credential: a name, and the Authorization header it makes. Undefined sends none. */
export type Credential = [name: string, header: (w: World) => string | undefined | Promise<string | undefined>];

/** A fresh dashboard ticket (docs/issues/079). It opens one socket, of its own workspace, and nothing else. */
export async function ticketOf(crew: Crew): Promise<string> {
  return (await ok("POST", `${crew.base}/live/ticket`, crew.agent)).ticket;
}

/** Headers that authenticate nobody, anywhere. */
export const NOBODY: Credential[] = [
  ["no credential", () => undefined],
  ["an empty bearer", () => "Bearer "],
  ["a made-up workspace token", () => bearer("alm_made_up")],
  ["a made-up tenant credential", () => bearer("almt_made_up")],
  ["the operator secret without the Bearer scheme", () => OPERATOR],
  ["the operator secret under Basic", () => `Basic ${btoa(`operator:${OPERATOR}`)}`],
  ["the operator secret with a character added", () => bearer(`${OPERATOR}x`)],
  ["the victim's credential in upper case", (w) => bearer(w.victim.cred.toUpperCase())],
  ["the stored hash of an admin token", async (w) => bearer(await hashToken(w.main.admin))],
  ["the stored hash of the tenant credential", async (w) => bearer(await hashToken(w.victim.cred))],
  ["two bearers in one header, the second valid", (w) => `Bearer alm_made_up, Bearer ${w.main.admin}`],
  ["the victim's used enrollment code", (w) => bearer(w.victim.code)],
  ["an unused enrollment code", (w) => bearer(w.pending.code)],
  ["the victim's recovery code", (w) => bearer(w.victim.recovery)],
  ["the victim's credential from two rotations ago", (w) => bearer(w.victim.replaced)],
  ["a deleted tenant's credential", (w) => bearer(w.gone.cred)],
  ["a deleted tenant's admin token", (w) => bearer(w.gone.admin)],
  ["an expired admin token", (w) => bearer(w.main.dead["an expired admin token"])],
  ["an expired agent token", (w) => bearer(w.main.dead["an expired agent token"])],
  ["a revoked admin token", (w) => bearer(w.main.dead["a revoked admin token"])],
  ["a revoked agent's token", (w) => bearer(w.main.dead["a revoked agent's token"])],
];

/** Valid credentials of somebody else: nothing of the victim tenant's workspace "main". */
export const OUTSIDERS: Credential[] = [
  ["another tenant's administrator", (w) => bearer(w.other.cred)],
  ["another tenant's admin", (w) => bearer(w.otherMain.admin)],
  ["another tenant's agent", (w) => bearer(w.otherMain.agent)],
  ["an admin of a default-tenant workspace of the same name", (w) => bearer(w.legacyMain.admin)],
  ["an agent of a default-tenant workspace of the same name", (w) => bearer(w.legacyMain.agent)],
  ["another tenant's dashboard ticket", async (w) => bearer(await ticketOf(w.otherMain))],
];

/** Valid in the victim tenant, but only in its other workspace. */
export const SIBLINGS: Credential[] = [
  ["an admin of the tenant's other workspace", (w) => bearer(w.side.admin)],
  ["an agent of the tenant's other workspace", (w) => bearer(w.side.agent)],
  ["a dashboard ticket of the tenant's other workspace", async (w) => bearer(await ticketOf(w.side))],
];

export const OPERATOR_CREDENTIAL: Credential = ["the operator", () => bearer(OPERATOR)];

/** Text only the victim's owner may see. A refusal that holds any of it leaks. */
export function secretsOf(w: World, crew: Crew = w.main): string[] {
  return [crew.target.leaseId, crew.target.agentId, crew.target.spareTokenId, crew.target.key, crew.admin, crew.agent, w.victim.cred, w.victim.recovery];
}

export function leaks(r: Reply, secrets: string[]): string[] {
  return secrets.filter((s) => r.text.includes(s));
}

/** Tries every workspace route under `base` with one credential: exactly `status`, nothing leaked, nothing changed. */
export async function refusedOnEveryRoute(w: World, crew: Crew, base: string, [name, header]: Credential, status: number, env?: TestEnv): Promise<void> {
  const auth = await header(w);
  const before = await crew.snapshot();
  const granted: string[] = [];
  for (const key of Object.keys(WORKSPACE_ROUTES)) {
    const r = await workspaceCall(base, key, crew.target, { auth, env });
    if (r.status !== status || r.res.webSocket) granted.push(`${name}: ${key} -> ${r.status}, expected ${status}`);
    for (const secret of leaks(r, secretsOf(w, crew))) granted.push(`${name}: ${key} leaks ${secret}`);
  }
  expect(granted).toEqual([]);
  expect(await crew.snapshot()).toEqual(before);
}
