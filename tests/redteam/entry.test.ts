import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { signWebhookBody } from "../../src/github/signature";
import worker from "../../src/index";
import { openWithTicket } from "../runtime/live-frames";
import { bearer, hosted, leaks, makeWorld, NOBODY, OPERATOR, OPERATOR_CREDENTIAL, ORIGIN, OUTSIDERS, secretsOf, send, SIBLINGS, ticketOf, type Credential, type Crew, type Options, type Reply, type World } from "./cast";

// The ways in that are not an API route with a bearer token (docs/issues/085): the GitHub webhook, whose signature is
// its credential, and the dashboard, whose page is public and whose socket takes a ticket.

let w: World;
beforeAll(async () => {
  w = await makeWorld();
}, 30_000);

describe("the GitHub webhook", () => {
  /** An uninstall of the victim's installation: what a forged delivery would gain most from. */
  const payload = { action: "deleted", installation: { id: 850, account: { login: "example-org" } }, repositories: [] };
  const deliver = (signature: string | undefined, opts: Options = {}) =>
    send("POST", "/github/webhook", {
      ...opts,
      body: payload,
      headers: [["x-github-event", "installation"], ["x-github-delivery", crypto.randomUUID()], ...(signature === undefined ? [] : ([["x-hub-signature-256", signature]] as [string, string][]))],
    });
  const installations = async () => (await send("GET", `/v1/tenants/${w.victim.id}`, { auth: bearer(OPERATOR) })).body.installations;

  it("takes no bearer in place of GitHub's signature", async () => {
    const owners: Credential[] = [["the tenant's administrator", (w) => bearer(w.victim.cred)], ["the workspace's admin", (w) => bearer(w.main.admin)]];
    for (const [name, header] of [...NOBODY, ...OUTSIDERS, ...owners, OPERATOR_CREDENTIAL]) {
      const auth = await header(w);
      for (const e of [env, hosted]) expect((await deliver(undefined, { auth, env: e })).status, name).toBe(401);
    }
    expect(await installations()).toEqual([850]);
  });

  it("takes no signature made with another secret, and none for another body", async () => {
    const body = JSON.stringify(payload);
    for (const secret of [OPERATOR, w.victim.cred, w.other.cred, w.main.admin, "guess"]) expect((await deliver(await signWebhookBody(secret, body))).status).toBe(401);
    for (const signature of ["", "sha256=", `sha256=${"0".repeat(64)}`, await signWebhookBody(env.GITHUB_WEBHOOK_SECRET!, `${body} `)]) {
      expect((await deliver(signature, { auth: bearer(OPERATOR) })).status, signature).toBe(401);
    }
    expect(await installations()).toEqual([850]);
  });
});

describe("the dashboard", () => {
  it("serves one public page that says nothing about any workspace, whoever asks", async () => {
    const strip = (r: Reply) => r.text.replace(/nonce="[^"]+"/g, "");
    const plain = await send("GET", "/dashboard");
    expect(plain.status).toBe(200);
    for (const path of [`/dashboard/${w.victim.id}/main`, `/dashboard/${w.victim.id}/no-such`, "/dashboard/no-such/main", "/dashboard/main"]) {
      for (const auth of [undefined, bearer("alm_made_up"), bearer(w.main.admin), bearer(OPERATOR)]) {
        const r = await send("GET", path, { auth });
        expect(r.status, path).toBe(200);
        expect(strip(r) === strip(plain), path).toBe(true);
        expect(leaks(r, [...secretsOf(w), w.victim.id])).toEqual([]);
      }
      for (const method of ["POST", "PUT", "PATCH", "DELETE", "OPTIONS"]) expect((await send(method, path, { auth: bearer(OPERATOR), body: {} })).status, `${method} ${path}`).toBe(404);
    }
  });

  /** Opens a workspace's socket the way the page does: a ticket for the token, then the socket (docs/issues/079). */
  async function openAsPage(base: string, token: string): Promise<{ status: number; webSocket: WebSocket | null }> {
    return openWithTicket((url, init) => worker.fetch(new Request(url, init), env), `${ORIGIN}${base}`, token);
  }

  it("opens the socket for the workspace's own tokens", async () => {
    for (const token of [w.main.agent, w.main.admin]) {
      const r = await openAsPage(w.main.base, token);
      expect(r.status).toBe(101);
      r.webSocket!.accept();
      r.webSocket!.close();
    }
  });

  it("opens no socket for any other credential", async () => {
    const opened: string[] = [];
    const tenantAdmin: Credential = ["the tenant's administrator", (w) => bearer(w.victim.cred)];
    for (const [name, header] of [...NOBODY, ...OUTSIDERS, ...SIBLINGS, OPERATOR_CREDENTIAL, tenantAdmin]) {
      const auth = await header(w);
      const token = auth?.match(/^Bearer (\S+)$/)?.[1];
      if (token === undefined) continue; // no token to ask with: covered as a header in workspace-routes.test.ts
      const r = await openAsPage(w.main.base, token);
      if (r.webSocket || ![401, 403].includes(r.status)) opened.push(`${name} -> ${r.status}`);
      // Nor does the credential itself pass for a ticket.
      const direct = await send("GET", `${w.main.base}/live?ticket_token=${encodeURIComponent(token)}`, { headers: [["upgrade", "websocket"]] });
      if (direct.res.webSocket || direct.status !== 401) opened.push(`${name}, in place of a ticket -> ${direct.status}`);
    }
    expect(opened).toEqual([]);
  });

  it("opens no socket with a ticket that is spent, or of another workspace", async () => {
    const open = (crew: Crew, ticket: string) => send("GET", `${crew.base}/live?ticket_token=${ticket}`, { headers: [["upgrade", "websocket"]] });
    const ticket = await ticketOf(w.main);
    // Trying it elsewhere neither opens a socket nor spends it.
    for (const elsewhere of [w.side, w.otherMain, w.legacyMain]) expect((await open(elsewhere, ticket)).status).toBe(401);
    const first = await open(w.main, ticket);
    expect(first.status).toBe(101);
    first.res.webSocket!.accept();
    first.res.webSocket!.close();
    expect((await open(w.main, ticket)).status).toBe(401);
  });
});
