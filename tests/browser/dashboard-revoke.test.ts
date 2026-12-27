/// <reference types="node" />
import { randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Browser, type Page, type Request, type Route } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { freePort, removeFolder, Service } from "../../examples/partner-demo/local-service";

// Revoking agents from the dashboard (docs/issues/149), as a person does it: Google Chrome, the page the Worker serves, and the
// real service behind it. Each test has its own workspace. Where an answer must be lost or late, the test holds up the request.

const OPERATOR = randomBytes(24).toString("hex");
const WIDE = { width: 1280, height: 900 };
let dir: string;
let service: Service;
let browser: Browser;
let counter = 0;

interface Agent { id: string; token: string; name: string }

class Space {
  readonly name = `revoke-${++counter}`;
  admin!: { id: string; token: string };

  static async create(): Promise<Space> {
    const s = new Space();
    s.admin = await s.post("tokens", { role: "admin" }, OPERATOR);
    // The shortest there are, so that an agent goes dark within a test run.
    await s.post("settings", { reachability: { quietAfterMs: 10_000, darkAfterMs: 20_000 } });
    return s;
  }
  async request(method: string, path: string, body?: unknown, token = this.admin.token) {
    const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
    const res = await fetch(`${service.url}/v1/workspaces/${this.name}/${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, body: (await res.json()) as any };
  }
  async post(path: string, body: unknown, token?: string) {
    const r = await this.request("POST", path, body, token);
    if (r.status !== 200 && r.status !== 201) throw new Error(`POST ${path}: ${r.status} ${JSON.stringify(r.body)}`);
    return r.body;
  }
  get = async (path: string) => (await this.request("GET", path)).body;
  async agent(name: string): Promise<Agent> {
    const { id, token } = await this.post("agents", { name });
    return { id, token, name };
  }
  heard = (a: Agent) => this.post("heartbeat", {}, a.token);
  claim = (a: Agent, key: string, more: object = {}) => this.post("claim", { key, nonce: randomBytes(8).toString("hex"), ...more }, a.token);
  async listed(): Promise<string[]> {
    return (await this.get("reachability")).agents.map((x: any) => x.agentId);
  }
  /** Waits until these agents are dark: about 20 seconds after they were last heard from. */
  async dark(...agents: Agent[]) {
    await until(async () => {
      const now = (await this.get("reachability")).agents;
      return agents.every((a) => now.find((x: any) => x.agentId === a.id)?.state === "dark");
    }, 40_000);
  }
}

async function until(ok: () => Promise<boolean> | boolean, ms = 10_000) {
  for (const end = Date.now() + ms; ; await new Promise((r) => setTimeout(r, 100))) {
    if (await ok()) return;
    if (Date.now() > end) throw new Error(`still not so after ${ms} ms: ${ok}`);
  }
}

const isRevoke = (r: Request) => r.method() === "POST" && new URL(r.url()).pathname.endsWith("/revoke");

/** The dashboard of a workspace, connected as a person would. Fails the test if the page errs or its security policy is hit. */
async function open(s: Space, opts: { token?: string; viewport?: typeof WIDE; before?: (page: Page) => Promise<void> } = {}) {
  const context = await browser.newContext({ viewport: opts.viewport ?? WIDE });
  const page = await context.newPage();
  const token = opts.token ?? s.admin.token;
  const problems: string[] = [];
  const urls: string[] = [];
  let revokes = 0;
  page.on("pageerror", (e) => problems.push(String(e)));
  page.on("dialog", (d) => (problems.push(`dialog: ${d.message()}`), void d.dismiss()));
  page.on("console", (m) => /content security policy/i.test(m.text()) && problems.push(m.text()));
  page.on("request", (r) => (urls.push(r.url()), isRevoke(r) && revokes++));
  page.on("websocket", (w) => urls.push(w.url()));
  await opts.before?.(page);
  await page.goto(`${service.url}/dashboard`);
  await page.fill("#workspace", s.name);
  await page.fill("#token", token);
  await page.click("#connect button");
  await page.waitForSelector("#status.live");
  await page.waitForSelector("#agents .reach");
  const dialog = page.locator("dialog#revoke");
  return {
    page, dialog,
    go: page.locator("#revoke-go"),
    typed: page.locator("#revoke-typed"),
    cancel: page.locator("#revoke-cancel"),
    row: (a: Agent) => page.locator("#agents tr", { has: page.locator(`td[title="${a.id}"]`) }),
    ask: async (a: Agent) => {
      await page.locator("#agents tr", { has: page.locator(`td[title="${a.id}"]`) }).getByRole("button").click();
      await dialog.waitFor({ state: "visible" });
    },
    says: (text: string | RegExp) => dialog.getByText(text).first().waitFor({ state: "visible" }),
    revokes: () => revokes,
    done: async () => {
      expect(problems).toEqual([]);
      expect(urls.filter((u) => u.includes(token))).toEqual([]);
      await context.close();
    },
  };
}

/** Holds up the page's POST revoke. */
const onRevoke = (page: Page, handle: (route: Route) => Promise<void>, times?: number) =>
  page.route((url) => url.pathname.endsWith("/revoke"), handle, { times });

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "alm-browser-"));
  browser = await chromium.launch({ channel: "chrome" }); // throws if Chrome is not installed, and then every test fails
  service = new Service(await freePort(), dir, OPERATOR);
  await service.ready();
});
afterAll(async () => {
  await browser?.close();
  await service?.stop();
  if (dir) await removeFolder(dir);
});

// All at once: an agent takes 20 seconds to go dark, and the others need not wait for that.
describe.concurrent("revoking agents from the dashboard", () => {
  // ----- Clearing several dark agents: first, because these wait longest -----

  it("offers only dark agents with no lease and no wait, lists each by name and id, and asks for their number", async () => {
    const s = await Space.create();
    const [one, two, holds, waits, unseen, awake] = [await s.agent("one"), await s.agent("two"), await s.agent("holds"), await s.agent("waits"), await s.agent("unseen"), await s.agent("awake")];
    await s.claim(holds, "path:src/a.ts");
    await s.claim(waits, "path:src/a.ts", { wait: {} });
    await Promise.all([one, two].map(s.heard));
    await s.dark(one, two, holds, waits);
    await s.heard(awake);
    const d = await open(s);
    const boxes = await Promise.all([one, two, holds, waits, unseen, awake].map((a) => d.row(a).getByRole("checkbox").isVisible().catch(() => false)));
    expect(boxes).toEqual([true, true, false, false, false, false]);
    await d.row(one).getByRole("checkbox").check();
    expect(await d.page.locator("#revoke-selected").innerText()).toBe("Revoke selected (1)");
    await d.page.click("#select-dark");
    await d.page.click("#revoke-selected");
    const items = await d.page.locator("#revoke-body li").allInnerTexts();
    expect(items.sort()).toEqual([`one (${one.id})`, `two (${two.id})`]);
    await d.says(/open pull request/);
    if (process.env.ALM_SHOTS) await d.page.screenshot({ path: join(process.env.ALM_SHOTS, "revoke-several.png") });
    for (const wrong of ["", "1", "3", "two"]) {
      await d.typed.fill(wrong);
      expect(await d.go.isDisabled()).toBe(true);
    }
    await d.typed.fill("2");
    await d.go.click();
    await d.says("Revoked 2 of 2.");
    expect((await s.listed()).sort()).toEqual([holds.id, waits.id, unseen.id, awake.id].sort());
    await d.done();
  });

  it("takes an agent that comes back off the list, and asks for the new number", async () => {
    const s = await Space.create();
    const [one, two] = [await s.agent("one"), await s.agent("two")];
    await Promise.all([one, two].map(s.heard));
    await s.dark(one, two);
    const d = await open(s);
    await d.page.click("#select-dark");
    await d.page.click("#revoke-selected");
    await d.typed.fill("2");
    await s.heard(two);
    await d.says(/^two \(.*was heard from again\. It was taken off the list\.$/);
    expect(await d.go.isDisabled()).toBe(true);
    await d.typed.fill("1");
    await d.go.click();
    await d.says("Revoked 1 of 1.");
    expect(await s.listed()).toEqual([two.id]);
    await d.done();
  });

  it("goes on past an agent that woke up, stops at a lost connection, and says what became of each", async () => {
    const s = await Space.create();
    const all = [await s.agent("a1"), await s.agent("a2"), await s.agent("a3"), await s.agent("a4")];
    await Promise.all(all.map(s.heard));
    await s.dark(...all);
    const d = await open(s);
    const [, wakes, lost] = all;
    // The second is heard from just before its own turn. The third's request is lost.
    await d.page.route(`**/reachability?agentId=${wakes.id}`, async (route) => (await s.heard(wakes), route.continue()));
    await onRevoke(d.page, (route) => (route.request().postData()!.includes(lost.id) ? route.abort() : route.continue()));
    await d.page.click("#select-dark");
    await d.page.click("#revoke-selected");
    await d.typed.fill("4");
    await d.go.click();
    await d.says("Revoked 1 of 4.");
    await d.says(/^a2 \(.*was left alone: it was heard from again\.$/);
    await d.says(/a3 \(.*is still listed, so it was probably not revoked/);
    await d.says(/Not tried: a4 \(/);
    expect((await s.listed()).sort()).toEqual(all.slice(1).map((a) => a.id).sort());
    await d.done();
  });

  // ----- One agent -----

  it("offers nothing to an agent's token, and the service refuses the request made by hand", async () => {
    const s = await Space.create();
    const [a, b] = [await s.agent("east"), await s.agent("west")];
    const d = await open(s, { token: a.token });
    expect(await d.page.locator("#agents button:visible, #agents input:visible, #revoke-bar:visible, #agents-act:visible").count()).toBe(0);
    const status = await d.page.evaluate(`fetch("/v1/workspaces/${s.name}/revoke", { method: "POST", headers: { authorization: "Bearer ${a.token}", "content-type": "application/json" }, body: JSON.stringify({ agentId: "${b.id}" }) }).then((r) => r.status)`);
    expect(status).toBe(403);
    expect(await s.listed()).toContain(b.id);
    await d.done();
  });

  it("says what ends, asks for the name, revokes, and names the admin's token in the ledger", async () => {
    const s = await Space.create();
    const [a, b] = [await s.agent("East lane"), await s.agent("west")];
    await s.claim(b, "path:docs/");
    await s.claim(a, "path:src/a.ts");
    await s.claim(a, "path:src/b.ts", { mode: "shared" });
    await s.claim(b, "path:tests/x.ts");
    await s.claim(a, "path:tests/", { wait: {} });
    const d = await open(s);
    await d.ask(a);
    const text = await d.dialog.innerText();
    for (const part of ["Revoke East lane?", a.id, "permanent", "path:src/a.ts (exclusive)", "path:src/b.ts (shared)", "path:tests/ (exclusive)", "does not stop its process", "open pull request"]) expect(text).toContain(part);
    expect(text).not.toContain("path:docs/");
    expect(await d.go.isDisabled()).toBe(true);
    await d.typed.fill("East");
    expect(await d.go.isDisabled()).toBe(true);
    await d.typed.fill("East lane");
    await d.go.click();
    await d.says(/is revoked\. Leases ended: path:src\/a\.ts/);
    await d.row(a).waitFor({ state: "detached" }); // the list updates by itself
    await d.cancel.click();
    expect(await d.page.locator("#revoke-note").innerText()).toContain("is revoked");
    await until(async () => (await d.page.evaluate("document.activeElement.id")) === "agents-title"); // its button is gone
    expect(await s.listed()).toEqual([b.id]);
    expect((await s.get("state")).leases.map((l: any) => l.agentId)).toEqual([b.id, b.id]);
    const row = (await s.get("ledger")).find((e: any) => e.event === "agent_revoked");
    expect(row).toMatchObject({ agentId: a.id, actor: { role: "admin", tokenId: s.admin.id } });
    expect(d.revokes()).toBe(1);
    await d.done();
  });

  it("sends nothing when it is cancelled, by button or Escape, and gives the focus back", async () => {
    const s = await Space.create();
    const a = await s.agent("east");
    const d = await open(s);
    for (const leave of [() => d.cancel.click(), () => d.page.keyboard.press("Escape")]) {
      await d.ask(a);
      await leave();
      await d.dialog.waitFor({ state: "hidden" });
      await until(async () => String(await d.page.evaluate("document.activeElement.ariaLabel")).startsWith("Revoke east"));
    }
    expect(d.revokes()).toBe(0);
    expect(await s.listed()).toEqual([a.id]);
    await d.done();
  });

  it("says so when the agent gets a lease while the dialog is open, and then asks for the name", async () => {
    const s = await Space.create();
    const a = await s.agent("east");
    const d = await open(s);
    await d.ask(a);
    expect(await d.go.isEnabled()).toBe(true); // never heard from, holds nothing
    await s.claim(a, "path:src/late.ts");
    await d.says("Since you opened this, it was granted: path:src/late.ts (exclusive).");
    expect(await d.go.isDisabled()).toBe(true);
    await d.typed.fill("east");
    await d.go.click();
    await d.says(/is revoked\. Leases ended: path:src\/late\.ts/);
    await d.done();
  });

  it("asks the service again before it sends: with no live update it still stops, says what is new, and sends nothing", async () => {
    const s = await Space.create();
    const a = await s.agent("east");
    let muted = false;
    const d = await open(s, {
      before: (page) => page.routeWebSocket(/\/live\?/, (ws) => {
        const server = ws.connectToServer();
        server.onMessage((m) => { if (!muted) ws.send(m); });
      }),
    });
    await d.ask(a);
    muted = true;
    await s.claim(a, "path:src/late.ts");
    await d.go.click();
    await d.says("Since you opened this, it was granted: path:src/late.ts (exclusive).");
    await d.says("Nothing was sent. Look again, then confirm.");
    expect(d.revokes()).toBe(0);
    expect(await s.listed()).toEqual([a.id]);
    await d.typed.fill("east");
    await d.go.click();
    await d.says(/is revoked/);
    await d.done();
  });

  it("names a lease granted in the last moment, between that check and the revocation", async () => {
    const s = await Space.create();
    const a = await s.agent("east");
    const d = await open(s);
    await onRevoke(d.page, async (route) => (await s.claim(a, "path:src/last.ts"), route.continue()));
    await d.ask(a);
    await d.go.click();
    await d.says(/It had been granted more at the last moment, which ended too: path:src\/last\.ts/);
    await d.done();
  });

  it("shows the service's reason when it refuses, and can try again", async () => {
    const s = await Space.create();
    const [a, b] = [await s.agent("east"), await s.agent("west")];
    const d = await open(s);
    await onRevoke(d.page, (route) => route.continue({ headers: { ...route.request().headers(), authorization: `Bearer ${b.token}` } }), 1);
    await d.ask(a);
    await d.go.click();
    await d.says(/was not revoked\. This token may not do that \(403\): An agent token cannot/);
    expect(await s.listed()).toContain(a.id);
    await d.go.click();
    await d.says(/is revoked/);
    await d.done();
  });

  it("tells a lost request from a lost answer, and from a service it cannot reach", async () => {
    const s = await Space.create();
    const a = await s.agent("east");
    const d = await open(s);
    await d.ask(a);
    // Nothing gets through: the check before sending fails.
    const down = (route: Route) => route.abort();
    await d.page.route("**/reachability*", down);
    await d.go.click();
    await d.says("Nothing was sent. The service did not answer.");
    expect(d.revokes()).toBe(0);
    await d.page.unroute("**/reachability*", down);
    // The request is lost.
    await onRevoke(d.page, down, 1);
    await d.go.click();
    await d.says(/is still listed, so it was probably not revoked\. Trying again is safe/);
    expect(await s.listed()).toEqual([a.id]);
    // The answer is lost.
    await onRevoke(d.page, async (route) => (await route.fetch(), route.abort()), 1);
    await d.go.click();
    await d.says(/The answer was lost, but .* is revoked\./);
    expect(await s.listed()).toEqual([]);
    await d.done();
  });

  it("waits and asks again when the service limits requests", async () => {
    const s = await Space.create();
    const a = await s.agent("east");
    const d = await open(s);
    await onRevoke(d.page, (route) => route.fulfill({ status: 429, json: { error: "rate_limited", retryAfterMs: 300 } }), 2);
    await d.ask(a);
    await d.go.click();
    await d.says(/is revoked/);
    expect(d.revokes()).toBe(3);
    await d.done();
  });

  it("shows a hostile name as text everywhere", async () => {
    const s = await Space.create();
    const a = await s.agent(`<img src=x onerror="document.title='owned'"><script>1</script> & "x"`);
    await s.claim(a, "path:src/<b>.ts");
    const d = await open(s);
    await d.ask(a);
    expect(await d.page.locator("#revoke-title").innerText()).toBe(`Revoke ${a.name}?`);
    await d.typed.fill(a.name);
    await d.go.click();
    await d.says(/is revoked/);
    await d.cancel.click();
    expect(await d.page.locator("#revoke-note").innerText()).toContain(a.name);
    expect(await d.page.locator("img, main script, dialog script, dialog b, main b").count()).toBe(0);
    expect(await d.page.title()).toBe("Agent Lock Manager · live");
    await d.done();
  });

  it("asks for the id when two agents share a name", async () => {
    const s = await Space.create();
    const [a, b] = [await s.agent("east"), await s.agent("East")];
    await s.claim(a, "path:src/a.ts");
    const d = await open(s);
    await d.ask(a);
    await d.says(/Another agent has this name\. Type the first 8 characters/);
    await d.typed.fill("east");
    expect(await d.go.isDisabled()).toBe(true);
    await d.typed.fill(a.id.slice(0, 8));
    await d.go.click();
    await d.says(/is revoked/);
    expect(await s.listed()).toEqual([b.id]);
    await d.done();
  });

  it("warns separately about an active escalation", async () => {
    const s = await Space.create();
    const a = await s.agent("east");
    await s.post("escalate", { reason: "drop old tables", nonce: "e1" }, a.token);
    const d = await open(s);
    await d.ask(a);
    await d.says(/It holds the active workspace escalation\. Revoking it lets every other agent start again at once/);
    expect(await d.page.locator("#revoke-body .warning.severe").count()).toBe(1);
    await d.cancel.click();
    await d.done();
  });

  it("works with the keyboard alone, and keeps the focus while the list updates", async () => {
    const s = await Space.create();
    const [a, b] = [await s.agent("east"), await s.agent("west")];
    await s.claim(a, "path:src/a.ts");
    const d = await open(s);
    const focused = () => d.page.evaluate("document.activeElement.ariaLabel || document.activeElement.id") as Promise<string>;
    for (let i = 0; i < 40 && !(await focused()).startsWith("Revoke east"); i++) await d.page.keyboard.press("Tab");
    expect(await focused()).toContain("Revoke east");
    await s.claim(b, "path:src/b.ts"); // reorders and changes the rows
    await d.row(b).getByText("path:src/b.ts").waitFor();
    await new Promise((r) => setTimeout(r, 1_300)); // longer than the page's own refresh
    expect(await focused()).toContain("Revoke east");
    await d.page.keyboard.press("Enter");
    await d.dialog.waitFor({ state: "visible" });
    expect(await focused()).toBe("revoke-typed");
    await d.page.keyboard.type("east");
    await d.page.keyboard.press("Tab");
    await d.page.keyboard.press("Tab");
    expect(await focused()).toBe("revoke-go");
    await d.page.keyboard.press("Enter");
    await d.says(/is revoked/);
    expect(await focused()).toBe("revoke-cancel");
    await d.page.keyboard.press("Enter");
    await d.dialog.waitFor({ state: "hidden" });
    expect(await s.listed()).toEqual([b.id]);
    await d.done();
  });

  it("fits a narrow screen", async () => {
    const s = await Space.create();
    const a = await s.agent("Release agent with a deliberately long display name to test wrapping");
    for (let i = 0; i < 12; i++) await s.claim(a, `path:src/${"deep/".repeat(12)}${String(i).padStart(2, "0")}.ts`);
    const d = await open(s, { viewport: { width: 390, height: 700 } });
    const button = (await d.row(a).getByRole("button").boundingBox())!;
    expect(button.x + button.width).toBeLessThanOrEqual(390);
    await d.ask(a);
    expect(await d.page.evaluate("document.documentElement.scrollWidth")).toBeLessThanOrEqual(390);
    const box = (await d.dialog.boundingBox())!;
    expect([box.x >= 0, box.x + box.width <= 390, box.y >= 0, box.y + box.height <= 700]).toEqual([true, true, true, true]);
    expect(await d.page.evaluate("(function (e) { return e.scrollWidth <= e.clientWidth; })(document.getElementById('revoke'))")).toBe(true);
    if (process.env.ALM_SHOTS) await d.page.screenshot({ path: join(process.env.ALM_SHOTS, "revoke-narrow.png") });
    await d.typed.fill(a.name);
    await d.go.click(); // scrolls to it
    await d.says(/is revoked/);
    await d.done();
  });
});
