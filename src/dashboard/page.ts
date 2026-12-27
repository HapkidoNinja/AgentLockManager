// The dashboard page (docs/issues/006). One static document, no framework, no build step.
//
// Safety: every value that comes from agents (names, purposes, keys, ledger details) is
// inserted with textContent or as a Text node, never as HTML (docs/issues/011). Frames
// carry agent text wrapped as { untrusted_text }, which the script unwraps on arrival. The
// Content-Security-Policy allows only this page's own nonce-tagged script and style,
// and connections back to this origin. The page is read-only: it never sends anything
// but "resync" over the socket.
//
// The HTML carries no workspace data, so serving it needs no credentials. All data comes
// over the live WebSocket, which passes the Worker's auth check, except the pilot metrics
// (docs/issues/087): those need an admin token, so the page fetches GET metrics with it.

export function renderDashboardPage(): Response {
  const nonce = crypto.randomUUID().replace(/-/g, "");
  const html = PAGE.replaceAll("__NONCE__", nonce);
  return new Response(html, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
      "content-security-policy": [
        "default-src 'none'",
        `script-src 'nonce-${nonce}'`,
        `style-src 'nonce-${nonce}'`,
        "connect-src 'self'",
        "base-uri 'none'",
        "form-action 'none'",
        "frame-ancestors 'none'",
      ].join("; "),
    },
  });
}

const PAGE = /* html */ `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Agent Lock Manager · live</title>
<style nonce="__NONCE__">
  :root { color-scheme: light dark; --fg:#1d1f23; --muted:#6a6f78; --bg:#fff; --panel:#f5f6f8; --line:#dde0e5;
          --ok:#1d7a3e; --warn:#a35d00; --bad:#b3261e; --accent:#2f5bd3; }
  @media (prefers-color-scheme: dark) {
    :root { --fg:#e6e8eb; --muted:#9aa0a9; --bg:#15171a; --panel:#1e2125; --line:#33373d;
            --ok:#5cc27f; --warn:#e3a246; --bad:#ff7b72; --accent:#7aa2ff; }
  }
  * { box-sizing: border-box; }
  body { margin: 0; font: 14px/1.45 system-ui, -apple-system, "Segoe UI", sans-serif; color: var(--fg); background: var(--bg); }
  header { display: flex; flex-wrap: wrap; gap: 12px; align-items: center; padding: 12px 20px; border-bottom: 1px solid var(--line); }
  header h1 { font-size: 16px; margin: 0 8px 0 0; }
  form { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
  input, select { font: inherit; padding: 4px 8px; border: 1px solid var(--line); border-radius: 4px; background: var(--bg); color: var(--fg); }
  button { font: inherit; padding: 4px 12px; border: 1px solid var(--line); border-radius: 4px; background: var(--panel); color: var(--fg); cursor: pointer; }
  .status { margin-left: auto; color: var(--muted); }
  .status.live { color: var(--ok); }
  .status.down { color: var(--bad); }
  main { padding: 16px 20px; display: grid; grid-template-columns: minmax(0, 1fr); gap: 24px; }
  section h2 { font-size: 14px; margin: 0 0 4px; text-transform: uppercase; letter-spacing: .04em; color: var(--muted); }
  section p.hint { margin: 0 0 8px; color: var(--muted); font-size: 12px; }
  table { border-collapse: collapse; width: 100%; }
  th, td { text-align: left; padding: 6px 8px; border-bottom: 1px solid var(--line); vertical-align: top; }
  th { font-weight: 600; font-size: 12px; color: var(--muted); }
  td.num, th.num { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
  .data { unicode-bidi: isolate; overflow-wrap: anywhere; }
  .mono { font-family: ui-monospace, SFMono-Regular, Consolas, monospace; font-size: 12px; }
  .muted { color: var(--muted); }
  .chip { display: inline-block; margin: 0 6px 4px 0; padding: 4px 8px; border: 1px solid var(--line); border-radius: 6px; background: var(--panel); max-width: 42em; }
  .chip .purpose { display: block; color: var(--muted); max-height: 3em; overflow: hidden; }
  .chip.lapsed { opacity: .55; border-style: dashed; }
  .holders { min-width: 18em; }
  .holder { display: inline-block; vertical-align: top; max-width: 42em; }
  .waiters { list-style: none; margin: 0 6px 8px 10px; padding: 0 0 0 8px; border-left: 2px solid var(--warn); font-size: 12px; }
  .waiters li { margin-top: 4px; }
  .waiters .purpose { display: block; color: var(--muted); max-height: 3em; overflow: hidden; }
  .notified { color: var(--warn); font-weight: 600; }
  /* Narrow screens: each resource is a block, so holders and their waiters get the full width. */
  @media (max-width: 700px) {
    .resources thead { display: none; }
    .resources, .resources tbody, .resources tr, .resources td { display: block; }
    .resources tr { border-bottom: 1px solid var(--line); padding: 6px 0; }
    .resources td { border: 0; padding: 2px 0; }
    .resources td:nth-child(-n+3):not(.empty) { display: inline-block; margin-right: 8px; max-width: 100%; }
    .resources td:nth-child(2)::before { content: "rank "; color: var(--muted); }
    .resources td:nth-child(5)::before { content: "Recent contenders: "; color: var(--muted); font-size: 12px; }
    .holders { min-width: 0; }
  }
  .order { display: inline-block; min-width: 2em; padding: 0 6px; border-radius: 10px; background: var(--accent); color: var(--bg); text-align: center; font-weight: 600; }
  .grid td, .grid th { text-align: center; }
  .grid td.agent, .grid th.agent { text-align: left; }
  .cell-held { background: color-mix(in srgb, var(--ok) 18%, transparent); color: var(--ok); font-weight: 600; }
  .cell-refused { background: color-mix(in srgb, var(--bad) 18%, transparent); color: var(--bad); font-weight: 600; }
  tr.ev-claim_granted td.ev, tr.ev-release td.ev { color: var(--ok); }
  tr.ev-claim_denied td.ev, tr.ev-takeover_denied td.ev { color: var(--bad); }
  tr.ev-takeover td.ev, tr.ev-expire td.ev { color: var(--warn); }
  tr.violation { background: color-mix(in srgb, var(--bad) 12%, transparent); }
  .empty { color: var(--muted); font-style: italic; }
  .probe { display: inline-block; margin-left: 6px; padding: 0 6px; border-radius: 8px; border: 1px solid var(--line); font-size: 11px; white-space: nowrap; }
  .probe.server-free { color: var(--ok); border-color: var(--ok); }
  .probe.server-busy, .probe.server-error { color: var(--bad); border-color: var(--bad); }
  .probe.client { color: var(--warn); border-color: var(--warn); }
  .scroll { overflow-x: auto; }
  .escalation { border: 2px solid var(--bad); border-radius: 6px; padding: 10px 14px; background: color-mix(in srgb, var(--bad) 10%, transparent); }
  .escalation.pending { border-color: var(--warn); background: color-mix(in srgb, var(--warn) 10%, transparent); }
  .escalation h2 { color: var(--bad); }
  .escalation.pending h2 { color: var(--warn); }
  .escalation .reason { margin-top: 4px; font-weight: 600; }
  tr.ev-escalation_requested { background: color-mix(in srgb, var(--warn) 14%, transparent); font-weight: 600; }
  tr.ev-escalation_granted { background: color-mix(in srgb, var(--bad) 14%, transparent); font-weight: 600; }
  tr.ev-escalation_ended { background: color-mix(in srgb, var(--ok) 12%, transparent); font-weight: 600; }
  tr.ev-escalation_denied td.ev { color: var(--bad); }
  .reach { display: inline-block; padding: 0 6px; border-radius: 8px; border: 1px solid var(--line); font-size: 11px; white-space: nowrap; }
  .reach.active { color: var(--ok); border-color: var(--ok); }
  .reach.quiet { color: var(--warn); border-color: var(--warn); }
  .reach.dark { color: var(--bad); border-color: var(--bad); font-weight: 600; }
  .reach.unseen { color: var(--muted); }
  tr.ev-agent_dark td.ev { color: var(--bad); }
  tr.ev-agent_back td.ev { color: var(--ok); }
  .conf { display: inline-block; padding: 0 6px; border-radius: 8px; border: 1px solid var(--line); font-size: 11px; }
  .conf.verified { color: var(--ok); border-color: var(--ok); }
  .conf.contradicted { color: var(--bad); border-color: var(--bad); font-weight: 600; }
  .conf.unverified { color: var(--warn); border-color: var(--warn); }
</style>
</head>
<body>
<header>
  <h1>Agent Lock Manager</h1>
  <form id="connect">
    <label>Workspace <input id="workspace" name="workspace" required pattern="(?:[a-z0-9\\-]{1,40}/)?[A-Za-z0-9._\\-]{1,128}" placeholder="workspace or tenant/workspace" autocomplete="off" spellcheck="false"></label>
    <label>Token <input id="token" name="token" type="password" autocomplete="off" placeholder="if required"></label>
    <button type="submit">Connect</button>
  </form>
  <span id="status" class="status">not connected</span>
</header>
<main>
  <section id="escalation" class="escalation" hidden>
    <h2>Workspace escalation</h2>
    <div id="escalation-body"></div>
  </section>
  <section>
    <h2>Resources in acquisition order</h2>
    <p class="hint">Agents must claim top to bottom: a claim is refused unless the resource comes after everything the agent already holds. Under a holder are the agents that said they are waiting for it, oldest first. Waiting gives no place in a queue. "Recent contenders" are agents refused for a conflict who have not since got the lease, waiting or not.</p>
    <div class="scroll"><table class="resources">
      <thead><tr><th class="num">Order</th><th class="num">Rank</th><th>Resource</th><th>Holders</th><th>Recent contenders</th></tr></thead>
      <tbody id="resources"><tr><td colspan="5" class="empty">No data yet.</td></tr></tbody>
    </table></div>
  </section>
  <section>
    <h2>Agents</h2>
    <p class="hint">Reachability, from each agent's last authenticated request: <span id="reach-thresholds">quiet and dark thresholds</span>. Information only: a dark agent keeps its leases until it releases them, they expire, or another agent takes them over (stale heartbeat and probe).</p>
    <div class="scroll"><table>
      <thead><tr><th>Agent</th><th>State</th><th>Last contact</th><th>Leases held</th></tr></thead>
      <tbody id="agents"><tr><td colspan="4" class="empty">No data yet.</td></tr></tbody>
    </table></div>
  </section>
  <section>
    <h2>Holds by agent</h2>
    <p class="hint">Columns follow the acquisition order. Green cells are held (fencing token shown); a red cell is a claim refused for breaking the order since the agent's last grant there.</p>
    <div class="scroll"><table class="grid">
      <thead id="grid-head"></thead>
      <tbody id="grid-body"></tbody>
    </table></div>
  </section>
  <section>
    <h2>Refused writes</h2>
    <p class="hint">Writes that a protected resource says it refused, newest first. ALM sets the confidence. "Verified by ALM" means that a trusted resource sent the report and that ALM's records show the token was not valid for the resource when it arrived: ALM did not see the write itself. A report changes no lease.</p>
    <div class="scroll"><table>
      <thead><tr><th>Reported</th><th>Attempted by</th><th>Protected resource</th><th>Why it was refused</th><th>What ALM found</th><th>Refused by</th><th>Confidence</th><th>Current lease then</th></tr></thead>
      <tbody id="refusals"><tr><td colspan="8" class="empty">No data yet.</td></tr></tbody>
    </table></div>
  </section>
  <section>
    <h2>Pilot metrics</h2>
    <p class="hint">Last <select id="metrics-days" aria-label="Days of metrics"><option value="7">7</option><option value="30">30</option><option value="90">90</option></select> UTC days, by week from Monday. Needs an admin token. A refused claim or blocked merge is evidence of contention, not a confirmed prevented conflict.</p>
    <p class="hint" id="metrics-note">Not loaded.</p>
    <div class="scroll"><table>
      <thead id="metrics-head"></thead>
      <tbody id="metrics-body"></tbody>
    </table></div>
  </section>
  <section>
    <h2>Ledger</h2>
    <p class="hint"><label><input type="checkbox" id="show-heartbeats"> show heartbeats</label> · newest first · times are the service clock, shown in your time zone</p>
    <div class="scroll"><table>
      <thead><tr><th class="num">Seq</th><th>Time</th><th>Event</th><th>Agent</th><th>Acted by</th><th>Resource</th><th>Mode</th><th class="num">Fence</th><th>Detail</th></tr></thead>
      <tbody id="ledger"><tr><td colspan="9" class="empty">No data yet.</td></tr></tbody>
    </table></div>
  </section>
</main>
<script nonce="__NONCE__">
"use strict";
(function () {
  var MAX_EVENTS = 500;
  var MAX_REFUSALS = 50;
  var CONTENDER_WINDOW_MS = 10 * 60 * 1000;
  // "workspace" (the default tenant) or "tenant/workspace" (docs/issues/049).
  var WORKSPACE_RE = /^(?:[a-z0-9-]{1,40}\\/)?(?!\\.{1,2}$)[A-Za-z0-9._-]{1,128}$/;
  function pathOf(target) { return target.split("/").map(encodeURIComponent).join("/"); }

  var socket = null, retryTimer = null, retries = 0, everOpened = false;
  var target = null, metricsAsked = 0;
  var view = null, events = [], refusals = [], names = new Map(), skew = 0;

  function $(id) { return document.getElementById(id); }

  // Builds DOM from text only. Strings become Text nodes, so agent text is never parsed as HTML.
  function el(tag, cls, children, title) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (title) n.title = title;
    (children || []).forEach(function (c) {
      if (c === null || c === undefined) return;
      n.append(c instanceof Node ? c : document.createTextNode(String(c)));
    });
    return n;
  }
  // Agent text arrives wrapped as { untrusted_text: ... } (docs/issues/011). The wrapper marks it
  // as data on the wire; here it is unwrapped and, like everything else, shown only as text.
  function unwrap(v) {
    if (Array.isArray(v)) return v.map(unwrap);
    if (v === null || typeof v !== "object") return v;
    var keys = Object.keys(v);
    if (keys.length === 1 && keys[0] === "untrusted_text") return v.untrusted_text;
    var out = {};
    keys.forEach(function (k) { out[k] = unwrap(v[k]); });
    return out;
  }
  function replace(node, children) { node.replaceChildren.apply(node, children); }

  function serverNow() { return Date.now() + skew; }
  function short(id) { return id ? String(id).slice(0, 8) : ""; }
  function agentLabel(id) {
    if (!id) return "";
    var name = names.get(id);
    return name ? name + " (" + short(id) + ")" : short(id);
  }
  function ago(ts) {
    if (typeof ts !== "number") return "";
    var s = Math.round((serverNow() - ts) / 1000);
    if (s < 0) return "in " + dur(-s);
    return dur(s) + " ago";
  }
  function until(ts) {
    var s = Math.round((ts - serverNow()) / 1000);
    return s >= 0 ? "in " + dur(s) : dur(-s) + " overdue";
  }
  function dur(s) {
    if (s < 60) return s + "s";
    if (s < 3600) return Math.floor(s / 60) + "m " + (s % 60) + "s";
    return Math.floor(s / 3600) + "h " + Math.floor((s % 3600) / 60) + "m";
  }
  function time(ts) { return typeof ts === "number" ? new Date(ts).toLocaleTimeString() : ""; }

  function setStatus(text, cls) { var s = $("status"); s.textContent = text; s.className = "status " + (cls || ""); }

  function workspaceFromPath() {
    var m = location.pathname.match(/^\\/dashboard\\/([^/]+(?:\\/[^/]+)?)\\/?$/);
    if (!m) return "";
    try { var ws = m[1].split("/").map(decodeURIComponent).join("/"); return WORKSPACE_RE.test(ws) ? ws : ""; } catch (e) { return ""; }
  }

  function apiBase(workspace) {
    return workspace.indexOf("/") < 0 ? "/v1/workspaces/" + encodeURIComponent(workspace) : "/v1/tenants/" + encodeURIComponent(workspace.split("/")[0]) + "/workspaces/" + encodeURIComponent(workspace.split("/")[1]);
  }

  // Pilot metrics (docs/issues/087): counts only, read with the same token as the live view.
  function clearMetrics(note) {
    $("metrics-note").textContent = note;
    replace($("metrics-head"), []);
    replace($("metrics-body"), []);
  }
  function loadMetrics() {
    if (!target) return;
    var asked = ++metricsAsked;
    var headers = target.token ? { authorization: "Bearer " + target.token } : {};
    var url = apiBase(target.workspace) + "/metrics?days=" + encodeURIComponent($("metrics-days").value);
    Promise.resolve().then(function () { return fetch(url, { headers: headers, cache: "no-store" }); }).then(function (res) {
      if (res.status === 401 || res.status === 403) return { refused: true };
      if (!res.ok) throw new Error(String(res.status));
      return res.json();
    }).then(function (data) {
      if (asked !== metricsAsked) return; // a newer request, or another workspace
      if (data.refused) clearMetrics("Connect with an admin token to see the pilot metrics.");
      else renderMetrics(data);
    }).catch(function () {
      if (asked === metricsAsked) $("metrics-note").textContent = "Could not load the pilot metrics.";
    });
  }
  function renderMetrics(m) {
    var rows = [
      ["Claims granted", function (c) { return c.claimsGranted; }],
      ["Conflicts refused", function (c) { return c.conflictsRefused; }],
      ["Upgrade conflicts", function (c) { return c.upgradeConflicts; }],
      ["Rank violations", function (c) { return c.rankViolations; }],
      ["Takeovers, server-probed", function (c) { return c.takeovers.serverProbed; }],
      ["Takeovers, client-asserted", function (c) { return c.takeovers.clientAsserted; }],
      ["Escalations requested", function (c) { return c.escalations.requested; }],
      ["Escalations granted", function (c) { return c.escalations.granted; }],
      ["Merge checks blocked by leases", function (c) { return c.mergeChecks.blockedByLeases; }],
      ["Merge checks failed, other", function (c) { return c.mergeChecks.failedOther; }],
      ["Merge checks passed", function (c) { return c.mergeChecks.passed; }],
      ["Gate results passed", function (c) { return c.gateResults.passed; }],
      ["Gate results failed", function (c) { return c.gateResults.failed; }],
      ["Gate results pending", function (c) { return c.gateResults.pending; }],
      ["Active agents", function (c) { return c.activeAgents; }],
      ["Lease holds ended", function (c) { return c.holds; }],
      ["Median hold time", function (c) { return c.medianHoldMs === null ? "none" : dur(Math.round(c.medianHoldMs / 1000)); }],
    ];
    var columns = m.weeks.concat([m.totals]);
    replace($("metrics-head"), [el("tr", null, [el("th", null, ["Metric"])].concat(columns.map(function (c) {
      return el("th", "num", [c.weekOf ? "Week of " + c.weekOf : "Total"]);
    })))]);
    replace($("metrics-body"), rows.map(function (r) {
      return el("tr", null, [el("td", null, [r[0]])].concat(columns.map(function (c) { return el("td", "num", [String(r[1](c))]); })));
    }));
    var since = typeof m.coveredFrom === "number" && m.coveredFrom > m.window.from ? " Records start " + new Date(m.coveredFrom).toISOString().slice(0, 10) + "." : "";
    $("metrics-note").textContent = "As of " + time(m.generatedAt) + "." + since;
  }

  function connect(workspace, token) {
    target = { workspace: workspace, token: token };
    metricsAsked++;
    if (socket) { socket.onclose = null; socket.close(); socket = null; }
    clearTimeout(retryTimer);
    setStatus("connecting…");
    if (!token) return openSocket(workspace, token, "");
    // The token goes only in an Authorization header, which logs mask. The socket's URL gets a single-use ticket (docs/issues/079).
    var asked = target;
    Promise.resolve().then(function () {
      return fetch(apiBase(workspace) + "/live/ticket", { method: "POST", headers: { authorization: "Bearer " + token }, cache: "no-store" });
    }).then(function (res) {
      if (!res.ok) throw new Error(String(res.status));
      return res.json();
    }).then(function (t) {
      if (target === asked) openSocket(workspace, token, "?ticket_token=" + encodeURIComponent(t.ticket));
    }).catch(function () {
      if (target === asked) retryLater(workspace, token);
    });
  }

  function retryLater(workspace, token) {
    var delay = Math.min(30000, 1000 * Math.pow(2, retries++));
    setStatus((everOpened ? "disconnected" : "could not connect: check the workspace and token") +
      ", retrying in " + Math.round(delay / 1000) + "s", "down");
    retryTimer = setTimeout(function () { connect(workspace, token); }, delay);
  }

  function openSocket(workspace, token, query) {
    var url = (location.protocol === "https:" ? "wss://" : "ws://") + location.host + apiBase(workspace) + "/live" + query;
    var ws = new WebSocket(url, ["alm.v1"]);
    socket = ws;
    ws.onopen = function () { retries = 0; everOpened = true; setStatus("live", "live"); loadMetrics(); };
    ws.onmessage = function (msg) {
      var frame;
      try { frame = JSON.parse(msg.data); } catch (e) { return; }
      if (!frame || (frame.type !== "snapshot" && frame.type !== "events" && frame.type !== "refusal")) return;
      frame = unwrap(frame);
      if (frame.type === "refusal") {
        if (frame.refusal && typeof frame.refusal === "object") refusals = [frame.refusal].concat(refusals).slice(0, MAX_REFUSALS);
        renderRefusals();
        return;
      }
      if (frame.type === "snapshot") { events = []; refusals = Array.isArray(frame.refusals) ? frame.refusals : []; }
      events = events.concat(Array.isArray(frame.events) ? frame.events : []).slice(-MAX_EVENTS);
      events.forEach(function (e) { if (e.event === "agent_registered" && e.agentId) names.set(e.agentId, String(e.detail || "")); });
      var reach = frame.reachability && typeof frame.reachability === "object" ? frame.reachability : null;
      if (reach && Array.isArray(reach.agents)) reach.agents.forEach(function (a) { if (a && a.agentId) names.set(a.agentId, String(a.name || "")); });
      view = { resources: frame.resources || [], leases: frame.leases || [], reachability: reach, waits: Array.isArray(frame.waits) ? frame.waits : [] };
      if (typeof frame.serverTime === "number") skew = frame.serverTime - Date.now();
      render();
    };
    ws.onclose = function () {
      if (socket !== ws) return;
      socket = null;
      retryLater(workspace, token);
    };
  }

  function render() {
    if (!view) return;
    renderEscalation();
    renderResources();
    renderAgents();
    renderGrid();
    renderRefusals();
    renderLedger();
  }

  // The workspace escalation (docs/issues/017): one lease that stops everyone else, shown first.
  // Its reason is agent text and, like every value here, becomes a Text node.
  function renderEscalation() {
    var box = $("escalation"), body = $("escalation-body"), e = null;
    view.leases.forEach(function (l) { if (l.escalation && !e) e = l; });
    if (!e) { box.hidden = true; replace(body, []); return; }
    var pending = e.escalation.state === "pending";
    box.hidden = false;
    box.className = "escalation " + (pending ? "pending" : "active");
    var bits = [
      pending ? "PENDING: waiting for current leases to drain; agents holding nothing cannot start" : "ACTIVE: every other agent is stopped",
      "requested " + ago(e.escalation.requestedAt), "heartbeat " + ago(e.heartbeatAt), "lapses " + until(e.heartbeatAt + e.ttlMs),
    ];
    if (!pending) bits.push("fence #" + e.fencingToken);
    if (typeof e.etaAt === "number") bits.push("ETA " + until(e.etaAt));
    // A quiet or dark escalator is shown here (docs/issues/019): an escalation is never taken over,
    // so waiting agents learn that it ends when it lapses. Being dark ends nothing by itself.
    var escalatorState = agentStates().get(e.agentId);
    if (escalatorState === "dark") bits.push("escalator dark: never taken over, the workspace frees when it lapses");
    else if (escalatorState === "quiet") bits.push("escalator quiet");
    var children = [el("strong", "data", [agentLabel(e.agentId)]), " · ", bits.join(" · "), e.purpose ? el("div", "reason data", [e.purpose]) : null];
    if (pending) {
      var waiting = view.leases.filter(function (l) { return !l.escalation && l.agentId !== e.agentId; });
      children.push(el("div", "muted data", ["Waiting on " + waiting.length + " lease(s): " +
        waiting.map(function (l) { return agentLabel(l.agentId) + " on " + l.key; }).join(", ")]));
    }
    replace(body, children);
  }

  // Reachability (docs/issues/019). The service sends each agent's state; between frames, an agent
  // not yet recorded dark is re-derived from its last contact on the service clock, as lapsed leases are.
  function reachState(a, r) {
    if (a.state === "dark" || a.state === "unseen" || typeof a.lastContactAt !== "number") return a.state;
    var silent = serverNow() - a.lastContactAt;
    if (silent >= r.darkAfterMs) return "dark";
    if (silent >= r.quietAfterMs) return "quiet";
    return "active";
  }
  function agentStates() {
    var map = new Map(), r = view.reachability;
    if (r && Array.isArray(r.agents)) r.agents.forEach(function (a) { map.set(a.agentId, reachState(a, r)); });
    return map;
  }
  function renderAgents() {
    var body = $("agents"), r = view.reachability;
    if (!r || !Array.isArray(r.agents) || !r.agents.length) {
      var td = el("td", "empty", ["No agents registered."]); td.colSpan = 4; replace(body, [el("tr", null, [td])]); return;
    }
    $("reach-thresholds").textContent = "quiet after " + dur(Math.round(r.quietAfterMs / 1000)) + " without contact, dark after " + dur(Math.round(r.darkAfterMs / 1000));
    replace(body, r.agents.map(function (a) {
      var state = reachState(a, r);
      var contact = typeof a.lastContactAt === "number" ? [ago(a.lastContactAt), a.via ? " via " + String(a.via) : ""].join("") : "never";
      var title = typeof a.darkSince === "number" ? "recorded dark at " + new Date(a.darkSince).toISOString() : "";
      var held = Array.isArray(a.leases) ? a.leases : [];
      return el("tr", null, [
        el("td", "data", [agentLabel(a.agentId)], a.agentId),
        el("td", null, [el("span", "reach " + state, [state], title)]),
        el("td", null, [contact]),
        el("td", "data mono", [held.length ? held.map(function (l) { return String(l.key); }).join(", ") : ""]),
      ]);
    }));
  }

  // Refused writes (docs/issues/130). Every word comes from these lists; a value not in them is shown as it is, as text.
  function reasonText(r) {
    return { missing_token: "no token", expired_lease: "expired lease", stale_token: "stale token",
      conflicting_exclusive_lease: "conflicting exclusive lease", other: "other" }[r.reason] || String(r.reason);
  }
  function findingText(r) {
    return { valid: "the token was valid for this resource", superseded: "a newer token had replaced it", expired: "its lease had expired",
      released: "its lease had been released", revoked: "its agent had been revoked", restored: "its lease was ended by a restore",
      unrecorded: "its lease is over, and ALM does not know how it ended", not_covering: "its lease covers only part of this resource",
      other_key: "it was issued for another resource", no_record: "ALM has no record of this token",
      history_incomplete: "ALM's token history is not complete, so it cannot tell", none_presented: "no token was presented" }[r.finding] || String(r.finding);
  }
  function confidenceText(r) {
    if (r.confidence === "verified") return "Verified by ALM";
    if (r.confidence === "trusted_unconfirmed") return "Reported by a trusted resource, " + (r.contradicted ? "contradicted by ALM's records" : "not confirmed by ALM");
    return "Reported by an agent, unverified";
  }
  function renderRefusals() {
    var body = $("refusals");
    if (!refusals.length) { var td = el("td", "empty", ["No refused writes reported."]); td.colSpan = 8; replace(body, [el("tr", null, [td])]); return; }
    replace(body, refusals.map(function (r) {
      var who = r.attemptedBy && typeof r.attemptedBy === "object" ? r.attemptedBy : null;
      var token = typeof r.fencingToken === "number" ? "fence #" + r.fencingToken + ": " : "";
      return el("tr", null, [
        el("td", null, [typeof r.reportedAt === "number" ? new Date(r.reportedAt).toLocaleString() : ""], r.id || ""),
        el("td", "data", who ? [agentLabel(who.agentId), who.source === "alm" ? null : el("span", "muted", [" (named by the reporter)"])] : [el("span", "muted", ["unknown"])], who ? who.agentId : ""),
        el("td", "data mono", [r.key || ""]),
        el("td", "data", [reasonText(r)]),
        el("td", "data", [token + findingText(r)], r.leaseId ? "lease " + r.leaseId : ""),
        el("td", "data", [agentLabel(r.enforcementPoint)], r.enforcementPoint || ""),
        el("td", null, [el("span", "conf " + (r.contradicted ? "contradicted" : r.confidence === "verified" ? "verified" : r.confidence === "trusted_unconfirmed" ? "trusted" : "unverified"), [confidenceText(r)])]),
        el("td", "mono", [r.currentLeaseId ? short(r.currentLeaseId) : "none"], r.currentLeaseId || ""),
      ]);
    }));
  }

  function leasesByKey() {
    var map = new Map();
    view.leases.forEach(function (l) { if (!map.has(l.key)) map.set(l.key, []); map.get(l.key).push(l); });
    return map;
  }

  // Latest grant (claim_granted or takeover) per agent and key, by ledger seq.
  function lastGrants() {
    var map = new Map();
    events.forEach(function (e) {
      if ((e.event === "claim_granted" || e.event === "takeover") && e.agentId && e.key) map.set(e.agentId + "\\u0000" + e.key, e.seq || 0);
    });
    return map;
  }

  function contenders(key, holders, grants) {
    var latest = new Map();
    events.forEach(function (e) {
      if (e.event !== "claim_denied" || e.key !== key || e.detail !== "conflict" || !e.agentId) return;
      if (holders.some(function (l) { return l.agentId === e.agentId; })) return;
      if ((grants.get(e.agentId + "\\u0000" + key) || 0) > (e.seq || 0)) return;
      if (serverNow() - e.ts > CONTENDER_WINDOW_MS) return;
      latest.set(e.agentId, e);
    });
    return Array.from(latest.values());
  }

  // Waiting agents (docs/design.md "Waiting agents"), by the lease in their way, in the service's order: oldest first.
  // One wait can be behind several leases. Between frames, a wait past lapsesAt is over.
  function waitsByLease() {
    var map = new Map(), now = serverNow();
    view.waits.forEach(function (w) {
      if (w.lapsesAt <= now) return;
      (w.blockedBy || []).forEach(function (b) {
        if (!map.has(b.leaseId)) map.set(b.leaseId, []);
        map.get(b.leaseId).push(w);
      });
    });
    return map;
  }
  // The key is the one the waiter asked for, which can differ from the holder's. Every value becomes a Text node.
  function waiterItem(w) {
    var told = typeof w.notifiedAt === "number";
    return el("li", null, [
      el("strong", "data", [agentLabel(w.agentId)], w.agentId), " waits for ", el("span", "data mono", [w.key]),
      " (" + w.mode + ") · waiting " + dur(Math.max(0, Math.round((serverNow() - w.since) / 1000))) + " · ",
      el("span", told ? "notified" : "muted", [told ? "person notified " + ago(w.notifiedAt) : "no person notified"]),
      w.purpose ? el("span", "purpose data", [w.purpose], w.purpose) : null,
    ]);
  }

  function renderResources() {
    var body = $("resources"), byKey = leasesByKey(), grants = lastGrants(), states = agentStates(), waiting = waitsByLease();
    if (!view.resources.length) { replace(body, [el("tr", null, [el("td", "empty", ["No resources defined."])])]); body.firstChild.firstChild.colSpan = 5; return; }
    replace(body, view.resources.map(function (r, i) {
      var holders = byKey.get(r.key) || [];
      var holderCell = holders.length ? holders.map(function (l) {
        var lapsed = l.heartbeatAt + l.ttlMs <= serverNow();
        var bits = [l.mode, "fence #" + l.fencingToken, "held " + dur(Math.max(0, Math.round((serverNow() - l.grantedAt) / 1000))), "heartbeat " + ago(l.heartbeatAt)];
        if (typeof l.etaAt === "number") bits.push("ETA " + until(l.etaAt));
        if (lapsed) bits.push("lapsed");
        var holderState = states.get(l.agentId);
        if (holderState === "dark" || holderState === "quiet") bits.push("holder " + holderState);
        // A lapsed lease blocks nobody, so nobody is shown waiting for it.
        var waiters = lapsed ? [] : waiting.get(l.id) || [];
        return el("div", "holder", [
          el("span", "chip" + (lapsed ? " lapsed" : ""), [
            el("strong", "data", [agentLabel(l.agentId)]), " · ", bits.join(" · "),
            l.purpose ? el("span", "purpose data", [l.purpose], l.purpose) : null,
          ]),
          waiters.length ? el("ul", "waiters", waiters.map(waiterItem)) : null,
        ]);
      }) : [el("span", "muted", ["free"])];
      var cont = contenders(r.key, holders, grants);
      var contCell = cont.length ? cont.map(function (e) {
        return el("span", "chip", [el("span", "data", [agentLabel(e.agentId)]), " · refused " + ago(e.ts)]);
      }) : [el("span", "muted", ["none"])];
      return el("tr", null, [
        el("td", "num", [el("span", "order", [String(i + 1)])]),
        el("td", "num", [String(r.rank)]),
        el("td", "data mono", [r.key], r.description || ""),
        el("td", "holders", holderCell),
        el("td", null, contCell),
      ]);
    }));
  }

  function renderGrid() {
    var head = $("grid-head"), body = $("grid-body");
    var agents = [], seen = new Set(), grants = lastGrants();
    view.leases.forEach(function (l) { if (!seen.has(l.agentId)) { seen.add(l.agentId); agents.push(l.agentId); } });
    // Refused out-of-order claims and takeovers since that agent's last grant on the key.
    var refused = new Map();
    events.forEach(function (e) {
      if ((e.event !== "claim_denied" && e.event !== "takeover_denied") || !e.agentId || !e.key || String(e.detail || "").indexOf("rank_violation") !== 0) return;
      if ((grants.get(e.agentId + "\\u0000" + e.key) || 0) > (e.seq || 0)) return;
      if (serverNow() - e.ts > CONTENDER_WINDOW_MS) return;
      if (!seen.has(e.agentId)) { seen.add(e.agentId); agents.push(e.agentId); }
      refused.set(e.agentId + "\\u0000" + e.key, e);
    });
    replace(head, [el("tr", null, [el("th", "agent", ["Agent"])].concat(view.resources.map(function (r, i) {
      return el("th", "data mono", [String(i + 1) + ". " + r.key], "rank " + r.rank);
    })))]);
    if (!agents.length) {
      var td = el("td", "empty agent", ["No agent holds anything."]); td.colSpan = view.resources.length + 1;
      replace(body, [el("tr", null, [td])]);
      return;
    }
    var held = new Map();
    view.leases.forEach(function (l) { held.set(l.agentId + "\\u0000" + l.key, l); });
    replace(body, agents.map(function (a) {
      return el("tr", null, [el("td", "agent data", [agentLabel(a)])].concat(view.resources.map(function (r) {
        var k = a + "\\u0000" + r.key, l = held.get(k), bad = refused.get(k);
        if (l) return el("td", "cell-held", ["#" + l.fencingToken], l.mode + (l.purpose ? ": " + l.purpose : ""));
        if (bad) return el("td", "cell-refused", ["refused"], String(bad.detail || ""));
        return el("td", "muted", [""]);
      })));
    }));
  }

  // How a takeover's "resource is free" was established (docs/issues/016): by the service's probe,
  // with its verdict and latency, or asserted by the client. Probe notes are shown as text, in the title.
  function probeBadge(p) {
    if (!p || typeof p !== "object") return null;
    if (p.source === "client") return el("span", "probe client", [p.confirmed ? "probe: client-asserted" : "probe: not confirmed (client)"], "No probe is configured for this resource; the taker's own check was taken at its word.");
    if (p.source !== "server") return null;
    var checks = Array.isArray(p.checks) ? p.checks : [];
    var title = checks.map(function (c) {
      return String(c.prefix) + " @ " + String(c.host) + ": " + String(c.verdict) + (c.error ? " (" + String(c.error) + (c.status ? " " + c.status : "") + ")" : "") +
        ", " + String(c.latencyMs) + " ms, " + String(c.attempts) + " attempt(s)" + (c.note ? " · note: " + String(c.note) : "");
    }).join("\\n"); // doubled: this script lives in a template literal (tests/dashboard-page.test.ts)
    var verdict = p.verdict === "free" || p.verdict === "busy" ? p.verdict : "error";
    return el("span", "probe server-" + verdict, ["server probe: " + verdict + " · " + String(p.latencyMs) + " ms"], title);
  }

  // Who acted (docs/issues/056): the service derives it from the credential. It holds ids and, for a
  // token, the label it was issued with. Shown only as text, like everything else here.
  function actorText(a) {
    if (!a || typeof a !== "object") return "";
    if (a.role === "operator" || a.role === "open") return String(a.role);
    if (a.role === "tenant_admin") return "tenant admin";
    var id = typeof a.tokenId === "string" ? a.tokenId : "?";
    return String(a.role) + " token " + id.slice(0, 8);
  }
  function actorTitle(a) {
    if (!a || typeof a !== "object") return "";
    var parts = [String(a.role)];
    if (a.tenantId) parts.push("tenant " + String(a.tenantId));
    if (a.tokenId) parts.push("token " + String(a.tokenId));
    if (a.agentId) parts.push("agent " + String(a.agentId));
    if (a.label) parts.push("label " + String(a.label));
    return parts.join(", ");
  }
  // Rows about one lease carry its mode (docs/issues/128). One written before that has none: unknown, never guessed.
  function modeText(e) {
    if (e.mode) return String(e.mode);
    return ["claim_granted", "claim_denied", "upgrade", "takeover", "release", "expire"].indexOf(e.event) < 0 ? "" : "unknown";
  }
  function renderLedger() {
    var body = $("ledger"), showHb = $("show-heartbeats").checked;
    var rows = events.filter(function (e) { return showHb || e.event !== "heartbeat"; }).slice().reverse();
    if (!rows.length) { var td = el("td", "empty", ["No events yet."]); td.colSpan = 9; replace(body, [el("tr", null, [td])]); return; }
    replace(body, rows.map(function (e) {
      var violation = (e.event === "claim_denied" || e.event === "takeover_denied") && String(e.detail || "").indexOf("rank_violation") === 0;
      var tr = el("tr", "ev-" + String(e.event).replace(/[^a-z_]/g, "") + (violation ? " violation" : ""), [
        el("td", "num", [String(e.seq || "")]),
        el("td", "num", [time(e.ts)], typeof e.ts === "number" ? new Date(e.ts).toISOString() : ""),
        el("td", "ev mono", [String(e.event)]),
        el("td", "data", [agentLabel(e.agentId)], e.agentId || ""),
        el("td", "data mono", [actorText(e.actor)], actorTitle(e.actor)),
        el("td", "data mono", [e.key || ""]),
        el("td", "", [modeText(e)]),
        el("td", "num", [e.fencingToken === undefined ? "" : String(e.fencingToken)]),
        el("td", "data", [e.detail || "", probeBadge(e.probe)]),
      ]);
      return tr;
    }));
  }

  $("show-heartbeats").addEventListener("change", render);
  $("connect").addEventListener("submit", function (ev) {
    ev.preventDefault();
    var workspace = $("workspace").value.trim(), token = $("token").value;
    if (!WORKSPACE_RE.test(workspace)) { setStatus("invalid workspace name", "down"); return; }
    try { sessionStorage.setItem("alm.token." + workspace, token); } catch (e) {}
    if (workspaceFromPath() !== workspace) history.replaceState(null, "", "/dashboard/" + pathOf(workspace));
    retries = 0; everOpened = false; view = null; events = []; refusals = []; names = new Map();
    clearMetrics("Loading.");
    connect(workspace, token);
  });
  setInterval(function () { if (view) { renderEscalation(); renderResources(); renderAgents(); } }, 1000);
  $("metrics-days").addEventListener("change", loadMetrics);
  setInterval(function () { if (view && !document.hidden) loadMetrics(); }, 60000);

  var initial = workspaceFromPath();
  if (initial) {
    $("workspace").value = initial;
    var saved = "";
    try { saved = sessionStorage.getItem("alm.token." + initial) || ""; } catch (e) {}
    $("token").value = saved;
    connect(initial, saved);
  }
})();
</script>
</body>
</html>
`;
