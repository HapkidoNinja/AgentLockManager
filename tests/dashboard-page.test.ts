import { describe, expect, it, vi } from "vitest";
import { NOT_VALID } from "../src/core/refusals";
import { REFUSAL_REASONS } from "../src/core/types";
import { routeDashboard } from "../src/dashboard/route";

/**
 * The dashboard page's inline script must parse. The page is one TypeScript template literal,
 * so an escape such as "\n" written in the script becomes a real newline in the served
 * JavaScript, and the browser rejects the whole script: nothing runs, and Connect falls back to
 * a native form submit that the CSP blocks. workerd refuses to compile code at runtime, so this
 * runs in Node, on the page exactly as the Worker's dashboard route serves it.
 */
async function servedPage(path = "/dashboard/demo"): Promise<{ html: string; csp: string }> {
  const res = routeDashboard(new Request(`https://alm.example.com${path}`));
  if (!(res instanceof Response)) throw new Error("expected the dashboard route to serve the page");
  expect(res.status).toBe(200);
  return { html: await res.text(), csp: res.headers.get("content-security-policy") ?? "" };
}

function inlineScripts(html: string): { attrs: string; body: string }[] {
  return [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)].map((m) => ({ attrs: m[1], body: m[2] }));
}

/** Runs the page's whole script over a DOM that only holds text, and hands it frames as its socket would. */
function runPage(html: string) {
  class FakeNode {
    children: FakeNode[] = [];
    text = "";
    [key: string]: unknown;
    // As in a browser, what is not a node becomes text, null included.
    append(...nodes: unknown[]) { this.children.push(...nodes.map((c) => (c instanceof FakeNode ? c : Object.assign(new FakeNode(), { text: String(c) })))); }
    replaceChildren(...nodes: unknown[]) { this.children = []; this.text = ""; this.append(...nodes); }
    addEventListener() {}
    set innerHTML(_: string) { throw new Error("the page must not parse HTML"); }
    set outerHTML(_: string) { throw new Error("the page must not parse HTML"); }
    insertAdjacentHTML() { throw new Error("the page must not parse HTML"); }
    get firstChild() { return this.children[0]; }
    get textContent(): string { return this.text + this.children.map((c) => c.textContent).join(""); }
    set textContent(t: string) { this.children = []; this.text = t; }
  }
  const byId = new Map<string, FakeNode>();
  const text = (t: string) => Object.assign(new FakeNode(), { text: t });
  const document = {
    hidden: true,
    getElementById: (id: string) => byId.get(id) ?? byId.set(id, new FakeNode()).get(id)!,
    createElement: () => new FakeNode(),
    createTextNode: text,
  };
  const sockets: { onmessage?: (m: { data: string }) => void }[] = [];
  class FakeSocket { constructor() { sockets.push(this); } }
  const timers: (() => void)[] = [];
  const scope = {
    document, Node: FakeNode, WebSocket: FakeSocket, location: { pathname: "/dashboard/demo", protocol: "https:", host: "alm.example.com" },
    history: {}, sessionStorage: { getItem: () => null }, setInterval: (fn: () => void) => timers.push(fn), setTimeout: () => 0, clearTimeout: () => {}, fetch: () => new Promise(() => {}),
  };
  new Function(...Object.keys(scope), inlineScripts(html).map((s) => s.body).join("\n"))(...Object.values(scope));
  return {
    frame: (f: unknown) => sockets[0].onmessage!({ data: JSON.stringify(f) }),
    rows: (id: string) => byId.get(id)!.children.map((tr) => tr.children.map((td) => td.textContent)),
    node: (id: string) => byId.get(id)!,
    /** What the page's one-second and one-minute timers do. */
    tick: () => timers.forEach((fn) => fn()),
    /** By resource key: the lines of those that wait, in order. */
    waiters: () => Object.fromEntries(byId.get("resources")!.children.map((tr) => [
      tr.children[2].textContent,
      tr.children[3].children.filter((c) => c.className === "waiters").flatMap((ul) => ul.children.map((li) => li.textContent)),
    ])),
    /** By resource key: what is there besides those lines, which is its holders, or that it is free. */
    holders: () => Object.fromEntries(byId.get("resources")!.children.map((tr) => [tr.children[2].textContent, tr.children[3].children.filter((c) => c.className !== "waiters").map((c) => c.textContent)])),
  };
}

describe("dashboard page script", () => {
  it("parses: every inline script compiles as JavaScript", async () => {
    const { html } = await servedPage();
    const scripts = inlineScripts(html);
    expect(scripts.length).toBeGreaterThan(0);
    for (const { body } of scripts) {
      expect(body.trim()).not.toBe("");
      // Compiles without running: a syntax error throws here, with the message the browser would give.
      expect(() => new Function(body)).not.toThrow();
    }
  });

  it("is the same script on the bare /dashboard page", async () => {
    const a = inlineScripts((await servedPage("/dashboard")).html).map((s) => s.body);
    const b = inlineScripts((await servedPage("/dashboard/demo")).html).map((s) => s.body);
    expect(a).toEqual(b);
  });

  it("runs only nonce-tagged inline scripts, with the CSP's nonce", async () => {
    const { html, csp } = await servedPage();
    const nonce = csp.match(/script-src 'nonce-([A-Za-z0-9]+)'/)?.[1];
    expect(nonce).toBeTruthy();
    for (const { attrs } of inlineScripts(html)) {
      expect(attrs).toContain(`nonce="${nonce}"`);
      expect(attrs).not.toMatch(/\bsrc=/);
    }
    expect(html).not.toContain("__NONCE__");
  });

  it("shows who acted in the ledger, as text only (issue 056)", async () => {
    const { html } = await servedPage();
    expect(html).toContain("<th>Acted by</th>");
    expect(html).not.toMatch(/innerHTML|insertAdjacentHTML|document\.write/);
    // Run the page's own helpers on sample actors.
    const body = inlineScripts(html).map((s) => s.body).join("\n");
    const fn = (name: string) => body.match(new RegExp(`function ${name}\\(a\\) \\{[\\s\\S]*?\\n  \\}`))?.[0];
    const text = new Function(`${fn("actorText")}; return actorText;`)() as (a: unknown) => string;
    const title = new Function(`${fn("actorTitle")}; return actorTitle;`)() as (a: unknown) => string;
    expect(text({ role: "operator" })).toBe("operator");
    expect(text({ role: "admin", tokenId: "0123456789abcdef", label: "ci" })).toBe("admin token 01234567");
    expect(text(undefined)).toBe("");
    expect(title({ role: "agent", tokenId: "t1", agentId: "a1", label: "runner" })).toBe("agent, token t1, agent a1, label runner");
    expect(title(null)).toBe("");
  });

  it("shows each lease row's mode in the ledger, and unknown for a row written without one (issue 128)", async () => {
    const { html } = await servedPage();
    expect(html).toContain("<th>Resource</th><th>Mode</th>");
    // Both spans over the ledger table match its header.
    const columns = html.match(/<thead><tr>(<th[^>]*>Seq<[\s\S]*?)<\/tr><\/thead>/)![1].match(/<th\b/g)!.length;
    expect(html).toContain(`<tbody id="ledger"><tr><td colspan="${columns}"`);
    const body = inlineScripts(html).map((s) => s.body).join("\n");
    expect(body).toContain(`["No events yet."]); td.colSpan = ${columns};`);
    expect(body).toContain('el("td", "", [modeText(e)])');

    const text = new Function(`${body.match(/function modeText\(e\) \{[\s\S]*?\n  \}/)![0]}; return modeText;`)() as (e: unknown) => string;
    for (const event of ["claim_granted", "claim_denied", "upgrade", "takeover", "release", "expire"]) {
      expect(text({ event, mode: "shared" }), event).toBe("shared");
      expect(text({ event, mode: "exclusive" }), event).toBe("exclusive");
      expect(text({ event }), event).toBe("unknown");
    }
    expect(text({ event: "heartbeat" })).toBe("");
    expect(text({ event: "resource_defined" })).toBe("");
  });

  it("lists who was refused for a conflict lately, also one that the queue held back (docs/issues/013)", async () => {
    const { html } = await servedPage();
    expect(html).toContain("The first to wait goes first, unless an administrator has turned the queue off, so a free resource can be kept for a while.");
    const body = inlineScripts(html).map((s) => s.body).join("\n");
    const script = body.match(/function contenders\(key, holders, grants\) \{[\s\S]*?\n  \}/)![0];
    const contenders = (events: object[], holders: object[] = []) =>
      new Function("events", "serverNow", "CONTENDER_WINDOW_MS", `${script}; return contenders;`)(events, () => 1_000, 500)("db", holders, new Map()).map((e: any) => e.agentId);
    const denied = (agentId: string, detail?: string, more = {}) => ({ event: "claim_denied", key: "db", ts: 900, seq: 1, agentId, detail, ...more });
    expect(contenders([denied("a", "conflict"), denied("b", "conflict; behind the wait of a"), denied("c", "conflict; batch of 3: nothing granted")])).toEqual(["a", "b", "c"]);
    expect(contenders([denied("a", "rank_violation: holds x@1"), denied("b", "conflicting"), denied("c"), denied("d", "conflict", { key: "docs" }), denied("e", "conflict", { ts: 400 })])).toEqual([]);
    expect(contenders([denied("a", "conflict")], [{ agentId: "a" }])).toEqual([]);
  });

  it("has the escalation banner (docs/issues/017), hidden until an escalation lease arrives, and renders it as text", async () => {
    const { html } = await servedPage();
    expect(html).toMatch(/<section id="escalation" class="escalation" hidden>/);
    const script = inlineScripts(html).map((s) => s.body).join("\n");
    expect(script).toContain("function renderEscalation()");
    expect(script).not.toMatch(/innerHTML|insertAdjacentHTML|outerHTML/);
  });

  it("has the Agents panel (docs/issues/019) and shows a quiet or dark escalator in the escalation banner", async () => {
    const { html } = await servedPage();
    expect(html).toContain('<tbody id="agents">');
    const script = inlineScripts(html).map((s) => s.body).join("\n");
    expect(script).toContain("function renderAgents()");
    const banner = script.slice(script.indexOf("function renderEscalation()"), script.indexOf("function reachState("));
    expect(banner).toContain("agentStates().get(e.agentId)");
    expect(banner).toContain("escalator inactive: never taken over, the workspace frees when it lapses");
  });

  it("serves the page and the socket for a tenant's workspace, and names a tenant administrator (issue 049)", async () => {
    expect((await servedPage("/dashboard/acme/main")).html).toContain("<script");
    // The socket path continues to the Worker's auth and tenant routing, with its ticket moved into the header.
    const live = routeDashboard(new Request("https://alm.example.com/v1/tenants/acme/workspaces/main/live?ticket_token=almlive_abc", { headers: { upgrade: "websocket" } }));
    expect(live).toBeInstanceOf(Request);
    expect((live as Request).headers.get("authorization")).toBe("Bearer almlive_abc");
    expect(routeDashboard(new Request("https://alm.example.com/dashboard/acme/main/extra"))).toBeUndefined();
    expect(routeDashboard(new Request("https://alm.example.com/v1/tenants/ACME/workspaces/main/live"))).toBeUndefined();

    // The page's own check accepts "workspace" and "tenant/workspace" and nothing else, and builds the matching socket URL.
    const body = inlineScripts((await servedPage()).html).map((s) => s.body).join("\n");
    const re = body.match(/var WORKSPACE_RE = (\/.*\/);/)![1];
    const ok = new Function(`return ${re};`)() as RegExp;
    for (const good of ["main", "acme/main", "a/b.c_d-e", "...", "acme/.x"]) expect(ok.test(good), good).toBe(true);
    for (const bad of ["", "Acme/main", "a/b/c", "/main", "acme/", "a b", "acme:main", ".", "..", "acme/.", "acme/.."]) expect(ok.test(bad), bad).toBe(false);
    expect(body).toContain('"/v1/tenants/" + encodeURIComponent(workspace.split("/")[0]) + "/workspaces/"');

    const text = new Function(`${body.match(/function actorText\(a\) \{[\s\S]*?\n  \}/)![0]}; return actorText;`)() as (a: unknown) => string;
    expect(text({ role: "tenant_admin", tenantId: "acme" })).toBe("tenant admin");
  });

  it("sends its token only in an Authorization header, never in the socket's URL or subprotocol (issue 079)", async () => {
    const script = inlineScripts((await servedPage()).html).map((s) => s.body).join("\n");
    expect(script).toContain('fetch(apiBase(workspace) + "/live/ticket", { method: "POST", headers: { authorization: "Bearer " + token }');
    expect(script).toContain('new WebSocket(url, ["alm.v1"])');
    expect(script).not.toContain("bearer.");
    const uses = script.split("\n").filter((l) => /WebSocket\(|"\/live"/.test(l));
    expect(uses.join()).not.toMatch(/\btoken\b/);
  });

  it("shows a refused write with who, what, why, by whom and how sure ALM is, all as text (issue 130)", async () => {
    const { html } = await servedPage();
    const columns = html.match(/<thead><tr>(<th>Reported<[\s\S]*?)<\/tr><\/thead>/)![1].match(/<th\b/g)!.length;
    expect(html).toContain(`<tbody id="refusals"><tr><td colspan="${columns}"`);
    const page = runPage(html);
    const base = { type: "snapshot", serverTime: Date.now(), resources: [], leases: [], events: [] };
    const reachability = { quietAfterMs: 1, darkAfterMs: 2, agents: [["w1", "writer"], ["d1", "orders db"]].map(([agentId, name]) => ({ agentId, name: { untrusted_text: name }, state: "unseen", leases: [] })) };
    page.frame({ ...base, reachability, refusals: [] });
    expect(page.rows("refusals")).toEqual([["No refused writes reported."]]);

    const refusal = { seq: 1, id: "e1", reportedAt: Date.now(), key: "path:src/<b>x</b>.ts", enforcementPoint: "d1", fencingToken: 41, reason: "stale_token", finding: "superseded", confidence: "verified", leaseId: "old", attemptedBy: { agentId: "w1", source: "alm" }, currentLeaseId: "lease-now" };
    page.frame({ type: "refusal", serverTime: Date.now(), refusal });
    expect(page.rows("refusals")[0].slice(1)).toEqual(["writer (w1)", "path:src/<b>x</b>.ts", "stale token", "fence #41: a newer token had replaced it", "orders db (d1)", "Verified by ALM", "lease-no"]);

    // The newest is first. What only the reporter says, and what ALM does not know, is marked.
    page.frame({ type: "refusal", serverTime: Date.now(), refusal: { ...refusal, seq: 2, confidence: "unverified", finding: "history_incomplete", attemptedBy: { agentId: "w1", source: "reporter" }, currentLeaseId: undefined } });
    page.frame({ type: "refusal", serverTime: Date.now(), refusal: { ...refusal, seq: 3, confidence: "trusted_unconfirmed", finding: "valid", contradicted: true } });
    page.frame({ type: "refusal", serverTime: Date.now(), refusal: { ...refusal, seq: 4, confidence: "trusted_unconfirmed", finding: "none_presented", reason: "missing_token", fencingToken: null, attemptedBy: undefined } });
    const [none, contradicted, unverified, first] = page.rows("refusals");
    expect(none.slice(1, 7)).toEqual(["unknown", "path:src/<b>x</b>.ts", "no token", "no token was presented", "orders db (d1)", "Reported by a trusted resource, not confirmed by ALM"]);
    expect(contradicted[6]).toBe("Reported by a trusted resource, contradicted by ALM's records");
    expect(contradicted[4]).toBe("fence #41: the token was valid for this resource");
    expect(unverified.slice(1)).toEqual(["writer (w1) (named by the reporter)", "path:src/<b>x</b>.ts", "stale token", "fence #41: ALM's token history is not complete, so it cannot tell", "orders db (d1)", "Reported by an agent, unverified", "none"]);
    expect(first[6]).toBe("Verified by ALM");

    // A frame about leases leaves the list, and a new snapshot replaces it.
    page.frame({ ...base, type: "events", reachability });
    expect(page.rows("refusals")).toHaveLength(4);
    page.frame({ ...base, reachability, refusals: [refusal] });
    expect(page.rows("refusals")).toHaveLength(1);
  });

  it("has words for every reason and finding the service can send (issue 130)", async () => {
    const body = inlineScripts((await servedPage()).html).map((s) => s.body).join("\n");
    const fn = (name: string) => new Function(`${body.match(new RegExp(`function ${name}\\(r\\) \\{[\\s\\S]*?\\n  \\}`))![0]}; return ${name};`)() as (r: unknown) => string;
    for (const reason of REFUSAL_REASONS.filter((r) => r !== "other")) expect(fn("reasonText")({ reason }), reason).not.toBe(reason);
    for (const finding of [...NOT_VALID, "valid", "no_record", "history_incomplete", "none_presented"]) expect(fn("findingText")({ finding }), finding).not.toBe(finding);
    expect(fn("findingText")({ finding: "unrecorded" })).toBe("its lease is over, and ALM does not know how it ended");
  });

  it("catches a broken string literal (the check itself works)", () => {
    expect(() => new Function('var s = ["a", "b"].join("\n");')).toThrow(SyntaxError);
  });
});

describe("dashboard page: keys with characters that people cannot see (issue 156)", () => {
  const NOTE = " (hidden characters shown as codes)";
  const shownAs = async (key: string) => {
    const page = runPage((await servedPage()).html);
    const now = Date.now();
    const lease = { id: "l1", agentId: "a1", key, mode: "exclusive", rank: 0, fencingToken: 1, grantedAt: now, heartbeatAt: now, ttlMs: 900_000 };
    const wait = { id: "w1", agentId: "a2", key, mode: "exclusive", since: now, askedAt: now, lapsesAt: now + 400_000, blockedBy: [{ leaseId: "l1" }] };
    page.frame({
      type: "snapshot", serverTime: now, resources: [{ key, rank: 0 }], leases: [lease], waits: [wait],
      events: [{ seq: 1, ts: now, event: "claim_granted", agentId: "a1", key }],
      refusals: [{ id: "r1", reportedAt: now, key, fencingToken: 1, reason: "stale_token", finding: "superseded", enforcementPoint: "a1", confidence: "unverified" }],
      reachability: { quietAfterMs: 1_000_000, darkAfterMs: 2_000_000, serverTime: now, agents: [{ agentId: "a1", name: { untrusted_text: "east" }, state: "unseen", leases: [{ id: "l1", key }] }] },
    });
    return {
      resource: page.rows("resources")[0][2], waits: page.node("resources").textContent, held: page.rows("agents")[0][4],
      ledger: page.rows("ledger")[0][5], refusal: page.rows("refusals")[0][2], order: page.node("grid-head").textContent,
    };
  };

  it("shows them as codes everywhere, and says so", async () => {
    const text = `db<U+00AD>x<U+E0061>${NOTE}`;
    const at = await shownAs("db\u00ADx\u{E0061}");
    expect(at).toMatchObject({ resource: text, held: text, ledger: text, refusal: text });
    expect(at.waits).toContain(` waits for ${text} (exclusive)`);
    expect(at.order).toContain(`1. ${text}`);
  });

  it("leaves other keys as they are, and lets none pass for one with a code", async () => {
    expect((await shownAs("path:src/❤️ 1️⃣/שלום.ts")).resource).toBe("path:src/❤️ 1️⃣/שלום.ts");
    expect((await shownAs("a<b>U+1")).resource).toBe("a<b>U+1");
    expect((await shownAs("db<U+00AD>x")).resource).toBe(`db<U+003C>U+00AD>x${NOTE}`);
  });

  it("keeps two spaces in a key apart from one, wherever keys are shown", async () => {
    expect((await shownAs("a  b")).resource).toBe("a  b");
    expect((await servedPage()).html).toContain(".data { unicode-bidi: isolate; overflow-wrap: anywhere; white-space: pre-wrap; }");
  });

  it("still marks them in a browser without the newer kind of expression", async () => {
    const html = (await servedPage()).html;
    const RealRegExp = RegExp;
    vi.stubGlobal("RegExp", class extends RealRegExp { constructor(p: string | RegExp, f?: string) { if (f?.includes("v")) throw new SyntaxError("no v flag"); super(p, f); } });
    try {
      const page = runPage(html);
      page.frame({ type: "snapshot", serverTime: Date.now(), events: [{ seq: 1, ts: 1, event: "release", key: "db\u00ADx\u{E0061}<U+1" }], refusals: [], resources: [], leases: [], waits: [], reachability: null });
      expect(page.rows("ledger")[0][5]).toBe(`db<U+00AD>x<U+E0061><U+003C>U+1${NOTE}`);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("dashboard page: revoking agents (issue 149)", () => {
  const agent = (agentId: string, state: string, more: object = {}) => ({ agentId, name: { untrusted_text: `<b>${agentId}</b>` }, state, leases: [], ...more });
  const reachability = { quietAfterMs: 1_000, darkAfterMs: 2_000, serverTime: Date.now(), agents: [agent("d1", "dark", { lastContactAt: 1 }), agent("u1", "unseen")] };
  const snapshot = (more: object = {}) => ({ type: "snapshot", serverTime: Date.now(), events: [], refusals: [], resources: [], leases: [], waits: [], reachability, ...more });
  const action = (page: ReturnType<typeof runPage>) => page.node("agents").children.map((tr) => tr.children[0]);

  it("offers it only when the service says so, and ticks nothing by itself", async () => {
    const page = runPage((await servedPage()).html);
    for (const mayRevoke of [undefined, false, "yes"]) {
      page.frame(snapshot({ mayRevoke }));
      expect(action(page).map((td) => td.hidden)).toEqual([true, true]);
      expect([page.node("agents-tick").hidden, page.node("revoke-bar").hidden]).toEqual([true, true]);
    }
    page.frame(snapshot({ mayRevoke: true }));
    expect(action(page).map((td) => td.hidden)).toEqual([false, false]);
    expect([page.node("agents-tick").hidden, page.node("revoke-bar").hidden]).toEqual([false, false]);
    expect([page.node("revoke-ticked").textContent, page.node("revoke-ticked").disabled]).toEqual(["Revoke (0)", true]);
    // The API's "dark" is "inactive" to a reader.
    expect(page.rows("agents").map((r) => r.slice(1, 3))).toEqual([["<b>d1</b> (d1)", "inactive"], ["<b>u1</b> (u1)", "unseen"]]);
  });

  it("keeps each agent's row while the list updates, so that the focus stays", async () => {
    const page = runPage((await servedPage()).html);
    page.frame(snapshot({ mayRevoke: true }));
    const [dark, unseen] = page.node("agents").children;
    page.tick();
    page.frame({ ...snapshot(), type: "events", reachability: { ...reachability, agents: [agent("d1", "dark", { lastContactAt: 1 }), agent("u1", "active", { lastContactAt: Date.now() })] } });
    expect(page.node("agents").children[0]).toBe(unseen);
    expect(page.node("agents").children[1]).toBe(dark);
    expect(action(page).map((td) => td.hidden)).toEqual([false, false]);
  });

  it("shows agents that signed off in the same table, after the others, and keeps the row when one returns (issue 148)", async () => {
    const { html } = await servedPage();
    expect(html).not.toContain("<details id=\"signed-off\"");
    const page = runPage(html);
    const now = Date.now();
    const show = (...agents: object[]) => page.frame(snapshot({ mayRevoke: true, reachability: { ...reachability, serverTime: now, agents } }));
    show(agent("d1", "dark", { lastContactAt: 1 }), agent("s1", "signed_off", { lastContactAt: 1, via: "sign_off", signedOffAt: 1 }));
    // However long ago it was, the page's own clock never makes it inactive.
    page.tick();
    expect(page.rows("agents").map((r) => r.slice(1, 3))).toEqual([["<b>d1</b> (d1)", "inactive"], ["<b>s1</b> (s1)", "signed off"]]);
    expect(action(page).map((td) => td.hidden)).toEqual([false, false]);
    const row = page.node("agents").children[1];
    show(agent("s1", "active", { lastContactAt: now }), agent("d1", "dark", { lastContactAt: 1 }));
    expect(page.node("agents").children[0]).toBe(row);
    expect(page.rows("agents")[0][2]).toBe("active");
  });

  it("sorts active, quiet, inactive, unseen, signed off, then by name, also when a state changes between frames", async () => {
    vi.useFakeTimers({ now: 1_000_000 });
    try {
      const page = runPage((await servedPage()).html);
      const now = Date.now();
      const heard = (id: string, ago: number) => agent(id, ago >= 2_000 ? "dark" : ago >= 1_000 ? "quiet" : "active", { lastContactAt: now - ago });
      const off = { lastContactAt: 1, via: "sign_off", signedOffAt: 1 };
      // As the service sends them: inactive first.
      const agents = [heard("d1", 5_000), heard("d2", 5_000), heard("q1", 1_500), heard("a1", 900), heard("z1", 0), agent("u1", "unseen"), agent("s1", "signed_off", off), agent("s2", "signed_off", off)];
      page.frame(snapshot({ serverTime: now, reachability: { ...reachability, serverTime: now, agents } }));
      const order = () => page.rows("agents").map((r) => `${r[1].match(/\((.*)\)/)![1]} ${r[2]}`);
      expect(order()).toEqual(["a1 active", "z1 active", "q1 quiet", "d1 inactive", "d2 inactive", "u1 unseen", "s1 signed off", "s2 signed off"]);
      const z1 = page.node("agents").children[1];
      vi.setSystemTime(now + 600); // a1 turns quiet, q1 inactive: no frame says so
      page.tick();
      expect(order()).toEqual(["z1 active", "a1 quiet", "d1 inactive", "d2 inactive", "q1 inactive", "u1 unseen", "s1 signed off", "s2 signed off"]);
      expect(page.node("agents").children[0]).toBe(z1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("puts its token in the Authorization header only", async () => {
    const script = inlineScripts((await servedPage()).html).map((s) => s.body).join("\n");
    expect(script).toContain('if (at.token) headers.authorization = "Bearer " + at.token;');
    expect(script.match(/\bat\.token\b/g)).toHaveLength(2);
    // Revocation is the only change the page can make.
    expect(script.match(/"POST", "[^"]*"/g)).toEqual(['"POST", "revoke"']);
    expect(script.match(/method: "POST"/g)).toHaveLength(1); // the socket's ticket
  });
});

describe("dashboard page: finish times (issue 014)", () => {
  const MIN = 60_000;
  /** The class and text of the estimate under a node, however deep; undefined if there is none. */
  function estimate(node: any): [string, string] | undefined {
    if (node.title === "The holder's own estimate. The lease does not end by it.") return [node.className ?? "", node.textContent];
    for (const c of node.children) { const found = estimate(c); if (found) return found; }
    return undefined;
  }

  it("shows a holder's estimate, and marks it once it is overdue, on the lease and on an escalation", async () => {
    const p = runPage((await servedPage()).html);
    const now = Date.now();
    const lease = (more: object) => ({ id: "l1", agentId: "h1", key: "db", mode: "exclusive", rank: 0, fencingToken: 1, grantedAt: now - 60 * MIN, heartbeatAt: now, ttlMs: 15 * MIN, ...more });
    const show = (l: object) => p.frame({ type: "snapshot", serverTime: now, events: [], refusals: [], resources: [{ key: "db", rank: 0 }], leases: [l], waits: [] });
    const onLease = (more: object) => { show(lease(more)); return estimate(p.node("resources")); };
    expect(onLease({})).toBeUndefined();
    const [cls, text] = onLease({ etaAt: now + 12 * MIN + 30_000 })!;
    expect(cls).toBe("");
    expect(text).toMatch(/^ · ETA in 12m \d+s$/);
    const [lateCls, late] = onLease({ etaAt: now - 5 * MIN })!;
    expect(lateCls).toBe("overdue");
    expect(late).toMatch(/^ · 5m \d+s overdue$/);
    // A lapsed lease blocks nobody, so its estimate means nothing.
    expect(onLease({ etaAt: now - 5 * MIN, heartbeatAt: now - 20 * MIN })).toBeUndefined();

    const escalation = { key: "alm:escalation", escalation: { state: "active", requestedAt: now - 10 * MIN } };
    show(lease(escalation));
    expect(estimate(p.node("escalation-body"))).toBeUndefined();
    expect(p.node("escalation-body").textContent).toMatch(/fence #1$/);
    show(lease({ ...escalation, etaAt: now - 5 * MIN }));
    expect(p.node("escalation").hidden).toBe(false);
    expect(estimate(p.node("escalation-body"))?.[0]).toBe("overdue");
  });
});

describe("dashboard page: waiting agents (issue 114)", () => {
  const SEC = 1_000;
  const wrap = (text: string) => ({ untrusted_text: text });
  const agents = [["h1", "east"], ["h2", "north"], ["w1", "<img src=x onerror=alert(1)>"], ["w2", "south"]];
  const reachability = { quietAfterMs: 3_600 * SEC, darkAfterMs: 7_200 * SEC, agents: agents.map(([agentId, name]) => ({ agentId, name: wrap(name), state: "unseen", leases: [] })) };

  async function page() {
    const p = runPage((await servedPage()).html);
    const now = Date.now();
    const lease = (id: string, agentId: string, key: string, more: object = {}) => ({ id, agentId, key, mode: "exclusive", rank: 0, fencingToken: 1, grantedAt: now, heartbeatAt: now, ttlMs: 900 * SEC, ...more });
    const wait = (agentId: string, key: string, leases: string[], more: object = {}) => ({
      id: `wait-${agentId}-${key}`, agentId, key, mode: "exclusive", since: now - 90 * SEC, askedAt: now, lapsesAt: now + 420 * SEC,
      blockedBy: leases.map((leaseId) => ({ leaseId })), ...more,
    });
    const send = (leases: { key: string }[], waits: unknown[]) =>
      p.frame({ type: "snapshot", serverTime: Date.now(), events: [], refusals: [], reachability, resources: [...new Set(leases.map((l) => l.key))].map((key) => ({ key, rank: 0 })), leases, waits });
    return { ...p, now, lease, wait, send };
  }

  it("lists each waiter under the holders, oldest first, with the key, purpose, age and notice", async () => {
    const p = await page();
    p.send([p.lease("l1", "h1", "db")], [
      p.wait("w1", "db", ["l1"], { since: p.now - 200 * SEC, purpose: wrap("<b>add</b> a column"), notifiedAt: p.now - 30 * SEC }),
      p.wait("w2", "db", ["l1"], { mode: "shared" }),
    ]);
    const [first, second] = p.waiters().db;
    // Names and purposes are agent text: they appear as written, as text (the fake DOM refuses HTML).
    expect(first).toContain("<img src=x onerror=alert(1)> (w1) waits for db (exclusive)");
    expect(first).toContain("<b>add</b> a column");
    expect(first).toContain("waiting 3m 20s · person notified 30s ago");
    expect(second).toContain("south (w2) waits for db (shared) · waiting 1m 30s · no person notified");
    expect(p.waiters().db).toHaveLength(2);
  });

  it("shows one wait under every lease that blocks it, with the key that was asked for", async () => {
    const p = await page();
    const leases = [p.lease("l1", "h1", "path:src/a.ts"), p.lease("l2", "h2", "path:src/b.ts"), p.lease("l3", "h2", "path:docs/x.md")];
    p.send(leases, [p.wait("w1", "path:src/", ["l1", "l2"])]);
    const shown = p.waiters();
    expect(shown["path:src/a.ts"][0]).toContain("waits for path:src/ (exclusive)");
    expect(shown["path:src/b.ts"][0]).toContain("waits for path:src/ (exclusive)");
    expect(shown["path:docs/x.md"]).toEqual([]);
  });

  it("shows every key of a wait for several, up to five, under each lease in its way (docs/issues/013)", async () => {
    const p = await page();
    const keys = ["path:docs/a.md", "path:docs/x\u00ADb.md", "db"];
    p.send([p.lease("l1", "h1", "path:docs/"), p.lease("l2", "h2", "db")], [p.wait("w1", "db", ["l1", "l2"], { keys })]);
    for (const key of ["path:docs/", "db"]) expect(p.waiters()[key][0]).toContain("waits for path:docs/a.md, path:docs/x<U+00AD>b.md (hidden characters shown as codes), db (exclusive) · waiting 1m 30s");
    const many = Array.from({ length: 7 }, (_, i) => `k${i}`);
    p.send([p.lease("l2", "h2", "k6")], [p.wait("w1", "k6", ["l2"], { keys: many })]);
    expect(p.waiters().k6[0]).toContain("waits for k0, k1, k2, k3, k4 and 2 more (exclusive)");
  });

  it("names only the holder that is in the way, when two agents share a resource", async () => {
    const p = await page();
    p.send([p.lease("l1", "h1", "db", { mode: "shared" }), p.lease("l2", "h2", "db", { mode: "shared" })], [p.wait("w1", "db", ["l2"])]);
    expect(p.waiters().db).toHaveLength(1);
    expect(p.waiters().db[0]).toMatch(/in its way: north \(h2\) on db$/);
  });

  it("adds and removes rows as frames arrive, and drops a lapsed wait or holder between them", async () => {
    const p = await page();
    const leases = [p.lease("l1", "h1", "db")];
    p.send(leases, []);
    expect(p.waiters().db).toEqual([]);
    p.send(leases, [p.wait("w1", "db", ["l1"])]);
    expect(p.waiters().db).toHaveLength(1);
    p.send(leases, []);
    expect(p.waiters().db).toEqual([]);

    // Nothing arrives, but the wait's time passes. So does a lease's: it blocks nobody then.
    // w2's own time is far off, so only the lease's lapse can hide it.
    p.send(leases, [p.wait("w1", "db", ["l1"], { lapsesAt: p.now + 60 * SEC }), p.wait("w2", "db", ["l1"], { lapsesAt: p.now + 2_000 * SEC })]);
    vi.useFakeTimers({ now: p.now + 61 * SEC, toFake: ["Date"] });
    try {
      p.tick();
      expect(p.waiters().db).toHaveLength(1);
      expect(p.waiters().db[0]).toContain("south (w2)");
      vi.setSystemTime(p.now + 901 * SEC);
      p.tick();
      expect(p.waiters().db).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows a wait with nothing in its way under no lease", async () => {
    const p = await page();
    p.send([p.lease("l1", "h1", "db")], [p.wait("w1", "docs", [])]);
    expect(p.waiters().db).toEqual([]);
  });

  describe("the line (issue 014)", () => {
    /** The place that the service gives: how many go first, and the first of them. */
    const place = (n: number, more: object = {}) => ({ place: n, freshUntil: Date.now() + 120 * SEC, ...more });
    const time = (ms: number) => new Date(ms).toLocaleTimeString();
    const resources = (...keys: string[]) => ({ resources: keys.map((key) => ({ key, rank: 0 })) });
    const titles = (node: any): string[] => [...(node.title ? [node.title] : []), ...(node.children ?? []).flatMap(titles)];

    it("shows each one's place, what is in its way and when it may be served, in the order in which they go", async () => {
      const p = await page();
      const lease = p.lease("l1", "h1", "db", { grantedAt: p.now - 65 * SEC, etaAt: p.now + 750 * SEC });
      p.send([lease], [
        p.wait("h2", "db", ["l1"], { noPlace: "quiet", freshUntil: p.now - SEC, askedAt: p.now - 150 * SEC }),
        p.wait("w1", "db", ["l1"], place(1, { estimate: { at: p.now + 750 * SEC } })),
        p.wait("w2", "db", ["l1"], place(4, { behind: "wait-w1-db", estimate: { at: p.now + 750 * SEC, notBefore: true } })),
      ]);
      expect(p.holders().db[0]).toMatch(/^east \(h1\) · exclusive · fence #1 · held 1m \ds · .* · ETA in 12m \d+s$/);
      const [first, second, quiet] = p.waiters().db;
      expect(first).toMatch(/^place 1 in line · <img src=x onerror=alert\(1\)> \(w1\) waits for db/);
      expect(first).toMatch(new RegExp(`in its way: east \\(h1\\) on dbexpected about ${time(p.now + 750 * SEC)} \\(in 12m \\d+s\\)$`));
      expect(second).toMatch(/^place 4 in line · south/);
      expect(second).toMatch(new RegExp(`in its way: east \\(h1\\) on db; behind <img src=x onerror=alert\\(1\\)> \\(w1\\) and 2 morenot before about ${time(p.now + 750 * SEC)}`));
      expect(quiet).toMatch(/^no place in line until it asks again: last asked 2m \d+s ago · north \(h2\)/);
      expect(quiet).not.toMatch(/expected|not before|behind|not known/);
      expect(p.waiters().db).toHaveLength(3);
    });

    it("says for whom a free resource is kept, and until when, and who has its turn", async () => {
      const p = await page();
      const free = (more: object) => p.frame({ type: "snapshot", serverTime: Date.now(), events: [], refusals: [], reachability, leases: [], ...resources("db"), ...more });
      const waits = [p.wait("w1", "db", [], place(2, { behind: "wait-w2-db", estimate: { unknown: "others_first" } })), p.wait("w2", "db", [], place(1, { next: true }))];
      free({ waits, kept: [{ key: "db", waitId: "wait-w2-db", agentId: "w2", until: p.now + 90 * SEC }] });
      expect(p.holders().db).toEqual([expect.stringMatching(new RegExp(`^free, but kept for south \\(w2\\) until ${time(p.now + 90 * SEC)} \\(in 1m \\d+s\\)$`))]);
      const [first, second] = p.waiters().db;
      expect(first).toMatch(/^next: gets it when it asks again · south \(w2\)/);
      expect(second).toMatch(/^place 2 in line · .*behind south \(w2\)when is not known: those that go first do not say how long they need$/);
      // Its time passes and no frame comes: it is not kept for that agent any more.
      vi.useFakeTimers({ now: p.now + 91 * SEC, toFake: ["Date"] });
      try {
        p.tick();
        expect(p.holders().db).toEqual(["free"]);
      } finally {
        vi.useRealTimers();
      }
      free({ waits: [] });
      expect(p.holders().db).toEqual(["free"]);
    });

    it("says that others can share what is kept if the service does, and when it is not yet that agent's turn", async () => {
      const p = await page();
      const free = (kept: object, wait: object) => {
        p.frame({ type: "snapshot", serverTime: Date.now(), events: [], refusals: [], reachability, leases: [], ...resources("db"), waits: [p.wait("w2", "db", [], wait)], kept: [{ key: "db", waitId: "wait-w2-db", agentId: "w2", until: p.now + 90 * SEC, ...kept }] });
        return [p.holders().db[0], titles(p.node("resources")).find((t) => /next in line goes first/.test(t))];
      };
      const nextGoes = "If it does not ask by then, the next in line goes first.";
      expect(free({ mode: "shared", shareable: true }, place(1, { next: true }))).toEqual([expect.stringMatching(/^free, but kept for south \(w2\) until .*\), and others can share it$/), `It gets it when it asks again. ${nextGoes}`]);
      expect(free({ mode: "shared" }, place(1, { next: true }))[0]).toMatch(/\(in 1m \d+s\)$/); // one behind it wants it alone
      expect(free({ mode: "exclusive" }, place(1))[1]).toBe(`It is not its turn yet: it waits for something else too. An agent that already holds something later in the order may get this one first. ${nextGoes}`);
    });

    it("does not call a resource free while a lease is in the way of an agent that waits for it, such as one file of a directory", async () => {
      const p = await page();
      const show = (waits: unknown[]) => p.frame({ type: "snapshot", serverTime: Date.now(), events: [], refusals: [], reachability, leases: [p.lease("l1", "h1", "path:src/a.ts")], ...resources("path:src/", "path:src/a.ts", "db"), waits });
      show([p.wait("w1", "path:src/", ["l1"], place(1)), p.wait("w2", "db", [], place(1, { next: true }))]);
      expect(p.waiters()["path:src/"][0]).toContain("in its way: east (h1) on path:src/a.ts");
      expect(p.holders()["path:src/"]).toEqual(["not held itself, but something is in the way of an agent that waits for it"]);
      expect(p.holders()["path:src/a.ts"][0]).toContain("east (h1)");
      expect(p.holders().db).toEqual(["free"]); // nothing is in the way there
      vi.useFakeTimers({ now: p.now + 901 * SEC, toFake: ["Date"] });
      try {
        p.tick(); // the lease has lapsed, and blocks nobody
        expect(p.holders()["path:src/"]).toEqual(["free"]);
      } finally {
        vi.useRealTimers();
      }
    });

    it("shows no place, order or keeper while the queue is off", async () => {
      const p = await page();
      p.send([p.lease("l1", "h1", "db")], [p.wait("w1", "db", ["l1"], { freshUntil: p.now - SEC, estimate: { at: p.now + 60 * SEC, notBefore: true } })]);
      expect(p.waiters().db[0]).toMatch(/^<img src=x onerror=alert\(1\)> \(w1\) waits for db/);
      expect(p.waiters().db[0]).toContain("not before about");
      p.frame({ type: "events", serverTime: Date.now(), events: [], reachability, leases: [], ...resources("db"), waits: [p.wait("w1", "db", [], { freshUntil: p.now + 100 * SEC })] });
      expect([p.holders().db, p.waiters().db.length]).toEqual([["free"], 1]);
      expect(p.waiters().db[0]).not.toMatch(/place|next|kept/);
    });

    it("never shows a time that has passed, or one that a late holder has made useless", async () => {
      const p = await page();
      const lease = p.lease("l1", "h1", "db");
      const said = (estimate: object) => { p.send([lease], [p.wait("w1", "db", ["l1"], place(1, { estimate }))]); return p.waiters().db[0].split("on db")[1]; };
      expect(said({ unknown: "no_finish_time" })).toBe("when is not known: a holder did not say when it will be done");
      expect(said({ unknown: "overdue" })).toBe("when is not known: a holder is overdue");
      expect(said({ unknown: "something new" })).toBe("when is not known: a holder did not say");
      expect(said({ at: p.now - SEC })).toBe("when is not known: a holder is overdue");
      expect(said({ at: p.now + 60 * SEC, goodUntil: p.now - SEC })).toBe("when is not known: a holder is overdue");
      expect(said({ at: p.now + 60 * SEC, goodUntil: p.now + 30 * SEC })).toMatch(/^expected about/);
      // The same between frames.
      vi.useFakeTimers({ now: p.now + 31 * SEC, toFake: ["Date"] });
      try {
        p.tick();
        expect(p.waiters().db[0]).toMatch(/when is not known: a holder is overdue$/);
        vi.setSystemTime(p.now + 125 * SEC); // it did not ask for two minutes
        p.tick();
        expect(p.waiters().db[0]).toMatch(/^no place in line until it asks again/);
      } finally {
        vi.useRealTimers();
      }
    });

    it("names the first few of many that are in the way, and says no more than it knows of why one has no place", async () => {
      const p = await page();
      const leases = [1, 2, 3, 4, 5].map((n) => p.lease(`l${n}`, "h1", `path:src/${n}\u00AD.ts`));
      p.send(leases, [p.wait("w1", "path:src/", leases.map((l) => l.id), { noPlace: "refused", freshUntil: p.now + 100 * SEC })]);
      const [line] = Object.values(p.waiters())[0];
      expect(line).toMatch(/^no place in line now, for example because of what it holds · /);
      expect(line).not.toMatch(/refused/); // a claim for the rest of a batch may be granted
      expect(line).toContain("in its way: east (h1) on path:src/1<U+00AD>.ts (hidden characters shown as codes), east (h1) on path:src/2");
      expect(line).toMatch(/ and 2 more$/);
    });

    it("puts a row that is there only for those that wait in the list, and not among what agents hold", async () => {
      const p = await page();
      p.frame({ type: "snapshot", serverTime: Date.now(), events: [], refusals: [], reachability, leases: [p.lease("l1", "h1", "zz")], waits: [p.wait("w1", "path:src/a.ts", [], place(1, { next: true }))], resources: [{ key: "path:src/a.ts", rank: 0, waited: true }, { key: "zz", rank: 5 }], kept: [{ key: "path:src/a.ts", waitId: "wait-w1-path:src/a.ts", agentId: "w1", until: p.now + 60 * SEC }] });
      expect(p.holders()["path:src/a.ts"][0]).toContain("free, but kept for <img src=x onerror=alert(1)> (w1)");
      expect(p.rows("grid-head")[0]).toEqual(["Agent", "2. zz"]);
      expect(p.rows("grid-body")[0]).toEqual(["east (h1)", "#1"]);
    });
  });
});
