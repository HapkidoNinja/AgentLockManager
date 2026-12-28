/// <reference types="node" />
import { randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Browser, type Locator, type Page, type Request, type Route } from "playwright-core";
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
  signOff = (a: Agent) => this.post("sign-off", {}, a.token);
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

/** The WCAG contrast of two computed colours, "rgb(r, g, b)". */
function contrast(a: string, b: string) {
  const light = (c: string) => {
    const [r, g, bl] = c.match(/[\d.]+/g)!.map((v) => (Number(v) / 255 <= 0.04045 ? Number(v) / 255 / 12.92 : ((Number(v) / 255 + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * bl;
  };
  const [x, y] = [light(a), light(b)].sort((p, q) => q - p);
  return (x + 0.05) / (y + 0.05);
}

const isRevoke = (r: Request) => r.method() === "POST" && new URL(r.url()).pathname.endsWith("/revoke");

/** The dashboard of a workspace, connected as a person would. Fails the test if the page errs or its security policy is hit. */
async function open(s: Space, opts: { token?: string; viewport?: typeof WIDE; touch?: boolean; scheme?: "light" | "dark"; before?: (page: Page) => Promise<void> } = {}) {
  const context = await browser.newContext({ viewport: opts.viewport ?? WIDE, hasTouch: opts.touch, isMobile: opts.touch, colorScheme: opts.scheme });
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
  const row = (a: Agent) => page.locator("#agents tr", { has: page.locator(`td[title="${a.id}"]`) });
  const button = page.locator("#revoke-ticked");
  const tick = async (on: boolean, ...agents: Agent[]) => {
    for (const a of agents) await row(a).getByRole("checkbox").setChecked(on);
  };
  return {
    page, dialog, row, tick,
    /** The one button above the list. */
    button,
    go: page.locator("#revoke-go"),
    cancel: page.locator("#revoke-cancel"),
    ask: async (...agents: Agent[]) => {
      await tick(true, ...agents);
      await button.click();
      await dialog.waitFor({ state: "visible" });
    },
    /** The ids of the ticked agents. */
    ticks: async () => (await page.locator("#agents tr:has(input:checked) td[title]").evaluateAll((cells: any[]) => cells.map((c) => String(c.title)))).sort(),
    lines: () => page.locator("#revoke-list li").allInnerTexts(),
    focused: () => page.evaluate("document.activeElement.ariaLabel || document.activeElement.id") as Promise<string>,
    says: (text: string | RegExp) =>
      dialog.getByText(text).first().waitFor({ state: "visible" }).catch(async () => {
        throw new Error(`The dialog does not say ${text}. It says:\n${await dialog.innerText()}\nProblems: ${problems.join("; ") || "none"}`);
      }),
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
  // ----- The list. The first test waits longest: an agent takes 20 seconds to go dark. -----

  it("shows inactive agents without alarm, and in the dialog puts first what is active or holds something", async () => {
    const s = await Space.create();
    const [idle, holds, awake, unseen] = [await s.agent("done"), await s.agent("holds"), await s.agent("awake"), await s.agent("unseen")];
    await s.heard(idle);
    await s.claim(holds, "path:src/a.ts");
    await s.dark(idle, holds);
    await s.claim(awake, "path:src/b.ts");
    await s.claim(awake, "path:src/a.ts", { wait: {} }).catch(() => undefined);
    const d = await open(s);
    const badge = d.row(idle).locator(".reach");
    expect(await badge.innerText()).toBe("inactive");
    expect(await d.page.locator("#agents .reach").allInnerTexts()).toEqual(["active", "inactive", "inactive", "unseen"]);
    const look = (scheme: "light" | "dark") => d.page.emulateMedia({ colorScheme: scheme }).then(() => badge.evaluate((e: any) => { const c = e.ownerDocument.defaultView.getComputedStyle(e); return [c.color, c.backgroundColor, c.borderRadius].join(" "); }));
    expect([await look("light"), await look("dark")]).toEqual(Array(2).fill("rgb(255, 255, 255) rgb(90, 96, 106) 8px"));
    // Nowhere does a reader find the API's word, also not in the ledger's events.
    await until(async () => (await d.page.locator("#ledger").innerText()).includes("agent_inactive"));
    // The one exception is the name of an API setting, in the row of the change that this test made.
    expect((await d.page.locator("main").innerText()).replaceAll("darkAfterMs", "")).not.toMatch(/dark/i);

    await d.ask(idle, unseen, holds, awake);
    expect(await d.page.locator("#revoke-title").innerText()).toBe("Revoke 4 agents?");
    const lines = (await d.lines()).map((l) => l.replace(/\s+/g, " "));
    const id = (a: Agent) => a.id.slice(0, 8);
    // In the table "done" comes before "holds". Here the one that holds a file does.
    expect(lines).toEqual([`awake ${id(awake)} active holds path:src/b.ts`, `holds ${id(holds)} inactive holds path:src/a.ts`,
      `done ${id(idle)} inactive`, `unseen ${id(unseen)} unseen`]);
    await d.says("1 of these is still active, and 1 more still holds files. Revoking frees their files, but doesn't stop their windows.");
    await d.says("If any has an open pull request, its merge check will fail.");
    expect(await d.dialog.innerText()).not.toMatch(/dark/i);
    await d.cancel.click();
    // Nothing to warn of when none is active or holds anything.
    await d.tick(false, holds, awake);
    await d.button.click();
    expect(await d.page.locator("dialog .warning:visible").count()).toBe(0);
    await d.done();
  });

  it("offers nothing to an agent's token, and the service refuses the request made by hand", async () => {
    const s = await Space.create();
    const [a, b] = [await s.agent("east"), await s.agent("west")];
    const d = await open(s, { token: a.token });
    expect(await d.page.locator("#agents input:visible, #tick-all:visible, #revoke-ticked:visible").count()).toBe(0);
    const status = await d.page.evaluate(`fetch("/v1/workspaces/${s.name}/revoke", { method: "POST", headers: { authorization: "Bearer ${a.token}", "content-type": "application/json" }, body: JSON.stringify({ agentId: "${b.id}" }) }).then((r) => r.status)`);
    expect(status).toBe(403);
    expect(await s.listed()).toContain(b.id);
    await d.done();
  });

  it("ticks only what the reader ticks, counts it, and keeps it while the list updates", async () => {
    const s = await Space.create();
    const [a, b, c] = [await s.agent("east"), await s.agent("west"), await s.agent("north")];
    await s.heard(a); // an active agent can be ticked too
    const d = await open(s);
    const all = d.page.locator("#tick-all");
    const state = async () => [await d.ticks(), await d.button.innerText(), await d.button.isDisabled(), await all.isChecked(), await all.evaluate((e: any) => e.indeterminate)];
    expect(await state()).toEqual([[], "Revoke (0)", true, false, false]);
    await d.tick(true, a, b);
    expect(await state()).toEqual([[a.id, b.id].sort(), "Revoke (2)", false, false, true]);

    // Rows change, move and arrive, and the page's own refresh passes. A new agent is not ticked.
    await s.claim(b, "path:src/b.ts");
    const late = await s.agent("late");
    await d.row(late).waitFor();
    await d.row(b).getByText("path:src/b.ts").waitFor();
    await new Promise((r) => setTimeout(r, 1_300));
    expect(await state()).toEqual([[a.id, b.id].sort(), "Revoke (2)", false, false, true]);

    // One that somebody else revokes disappears, and its tick with it.
    await s.post("revoke", { agentId: b.id });
    await d.row(b).waitFor({ state: "detached" });
    expect(await state()).toEqual([[a.id], "Revoke (1)", false, false, true]);

    // The box in the header: from some to all, and from all to none. With all ticked, a new agent makes it mixed again.
    await all.click();
    expect(await state()).toEqual([[a.id, c.id, late.id].sort(), "Revoke (3)", false, true, false]);
    const later = await s.agent("later");
    await d.row(later).waitFor();
    expect(await state()).toEqual([[a.id, c.id, late.id].sort(), "Revoke (3)", false, false, true]);
    await all.click();
    await all.click();
    expect(await state()).toEqual([[], "Revoke (0)", true, false, false]);
    await d.done();
  });

  // ----- After the dialog: what happens to the ticks -----

  it("keeps every tick and the count when it is cancelled, by button or Escape, and sends nothing", async () => {
    const s = await Space.create();
    const [a, b, c] = [await s.agent("east"), await s.agent("west"), await s.agent("north")];
    const d = await open(s);
    await d.tick(true, a, b);
    for (const leave of [() => d.cancel.click(), () => d.page.keyboard.press("Escape")]) {
      await d.button.click();
      await until(async () => (await d.focused()) === "revoke-cancel"); // it starts on Cancel
      await leave();
      await d.dialog.waitFor({ state: "hidden" });
      expect(await d.ticks()).toEqual([a.id, b.id].sort());
      expect(await d.button.innerText()).toBe("Revoke (2)");
      expect(await d.focused()).toBe("revoke-ticked");
    }
    expect(d.revokes()).toBe(0);
    expect((await s.listed()).sort()).toEqual([a.id, b.id, c.id].sort());
    await d.done();
  });

  it("removes the rows of revoked agents, and their ticks with them", async () => {
    const s = await Space.create();
    const [a, b, c] = [await s.agent("east"), await s.agent("west"), await s.agent("north")];
    const d = await open(s);
    await d.ask(a, b);
    await d.go.click();
    await d.says("Revoked 2 of 2.");
    for (const x of [a, b]) await d.row(x).waitFor({ state: "detached" });
    await d.cancel.click();
    expect(await d.ticks()).toEqual([]);
    expect([await d.button.innerText(), await d.button.isDisabled()]).toEqual(["Revoke (0)", true]);
    // The button is disabled now. The browser says that the dialog closed a moment after it did, and only then does the page move the focus.
    await until(async () => (await d.focused()) === "agents-title");
    expect(await s.listed()).toEqual([c.id]);
    await d.done();
  });

  it("leaves the rows it could not revoke, still ticked, says why for each, and can try again", async () => {
    const s = await Space.create();
    const all = [await s.agent("a1"), await s.agent("a2"), await s.agent("a3"), await s.agent("a4"), await s.agent("a5")];
    const d = await open(s);
    const [, wakes, gets, lost] = all;
    // The second is heard from, and the third gets a lease, just before its own turn. The fourth's request is lost.
    await d.page.route(`**/reachability?agentId=${wakes.id}`, async (route) => (await s.heard(wakes), route.continue()));
    await d.page.route(`**/reachability?agentId=${gets.id}`, async (route) => (await s.claim(gets, "path:src/a.ts"), route.continue()), { times: 1 });
    await onRevoke(d.page, (route) => (route.request().postData()!.includes(lost.id) ? route.abort() : route.continue()));
    await d.ask(...all);
    // The order is the list's, which the test does not choose: only what became of each matters.
    await d.go.click();
    await d.says(/^Revoked \d of 5\.$/);
    const said = await d.dialog.innerText();
    const left = await s.listed();
    expect(left).toContain(lost.id);
    expect(said).toMatch(/a4 \(.*is still listed, so it was probably not revoked/);
    for (const a of all) expect(said).toContain(`${a.name} (`);
    await d.cancel.click();
    await until(async () => (await d.page.locator("#agents tr").count()) === left.length);
    expect(await d.ticks()).toEqual([...left].sort());
    expect(await d.button.innerText()).toBe(`Revoke (${left.length})`);

    await d.page.unrouteAll();
    await d.button.click();
    await d.go.click();
    await d.says(/is revoked/);
    await until(async () => (await s.listed()).length === 0);
    await d.done();
  });

  it("leaves alone an agent that came back or got a lease before its turn, and goes on with the rest", async () => {
    const s = await Space.create();
    const all = [await s.agent("a1"), await s.agent("a2"), await s.agent("a3"), await s.agent("a4")];
    const d = await open(s);
    await d.ask(...all);
    const order = (await d.lines()).map((l) => all.find((a) => l.includes(a.id.slice(0, 8)))!);
    const [, wakes, gets] = order;
    await d.page.route(`**/reachability?agentId=${wakes.id}`, async (route) => (await s.heard(wakes), route.continue()));
    await d.page.route(`**/reachability?agentId=${gets.id}`, async (route) => (await s.claim(gets, "path:src/a.ts"), route.continue()));
    await d.go.click();
    await d.says("Revoked 2 of 4.");
    await d.says(`${wakes.name} (${wakes.id.slice(0, 8)}) was left alone: it was heard from again.`);
    await d.says(`${gets.name} (${gets.id.slice(0, 8)}) was left alone: it was just granted path:src/a.ts.`);
    await d.cancel.click();
    expect(await d.ticks()).toEqual([wakes.id, gets.id].sort());
    expect((await s.listed()).sort()).toEqual([wakes.id, gets.id].sort());
    await d.done();
  });

  // ----- The dialog -----

  it("says what ends, revokes, and names the admin's token in the ledger", async () => {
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
    for (const part of ["Revoke 1 agent?", "Permanent. Its tokens stop working.", "East lane", a.id.slice(0, 8), "active", "holds path:src/a.ts, path:src/b.ts; waits for path:tests/",
      "It is still active. Revoking frees its files, but doesn't stop its window.", "If it has an open pull request, its merge check will fail."]) expect(text).toContain(part);
    expect(text).not.toContain("path:docs/");
    expect(await d.page.locator("dialog input").count()).toBe(0); // no typing
    await d.go.click();
    await d.says(/is revoked\. Leases ended: path:src\/a\.ts \(exclusive\), path:src\/b\.ts \(shared\)\./);
    await d.row(a).waitFor({ state: "detached" });
    expect(await s.listed()).toEqual([b.id]);
    expect((await s.get("state")).leases.map((l: any) => l.agentId)).toEqual([b.id, b.id]);
    const row = (await s.get("ledger")).find((e: any) => e.event === "agent_revoked");
    expect(row).toMatchObject({ agentId: a.id, actor: { role: "admin", tokenId: s.admin.id } });
    expect(d.revokes()).toBe(1);
    await d.done();
  });

  it("says so when an agent gets a lease while the dialog is open, and does not take a click at that moment", async () => {
    const s = await Space.create();
    const [a, b] = [await s.agent("east"), await s.agent("west")];
    const d = await open(s);
    await d.ask(a, b);
    await s.claim(b, "path:src/late.ts");
    await d.says(/Since you opened this, west \(.*\) was granted: path:src\/late\.ts\./);
    await d.go.evaluate((e: any) => e.click()); // a click that was already on its way
    expect(await d.go.getAttribute("aria-disabled")).toBe("true");
    expect(d.revokes()).toBe(0);
    expect((await d.lines())[0]).toContain("west"); // it moved to the top
    await d.says("1 of these is still active. Revoking frees their files, but doesn't stop their windows.");
    await d.go.click();
    await d.says("Revoked 2 of 2.");
    await d.done();
  });

  it("asks the service again before it sends: with no live update it still stops, says what is new, and sends nothing", async () => {
    const s = await Space.create();
    const [a, b, c] = [await s.agent("east"), await s.agent("west"), await s.agent("north")];
    let muted = false;
    const d = await open(s, {
      before: (page) => page.routeWebSocket(/\/live\?/, (ws) => {
        const server = ws.connectToServer();
        server.onMessage((m) => { if (!muted) ws.send(m); });
      }),
    });
    await d.ask(a, b, c);
    muted = true;
    await s.claim(a, "path:src/late.ts");
    await s.post("revoke", { agentId: c.id });
    await d.go.click();
    await d.says(/Since you opened this, east \(.*\) was granted: path:src\/late\.ts\./);
    await d.says(/north \(.*\) is already revoked\./);
    await d.says("Nothing was sent. Look again, then confirm.");
    expect(await d.focused()).toBe("revoke-cancel");
    expect(await d.page.locator("#revoke-title").innerText()).toBe("Revoke 2 agents?");
    expect(d.revokes()).toBe(0);
    await d.go.click();
    await d.says("Revoked 2 of 2.");
    await d.done();
  });

  it("names a lease granted in the last moment, between that check and the revocation", async () => {
    const s = await Space.create();
    const a = await s.agent("east");
    const d = await open(s);
    await onRevoke(d.page, async (route) => (await s.claim(a, "path:src/last.ts"), route.continue()));
    await d.ask(a);
    await d.go.click();
    await d.says(/Granted at the last moment: path:src\/last\.ts \(exclusive\)\./);
    await d.done();
  });

  it("reports the leases that the service ended, not those it saw before", async () => {
    const s = await Space.create();
    const a = await s.agent("east");
    await s.claim(a, "path:src/a.ts");
    const gone = (await s.claim(a, "path:src/b.ts")).lease;
    const d = await open(s);
    await onRevoke(d.page, async (route) => (await s.post("release", { leaseId: gone.id }, a.token), route.continue()));
    await d.ask(a);
    await d.go.click();
    await d.says(/is revoked\. Leases ended: path:src\/a\.ts \(exclusive\)\.$/);
    expect(await d.dialog.innerText()).not.toContain(gone.key);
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
    await d.cancel.click();
    expect(await d.ticks()).toEqual([a.id]);
    await d.button.click();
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
    await d.cancel.click();
    // The answer is lost.
    await onRevoke(d.page, async (route) => (await route.fetch(), route.abort()), 1);
    await d.button.click();
    await d.go.click();
    await d.says(/The answer was lost, but .* is revoked\./);
    expect(await s.listed()).toEqual([]);
    await d.done();
  });

  it("does not say that nothing was sent after a request whose answer was lost", async () => {
    const s = await Space.create();
    const [a, b] = [await s.agent("east"), await s.agent("west")];
    const d = await open(s);
    const down = (route: Route) => route.abort();
    await onRevoke(d.page, down);
    await d.ask(a);
    await d.go.click();
    await d.says(/is still listed, so it was probably not revoked/);
    await d.cancel.click();
    // A second try does not get as far as sending.
    await d.page.route("**/reachability*", down);
    await d.button.click();
    await d.go.click();
    await d.says("Nothing more was sent. The service did not answer.");
    // The first request arrives after all.
    await s.post("revoke", { agentId: a.id });
    await d.says(/east \(.*is revoked\. A request sent from here may have done it\./);
    expect(await d.dialog.innerText()).not.toContain("Nothing was sent");
    await d.cancel.click();
    // Another agent, revoked by someone else while the dialog is open: here nothing was sent.
    await d.ask(b);
    await s.post("revoke", { agentId: b.id });
    await d.says(/west \(.*is already revoked\./);
    await d.says("Nothing was sent.");
    await d.done();
  });

  it("does not say so either while the request is still on its way", async () => {
    const s = await Space.create();
    const a = await s.agent("east");
    const d = await open(s);
    let letGo = () => {};
    const held = new Promise<void>((r) => (letGo = r));
    await onRevoke(d.page, async (route) => (await held, route.continue()));
    await d.ask(a);
    await d.go.click();
    await until(() => d.revokes() === 1);
    for (let i = 0; i < 6 && (await d.dialog.isVisible()); i++) await d.page.keyboard.press("Escape");
    await d.dialog.waitFor({ state: "hidden" });
    await d.button.click();
    await d.dialog.waitFor({ state: "visible" });
    letGo();
    await d.says(/east \(.*is revoked\. A request sent from here may have done it\./);
    expect(await d.dialog.innerText()).not.toContain("Nothing was sent");
    expect(await s.listed()).toEqual([]);
    await d.done();
  });

  // ----- Agents that signed off (docs/issues/148) -----

  it("lists signed-off agents last in the one table, ticks them with all the others, and revokes them without a warning for them", async () => {
    const s = await Space.create();
    const [off1, off2, unseen, awake] = [await s.agent("a-off-one"), await s.agent("b-off-two"), await s.agent("unseen"), await s.agent("z-awake")];
    await s.signOff(off1);
    await s.signOff(off2);
    await s.heard(awake);
    const d = await open(s);
    expect(await d.page.locator("#agents .reach").allInnerTexts()).toEqual(["active", "unseen", "signed off", "signed off"]);
    await d.page.locator("#tick-all").check();
    expect(await d.ticks()).toEqual([off1.id, off2.id, unseen.id, awake.id].sort());
    expect(await d.button.innerText()).toBe("Revoke (4)");

    // Only signed-off agents: nothing to warn of.
    await d.tick(false, awake, unseen);
    await d.button.click();
    await d.says("All of these have signed off and hold nothing.");
    expect(await d.page.locator("#revoke-title").innerText()).toBe("Revoke 2 agents?");
    expect(await d.page.locator("#revoke-active").innerText()).toBe("");
    await d.cancel.click();

    // Together with an active one: the warning counts that one only, and it is named first.
    await d.ask(awake, unseen);
    await d.says("1 of these is still active. Revoking frees their files, but doesn't stop their windows.");
    await d.says("2 of these have signed off and hold nothing.");
    expect(await d.page.locator("#revoke-title").innerText()).toBe("Revoke 4 agents?");
    const lines = await d.lines();
    expect(lines[0]).toContain("z-awake");
    expect(lines[1]).toContain("unseen");
    expect(lines.slice(2).join()).toMatch(/a-off-one.*signed off.*b-off-two.*signed off/s);
    await d.go.click();
    await d.says("Revoked 4 of 4.");
    expect(await s.listed()).toEqual([]);
    await d.done();
  });

  it("sorts active, quiet, inactive, unseen, signed off, and keeps ticks as an agent moves from state to state", async () => {
    const s = await Space.create();
    // Named against the order, so that sorting by name alone would fail.
    const [off, unseen, idle, moves, awake] = [await s.agent("a-off"), await s.agent("b-unseen"), await s.agent("c-idle"), await s.agent("d-moves"), await s.agent("e-awake")];
    await s.signOff(off);
    await s.heard(idle);
    await new Promise((r) => setTimeout(r, 11_000));
    await s.heard(moves); // quiet from 10 to 20 seconds from now
    await s.dark(idle);
    const d = await open(s);
    const table = async () => (await d.page.locator("#agents tr").allInnerTexts()).map((t) => t.match(/([a-e]-\w+) \(.*?\)\s+(active|quiet|inactive|unseen|signed off)/)!.slice(1).join(": "));
    const becomes = async (...rows: string[]) => {
      await until(async () => (await table()).join() === rows.join(), 15_000).catch(async () => expect(await table()).toEqual(rows));
    };
    await s.claim(awake, "path:src/a.ts"); // a heartbeat alone sends the page nothing
    await becomes("e-awake: active", "d-moves: quiet", "c-idle: inactive", "b-unseen: unseen", "a-off: signed off");
    const ticked = [moves.id, off.id].sort();
    await d.tick(true, moves, off);
    const kept = async () => expect([await d.ticks(), await d.button.innerText()]).toEqual([ticked, "Revoke (2)"]);

    // By the page's own clock, or from the alarm. e-awake may turn quiet meanwhile.
    await until(async () => (await table()).includes("d-moves: inactive"), 15_000);
    await kept();
    const { lease } = await s.claim(moves, "path:src/b.ts");
    await until(async () => (await table()).includes("d-moves: active"));
    await kept();
    await s.post("release", { leaseId: lease.id }, moves.token);
    await s.signOff(moves);
    await until(async () => (await table()).slice(-2).join() === "a-off: signed off,d-moves: signed off");
    await kept();
    await s.claim(off, "path:src/c.ts");
    await until(async () => (await table()).includes("a-off: active"));
    await kept();
    await d.done();
  });

  it("shows signed off as a quiet badge of the same shape, readable in light and dark", async () => {
    const s = await Space.create();
    const [awake, off] = [await s.agent("awake"), await s.agent("off")];
    await s.heard(awake);
    await s.signOff(off);
    for (const scheme of ["light", "dark"] as const) {
      const d = await open(s, { scheme });
      const look = (a: Agent) => d.row(a).locator(".reach").evaluate((e: any) => {
        const win = e.ownerDocument.defaultView, c = win.getComputedStyle(e);
        const probe = e.ownerDocument.createElement("i");
        probe.style.color = "var(--warn)";
        e.append(probe);
        const warn = win.getComputedStyle(probe).color;
        probe.remove();
        return { shape: [c.borderRadius, c.borderWidth, c.borderStyle, c.padding, c.fontSize].join(), text: c.color, fill: c.backgroundColor, edge: c.borderTopColor, warn };
      });
      const [quiet, other] = [await look(off), await look(awake)];
      expect(quiet.shape).toBe(other.shape);
      expect([quiet.text, quiet.fill, quiet.edge]).not.toContain(quiet.warn);
      expect(contrast(quiet.text, quiet.fill)).toBeGreaterThanOrEqual(4.5);
      await d.done();
    }
  });

  it("stops when a signed-off agent comes back while the dialog is open, and keeps tick and focus as its row moves", async () => {
    const s = await Space.create();
    const [a, b] = [await s.agent("east"), await s.agent("west")];
    await s.heard(b);
    await s.signOff(a);
    const d = await open(s);
    await d.ask(a);
    await d.says("It has signed off and holds nothing.");
    await s.claim(a, "path:src/back.ts");
    await d.says(/Since you opened this, east \(/);
    await d.says(/still active/);
    expect(await d.dialog.innerText()).not.toContain("signed off");
    expect(d.revokes()).toBe(0);
    await d.cancel.click();
    expect(await d.ticks()).toEqual([a.id]);

    const last = d.page.locator("#agents tr").last();
    await d.row(a).getByRole("checkbox").focus();
    await s.post("release", { leaseId: (await s.get("state")).leases[0].id }, a.token);
    await s.signOff(a);
    await last.getByText("signed off").waitFor();
    expect(await last.innerText()).toContain("east");
    expect(await d.focused()).toContain("Select east");
    expect(await d.ticks()).toEqual([a.id]);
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

  it("shows hostile and shared names as text, for one agent and for several", async () => {
    const s = await Space.create();
    const hostile = `<img src=x onerror="document.title='owned'"><script>1</script> & "x"`;
    const [a, twin, b] = [await s.agent(hostile), await s.agent(hostile), await s.agent("east")];
    await s.claim(a, "path:src/<b>.ts");
    const d = await open(s);
    const clean = async () => {
      expect(await d.page.locator("img, main script, dialog script, dialog b, main b").count()).toBe(0);
      expect(await d.page.title()).toBe("Agent Lock Manager · live");
    };
    await d.ask(a, b);
    const line = (await d.lines()).find((l) => l.includes(a.id.slice(0, 8)))!; // the id tells it from its twin
    expect([line.includes(hostile), line.includes("path:src/<b>.ts")]).toEqual([true, true]);
    await clean();
    await d.go.click();
    await d.says("Revoked 2 of 2.");
    await d.says(`${hostile} (${a.id.slice(0, 8)}) is revoked.`);
    await clean();
    expect(await s.listed()).toEqual([twin.id]);
    await d.cancel.click();
    await d.ask(twin);
    await d.go.click();
    await d.says(`${hostile} (${twin.id.slice(0, 8)}) is revoked.`);
    await clean();
    await d.done();
  });

  it("shows two spaces in a key as two, in the lists and in the dialog (issue 156)", async () => {
    const s = await Space.create();
    const a = await s.agent("spaces");
    await s.claim(a, "path:src/a  b.ts");
    const d = await open(s);
    await until(async () => (await d.page.locator("#ledger").innerText()).includes("path:src/a  b.ts"));
    expect(await d.page.locator("#resources").innerText()).toContain("path:src/a  b.ts");
    expect(await d.row(a).innerText()).toContain("path:src/a  b.ts");
    await d.ask(a);
    expect((await d.lines())[0]).toContain("holds path:src/a  b.ts");
    await s.claim(a, "path:src/c  d.ts");
    await until(async () => (await d.page.locator("#revoke-alert").innerText()).includes("path:src/c  d.ts"));
    await d.cancel.click();
    await d.done();
  });

  it("warns separately, and more strongly, about an active escalation", async () => {
    const s = await Space.create();
    const [a, b] = [await s.agent("east"), await s.agent("west")];
    await s.post("escalate", { reason: "drop old tables", nonce: "e1" }, a.token);
    const d = await open(s);
    await d.ask(a, b);
    await d.says(/^east \(.*\) holds the active workspace escalation\. Every other agent starts again at once/);
    expect(await d.page.locator("#revoke-escalation.severe:visible").count()).toBe(1);
    expect((await d.lines())[0]).toContain("holds the workspace escalation (active)");
    await d.cancel.click();
    await d.tick(false, a);
    await d.button.click();
    expect(await d.page.locator("#revoke-escalation:visible").count()).toBe(0);
    await d.done();
  });

  it("works with the keyboard alone, and keeps the focus while the list updates", async () => {
    const s = await Space.create();
    const [a, b] = [await s.agent("east"), await s.agent("west")];
    await s.claim(a, "path:src/a.ts");
    const d = await open(s);
    const tabTo = async (name: string) => {
      for (let i = 0; i < 40 && !(await d.focused()).startsWith(name); i++) await d.page.keyboard.press("Tab");
      expect(await d.focused()).toContain(name);
    };
    await tabTo("Select east");
    await d.page.keyboard.press("Space");
    await s.claim(b, "path:src/b.ts"); // reorders and changes the rows
    await d.row(b).getByText("path:src/b.ts").waitFor();
    await new Promise((r) => setTimeout(r, 1_300)); // longer than the page's own refresh
    expect(await d.focused()).toContain("Select east");
    expect(await d.ticks()).toEqual([a.id]);
    for (let i = 0; i < 6 && (await d.focused()) !== "revoke-ticked"; i++) await d.page.keyboard.press("Shift+Tab");
    await d.page.keyboard.press("Enter");
    await d.dialog.waitFor({ state: "visible" });
    expect(await d.focused()).toBe("revoke-cancel");
    await d.page.keyboard.press("Tab");
    expect(await d.focused()).toBe("revoke-go");
    await d.page.keyboard.press("Enter");
    await d.says(/is revoked/);
    expect(await d.focused()).toBe("revoke-cancel");
    await d.page.keyboard.press("Enter");
    await d.dialog.waitFor({ state: "hidden" });
    expect(await s.listed()).toEqual([b.id]);
    await d.done();
  });

  it("fits a narrow screen, and works by touch", async () => {
    const s = await Space.create();
    const [a, b] = [await s.agent("Release agent with a deliberately long display name to test wrapping"), await s.agent("east")];
    for (let i = 0; i < 12; i++) await s.claim(a, `path:src/${"deep/".repeat(12)}${String(i).padStart(2, "0")}.ts`);
    const d = await open(s, { viewport: { width: 390, height: 700 }, touch: true });
    const inside = async (what: Locator) => {
      const box = (await what.boundingBox())!;
      expect([box.x >= 0, box.x + box.width <= 390]).toEqual([true, true]);
      return box;
    };
    for (const tick of [d.page.locator(".tick label").first(), d.row(a).locator("label"), d.row(b).locator("label")]) {
      const box = await inside(tick);
      expect([box.width >= 44, box.height >= 44]).toEqual([true, true]);
    }
    await d.page.getByText("Select all").tap();
    expect(await d.ticks()).toEqual([a.id, b.id].sort());
    await d.row(b).locator("label").tap();
    expect(await d.button.innerText()).toBe("Revoke (1)");
    expect((await inside(d.button)).height).toBeGreaterThanOrEqual(44);
    await d.button.tap();
    await d.dialog.waitFor({ state: "visible" });
    expect(await d.page.evaluate("document.documentElement.scrollWidth")).toBeLessThanOrEqual(390);
    const box = await inside(d.dialog);
    expect([box.y >= 0, box.y + box.height <= 700]).toEqual([true, true]);
    expect(await d.dialog.evaluate((e: any) => e.scrollWidth <= e.clientWidth)).toBe(true);
    await d.go.tap();
    await d.says(/is revoked/);
    expect(await s.listed()).toEqual([b.id]);
    await d.done();
  });
});
