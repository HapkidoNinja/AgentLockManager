// The dashboard page (docs/issues/006). One static document, no framework, no build step.
//
// Safety: every value that comes from agents (names, purposes, keys, ledger details) is
// inserted with textContent or as a Text node, never as HTML (docs/issues/011). Frames
// carry agent text wrapped as { untrusted_text }, which the script unwraps on arrival. The
// Content-Security-Policy allows only this page's own nonce-tagged script and style,
// and connections back to this origin.
//
// The page changes one thing: it can revoke agents (docs/issues/149), with POST revoke and the
// token in the Authorization header. The service decides who may. Everything else only reads.
//
// The HTML carries no workspace data, so serving it needs no credentials. All data comes
// over the live WebSocket, which passes the Worker's auth check, except the pilot metrics
// (docs/issues/087): those need an admin token, so the page fetches GET metrics with it.

import { NOT_KNOWN } from "../core/slack";
import { EMOJI_OR_REFUSED } from "../core/visible";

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
          --ok:#1d7a3e; --warn:#a35d00; --bad:#b3261e; --accent:#2f5bd3; --idle:#5a606a; }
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
  .data { unicode-bidi: isolate; overflow-wrap: anywhere; white-space: pre-wrap; } /* two spaces in a key show as two */
  .mono { font-family: ui-monospace, SFMono-Regular, Consolas, monospace; font-size: 12px; }
  .muted { color: var(--muted); }
  .chip { display: inline-block; margin: 0 6px 4px 0; padding: 4px 8px; border: 1px solid var(--line); border-radius: 6px; background: var(--panel); max-width: 42em; }
  .chip .purpose { display: block; color: var(--muted); max-height: 3em; overflow: hidden; }
  .chip.lapsed { opacity: .55; border-style: dashed; }
  .holders { min-width: 18em; }
  .waiters { list-style: none; margin: 0 6px 8px 10px; padding: 0 0 0 8px; border-left: 2px solid var(--warn); font-size: 12px; }
  .waiters li { margin-top: 4px; }
  .waiters .purpose { display: block; color: var(--muted); max-height: 3em; overflow: hidden; }
  .waiters .place { font-weight: 600; }
  .notified, .overdue, .kept { color: var(--warn); font-weight: 600; }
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
  /* Revoking agents (docs/issues/149): a tick box in each row, one button above the list, and one dialog. */
  .bar { margin: 0 0 8px; }
  #revoke-note:empty { margin: 0; }
  .tick { width: 1%; white-space: nowrap; }
  .tick label { display: block; }
  .tick input { display: inline-block; margin: 0; vertical-align: middle; }
  .tick .words { display: none; }
  .bar button:focus-visible, .tick input:focus-visible, dialog :focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
  .bar button:disabled, dialog button:disabled, dialog button[aria-disabled="true"] { opacity: .5; cursor: default; }
  dialog { width: min(480px, calc(100vw - 24px)); max-height: calc(100vh - 24px); overflow: auto; padding: 16px 20px; border: 1px solid var(--line);
           border-radius: 6px; background: var(--bg); color: var(--fg); overflow-wrap: anywhere; }
  dialog::backdrop { background: rgb(0 0 0 / .5); }
  dialog [hidden] { display: none; }
  dialog h2 { font-size: 16px; margin: 0 0 4px; }
  dialog p { margin: 0; }
  dialog p + p { margin-top: 4px; }
  dialog ul { list-style: none; margin: 12px 0 0; padding: 0; max-height: 40vh; overflow: auto; border-top: 1px solid var(--line); }
  dialog li { padding: 6px 0; border-bottom: 1px solid var(--line); }
  dialog li > * { margin-right: 4px; }
  .warning { margin-top: 12px; padding: 8px 10px; border: 1px solid transparent; border-left: 3px solid var(--warn); background: color-mix(in srgb, var(--warn) 10%, transparent); }
  .warning:empty { display: none; }
  .warning.severe { border: 2px solid var(--warn); background: color-mix(in srgb, var(--warn) 18%, transparent); font-weight: 600; }
  dialog .small:empty { display: none; }
  dialog .small { margin-top: 12px; color: var(--muted); font-size: 12px; }
  #revoke-status:not(:empty) { margin-top: 12px; }
  .actions { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 8px; margin-top: 16px; }
  #revoke-go { border-color: var(--bad); background: var(--bad); color: var(--bg); font-weight: 600; }
  @media (pointer: coarse) {
    .tick label { min-width: 44px; min-height: 44px; padding: 10px 0; }
    .tick input { width: 20px; height: 20px; }
    .bar button, .actions button { min-height: 44px; }
  }
  /* Narrow screens: each agent is a block, so nothing of it is off to the side. */
  @media (max-width: 700px) {
    .agents, .agents thead, .agents tbody { display: block; }
    .agents th:not(.tick) { display: none; }
    .agents .tick .words { display: inline; }
    .agents tr { display: grid; grid-template-columns: auto auto minmax(0, 1fr); gap: 0 8px; border-bottom: 1px solid var(--line); padding: 6px 0; }
    .agents thead tr { padding: 0; }
    .agents th, .agents td { border: 0; padding: 2px 0; }
    .agents td:nth-child(1) { grid-area: 1 / 1 / 3; width: auto; }
    .agents td:nth-child(2) { grid-column: 2 / -1; }
    .agents td:nth-child(5) { grid-column: 2 / -1; }
    .agents td:nth-child(5):empty, .agents [hidden] { display: none; }
    .agents td.empty { grid-area: auto / 1 / auto / -1; }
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
  .reach.dark { color: #fff; border-color: var(--idle); background: var(--idle); }
  .reach.unseen { color: var(--muted); }
  .reach.signed_off { color: var(--muted); background: var(--panel); }
  tr.ev-agent_dark td.ev, tr.ev-agent_signed_off td.ev { color: var(--muted); }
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
    <p class="hint">Agents must claim top to bottom: a claim is refused unless the resource comes after everything the agent already holds. Under the holders are the agents that said they are waiting, in the order in which they go, each with what is in its way. The first to wait goes first, unless an administrator has turned the queue off, so a free resource can be kept for a while. When an agent gets its turn is an estimate, from what the holders said. "Recent contenders" are agents refused for a conflict who have not since got the lease, waiting or not.</p>
    <div class="scroll"><table class="resources">
      <thead><tr><th class="num">Order</th><th class="num">Rank</th><th>Resource</th><th>Holders</th><th>Recent contenders</th></tr></thead>
      <tbody id="resources"><tr><td colspan="5" class="empty">No data yet.</td></tr></tbody>
    </table></div>
  </section>
  <section>
    <h2 id="agents-title" tabindex="-1">Agents</h2>
    <p class="hint">Reachability, from each agent's last authenticated request: <span id="reach-thresholds">quiet and inactive thresholds</span>. Information only: an inactive agent keeps its leases until it releases them, they expire, or another agent takes them over (stale heartbeat and probe).</p>
    <p id="revoke-bar" class="bar" hidden><button type="button" id="revoke-ticked" disabled>Revoke (0)</button></p>
    <p id="revoke-note" class="hint data" role="status"></p>
    <div class="scroll"><table class="agents">
      <thead><tr><th id="agents-tick" class="tick" hidden><label><input type="checkbox" id="tick-all" aria-label="Select all agents"><span class="words"> Select all</span></label></th><th>Agent</th><th>State</th><th>Last contact</th><th>Leases held</th></tr></thead>
      <tbody id="agents"><tr><td colspan="5" class="empty">No data yet.</td></tr></tbody>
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
<dialog id="revoke" aria-labelledby="revoke-title" aria-describedby="revoke-permanent">
  <h2 id="revoke-title"></h2>
  <p id="revoke-permanent"></p>
  <div id="revoke-alert" class="warning" role="alert"></div>
  <ul id="revoke-list"></ul>
  <div id="revoke-escalation" class="warning severe"></div>
  <div id="revoke-active" class="warning"></div>
  <p id="revoke-signed-off" class="small"></p>
  <p id="revoke-pulls" class="small"></p>
  <div id="revoke-status" role="status"></div>
  <div class="actions"><button type="button" id="revoke-cancel">Cancel</button><button type="button" id="revoke-go">Revoke</button></div>
</dialog>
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
  var mayRevoke = false, agentRows = new Map(), selected = new Set(), asking = null;
  // Agents whose revocation was sent from here, unless the service refused it. A request can still be on its way, or its answer lost.
  var requested = new Set();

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
  // A key for a person. It is never cleaned, because it would read as another one: what people cannot see in it shows as
  // codes (issue 156, src/core/visible.ts). A key that holds "<U+" itself shows its "<" as a code, so no key can fake one.
  var REFUSED;
  try { REFUSED = new RegExp(${JSON.stringify(`${EMOJI_OR_REFUSED}|(<)(?=U\\+[0-9A-F])`)}, "gv"); }
  catch (e) { REFUSED = /([\\p{Default_Ignorable_Code_Point}\\p{Cf}\\p{Cc}\\p{Cs}\\u2028\\u2029])|(<)(?=U\\+[0-9A-F])/gu; } // an old browser: emoji show codes too
  function keyText(key) {
    if (!key) return "";
    var text = String(key).replace(REFUSED, function (all, refused, bracket) {
      return refused || bracket ? "<U+" + all.codePointAt(0).toString(16).toUpperCase().padStart(4, "0") + ">" : all;
    });
    return text === String(key) ? text : text + " (hidden characters shown as codes)";
  }
  /** Skips null, as el() does: the browser would write it out as text. */
  function replace(node, children) { node.replaceChildren.apply(node, children.filter(function (c) { return c !== null; })); }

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
  // The holder's own estimate of when it will be done (docs/design.md "Finish times"). Being overdue changes nothing about the lease.
  function finishItem(l) {
    if (typeof l.etaAt !== "number") return null;
    var over = l.etaAt < serverNow();
    return el("span", over ? "overdue" : null, [" · " + (over ? "" : "ETA ") + until(l.etaAt)], "The holder's own estimate. The lease does not end by it.");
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
      if (frame.type === "snapshot") { events = []; refusals = Array.isArray(frame.refusals) ? frame.refusals : []; mayRevoke = frame.mayRevoke === true; }
      events = events.concat(Array.isArray(frame.events) ? frame.events : []).slice(-MAX_EVENTS);
      events.forEach(function (e) { if (e.event === "agent_registered" && e.agentId) names.set(e.agentId, String(e.detail || "")); });
      var reach = frame.reachability && typeof frame.reachability === "object" ? frame.reachability : null;
      if (reach && Array.isArray(reach.agents)) reach.agents.forEach(function (a) { if (a && a.agentId) names.set(a.agentId, String(a.name || "")); });
      view = { resources: frame.resources || [], leases: frame.leases || [], reachability: reach, waits: Array.isArray(frame.waits) ? frame.waits : [], kept: Array.isArray(frame.kept) ? frame.kept : [] };
      if (typeof frame.serverTime === "number") skew = frame.serverTime - Date.now();
      render();
      revokeFrame(frame.serverTime);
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
    // A quiet or dark escalator is shown here (docs/issues/019): an escalation is never taken over,
    // so waiting agents learn that it ends when it lapses. Being dark ends nothing by itself.
    var escalatorState = agentStates().get(e.agentId);
    if (escalatorState === "dark") bits.push("escalator inactive: never taken over, the workspace frees when it lapses");
    else if (escalatorState === "quiet") bits.push("escalator quiet");
    var children = [el("strong", "data", [agentLabel(e.agentId)]), " · ", bits.join(" · "), finishItem(e), e.purpose ? el("div", "reason data", [e.purpose]) : null];
    if (pending) {
      var waiting = view.leases.filter(function (l) { return !l.escalation && l.agentId !== e.agentId; });
      children.push(el("div", "muted data", ["Waiting on " + waiting.length + " lease(s): " +
        waiting.map(function (l) { return agentLabel(l.agentId) + " on " + keyText(l.key); }).join(", ")]));
    }
    replace(body, children);
  }

  // Reachability (docs/issues/019). The service sends each agent's state; between frames, an agent
  // not yet recorded dark is re-derived from its last contact on the service clock, as lapsed leases are.
  /** The word a reader sees. The API and the ledger call this state "dark". */
  function stateText(state) { return state === "dark" ? "inactive" : state === "signed_off" ? "signed off" : String(state); }
  function reachState(a, r) {
    if (a.state === "dark" || a.state === "unseen" || a.state === "signed_off" || typeof a.lastContactAt !== "number") return a.state;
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
  /** Top to bottom, for a person. The service lists inactive agents first, for an agent that waits for one. */
  var STATE_ORDER = { active: 0, quiet: 1, dark: 2, unseen: 3, signed_off: 4 };
  function placeOf(state) { return STATE_ORDER[state] === undefined ? STATE_ORDER.unseen : STATE_ORDER[state]; }
  /** Sorts facts (see factsOf) by state, then by name. */
  function byState(x, y) { return placeOf(x.state) - placeOf(y.state) || (x.name < y.name ? -1 : x.name > y.name ? 1 : 0) || (x.id < y.id ? -1 : 1); }
  function setText(node, text) { if (node.textContent !== text) node.textContent = text; }
  // Puts these children in place. Does nothing if they are there already, and keeps the focus if they moved.
  function place(parent, nodes) {
    if (parent.children.length === nodes.length && nodes.every(function (n, i) { return parent.children[i] === n; })) return;
    var focused = document.activeElement;
    replace(parent, nodes);
    if (focused && focused !== document.activeElement && parent.contains(focused)) focused.focus({ preventScroll: true });
  }
  // One element for each line, and new ones only if a line changed: a screen reader would read them out again.
  function say(node, lines, tag) {
    if (node.children.length === lines.length && lines.every(function (t, i) { return node.children[i].textContent === t; })) return;
    replace(node, lines.map(function (t) { return el(tag || "p", "data", [t]); }));
  }
  // Rows are kept and updated in place: this runs every second, and must not take the focus or a tick from the reader.
  function agentRow(id) {
    var row = agentRows.get(id);
    if (row) return row;
    row = { name: el("td", "data", [], id), reach: el("span"), contact: el("td"), held: el("td", "data mono"), box: el("input") };
    row.box.type = "checkbox";
    row.box.addEventListener("change", function () { if (row.box.checked) selected.add(id); else selected.delete(id); renderTicks(); });
    row.tick = el("td", "tick", [el("label", null, [row.box])]);
    row.tr = el("tr", null, [row.tick, row.name, el("td", null, [row.reach]), row.contact, row.held]);
    agentRows.set(id, row);
    return row;
  }
  // Only the reader ticks. The number on the button is the number of agents the dialog will name.
  function renderTicks() {
    agentRows.forEach(function (row, id) { row.box.checked = selected.has(id); });
    var all = $("tick-all"), n = selected.size;
    all.checked = n > 0 && n === agentRows.size;
    all.indeterminate = n > 0 && n < agentRows.size;
    all.disabled = agentRows.size === 0;
    $("agents-tick").hidden = $("revoke-bar").hidden = !mayRevoke;
    setText($("revoke-ticked"), "Revoke (" + n + ")");
    $("revoke-ticked").disabled = n === 0;
  }
  function renderAgents() {
    var body = $("agents"), r = view.reachability;
    if (!r || !Array.isArray(r.agents) || !r.agents.length) {
      agentRows = new Map(); selected = new Set(); renderTicks();
      var td = el("td", "empty", ["No agents registered."]); td.colSpan = 5; replace(body, [el("tr", null, [td])]); return;
    }
    $("reach-thresholds").textContent = "quiet after " + dur(Math.round(r.quietAfterMs / 1000)) + " without contact, inactive after " + dur(Math.round(r.darkAfterMs / 1000));
    var now = factsOf(r, view.leases, view.waits);
    agentRows.forEach(function (_row, id) { if (!now.agents.has(id)) { agentRows.delete(id); selected.delete(id); } });
    // Sorted here and not only by the service, because an agent also turns quiet or inactive between two frames.
    var sorted = r.agents.slice().sort(function (x, y) { return byState(now.agents.get(x.agentId), now.agents.get(y.agentId)); });
    var rows = sorted.map(function (a) {
      var state = reachState(a, r), row = agentRow(a.agentId);
      var contact = typeof a.lastContactAt === "number" ? [ago(a.lastContactAt), a.via ? " via " + String(a.via) : ""].join("") : "never";
      var title = typeof a.darkSince === "number" ? "recorded inactive at " + new Date(a.darkSince).toISOString() : typeof a.signedOffAt === "number" ? "signed off at " + new Date(a.signedOffAt).toISOString() : "";
      var held = Array.isArray(a.leases) ? a.leases : [];
      setText(row.name, agentLabel(a.agentId));
      row.reach.className = "reach " + state;
      row.reach.title = title;
      setText(row.reach, stateText(state));
      setText(row.contact, contact);
      setText(row.held, held.map(function (l) { return keyText(l.key); }).join(", "));
      row.tick.hidden = !mayRevoke;
      row.box.ariaLabel = "Select " + agentLabel(a.agentId);
      return row.tr;
    });
    place(body, rows);
    renderTicks();
  }

  // ----- Revoking agents (docs/issues/149) -----
  //
  // The only change this page makes. The service decides who may revoke; mayRevoke only decides what is offered. It is for
  // good, so the dialog says what goes with it, and the page asks the service again just before it sends. Between that
  // answer and the revocation the agent can still act: POST revoke takes no condition. What ended is then named in the result.
  var REQUEST_MS = 15000, RATE_WAITS = 6;
  function pause(ms) { return new Promise(function (done) { setTimeout(done, ms); }); }
  function plural(n, one, many) { return n + " " + (n === 1 ? one : many); }

  // One request to the service. status 0: no answer came, so whether it was carried out is not known. A 429 was not.
  async function call(at, method, path, body) {
    for (var waits = 0; ; waits++) {
      var limit = new AbortController(), timer = setTimeout(function () { limit.abort(); }, REQUEST_MS), headers = {}, status = 0, data = null;
      if (at.token) headers.authorization = "Bearer " + at.token;
      if (body) headers["content-type"] = "application/json";
      try {
        var res = await fetch(apiBase(at.workspace) + "/" + path, { method: method, headers: headers, body: body && JSON.stringify(body), cache: "no-store", signal: limit.signal });
        status = res.status;
        data = await res.json();
      } catch (e) { /* no answer, or one cut short */ }
      clearTimeout(timer);
      if (status !== 429 || waits >= RATE_WAITS) return { status: status, data: data };
      await pause(Math.min(10000, Math.max(250, Number(data && data.retryAfterMs) || 1000)));
    }
  }
  function whyNot(r) {
    var said = r.data && (r.data.message || r.data.error);
    if (r.status === 0) return "The service did not answer.";
    if (r.status === 401) return "The service no longer accepts this token (401).";
    if (r.status === 403) return "This token may not do that (403)" + (said ? ": " + said : ".");
    if (r.status === 429) return "The service is limiting requests (429). Try again in a while.";
    return "The service refused it (" + r.status + ")" + (said ? ": " + said : ".");
  }

  function leaseText(l) { return l.escalation ? "the workspace escalation (" + l.escalation.state + ")" : keyText(l.key) + " (" + l.mode + ")"; }

  // What revoking each agent would end, from a frame or from a fresh answer.
  function factsOf(reach, leases, waits) {
    var agents = new Map(), now = serverNow();
    reach.agents.forEach(function (a) {
      var name = tidy(a.name);
      agents.set(a.agentId, { id: a.agentId, name: name, state: reachState(a, reach), contact: a.lastContactAt, leases: [], waits: [], escalation: "" });
    });
    leases.forEach(function (l) {
      var f = agents.get(l.agentId);
      if (!f || l.heartbeatAt + l.ttlMs <= now) return;
      if (l.escalation) f.escalation = l.escalation.state;
      f.leases.push({ id: l.id, text: l.escalation ? leaseText(l) : keyText(l.key) });
    });
    waits.forEach(function (w) {
      var f = agents.get(w.agentId);
      if (f && w.lapsesAt > now) f.waits.push({ id: w.id, text: waitText(w) });
    });
    return { agents: agents, asOf: reach.serverTime };
  }
  function tidy(text) { return String(text === undefined || text === null ? "" : text).normalize("NFC").replace(/\\s+/g, " ").trim(); }
  function recent(f) { return f.state === "active" || f.state === "quiet"; }
  function signedOff(f) { return f.state === "signed_off" && !f.leases.length; }
  function risky(f) { return recent(f) || f.leases.length > 0; }
  function label(f) { return (f.name || "no name") + " (" + short(f.id) + ")"; }

  async function freshFacts(at) {
    var got = await Promise.all([call(at, "GET", "reachability"), call(at, "GET", "state")]);
    var bad = got.filter(function (r) { return r.status !== 200 || !r.data; })[0];
    return bad ? { failed: bad.status === 200 ? { status: 0 } : bad } : factsOf(got[0].data, got[1].data.leases || [], got[1].data.waits || []);
  }

  // phase: confirm, then checking (nothing sent yet), then sending, then done. The ticks stay until an agent is revoked.
  function askRevoke() {
    if (!view || !view.reachability || asking) return;
    var now = factsOf(view.reachability, view.leases, view.waits), shown = new Map();
    selected.forEach(function (id) { if (now.agents.has(id)) shown.set(id, now.agents.get(id)); });
    if (!shown.size) return;
    // gone: what to say of agents that somebody else revoked while the dialog was open.
    asking = { at: target, ids: Array.from(shown.keys()), shown: shown, gone: [], asOf: now.asOf, newsAt: 0, phase: "confirm", alert: [], result: [], progress: "", stop: "" };
    setText($("revoke-note"), "");
    renderRevoke();
    $("revoke").showModal();
    $("revoke-cancel").focus();
  }

  // Takes in newer facts. True if the reader has not yet seen something that matters: then nothing is sent.
  function takeIn(a, now) {
    var news = [];
    a.asOf = now.asOf;
    Array.from(a.shown.values()).forEach(function (was) {
      var f = now.agents.get(was.id), who = "Since you opened this, " + label(was);
      if (!f) {
        a.shown.delete(was.id);
        a.gone.push(label(was) + (requested.has(was.id) ? " is revoked. A request sent from here may have done it." : " is already revoked."));
        news.push(a.gone[a.gone.length - 1]);
        return;
      }
      function added(list, before) { return list.filter(function (x) { return !before.some(function (y) { return y.id === x.id; }); }).map(function (x) { return x.text; }); }
      var leases = added(f.leases, was.leases), waits = added(f.waits, was.waits);
      if (leases.length) news.push(who + " was granted: " + leases.join(", ") + ".");
      if (waits.length) news.push(who + " began to wait for: " + waits.join(", ") + ".");
      if (recent(f) && !recent(was)) news.push(who + " was heard from again.");
      if (f.escalation === "active" && was.escalation === "pending") news.push(who + " got the workspace escalation.");
      a.shown.set(was.id, f);
    });
    if (news.length) { a.alert = news; a.newsAt = Date.now(); setTimeout(renderRevoke, NEWS_MS); }
    return news.length > 0;
  }
  // A click that was already on its way does not count as an answer to news.
  var NEWS_MS = 1000;
  function justNews(a) { return Date.now() - a.newsAt < NEWS_MS; }
  // A frame may be older than what the page has just asked for.
  function revokeFrame(serverTime) {
    var a = asking;
    if (!a || a.phase !== "confirm" || !view.reachability || !(serverTime > a.asOf)) return;
    takeIn(a, factsOf(view.reachability, view.leases, view.waits));
    if (!a.shown.size) finish(a, a.gone.concat(unsent(a)));
    else renderRevoke();
  }
  // Never "nothing was sent" after a request that was not refused: it may have been carried out, or still be on its way.
  function unsent(a) { return a.ids.some(function (id) { return requested.has(id); }) ? "Nothing more was sent." : "Nothing was sent."; }

  function finish(a, lines) {
    a.phase = "done";
    a.result = lines;
    if (asking !== a) { setText($("revoke-note"), lines.join(" ")); return; }
    renderRevoke();
    $("revoke-cancel").focus();
  }
  function backTo(a, lines) {
    a.phase = "confirm";
    a.alert = lines;
    renderRevoke();
    $("revoke-cancel").focus();
  }

  // Active agents and those that hold something come first: what is worth a look is at the top. Those that signed off are last.
  // Within each part, in the order of the table.
  function inOrder(a) {
    var list = Array.from(a.shown.values()).sort(byState);
    return list.filter(risky).concat(list.filter(function (f) { return !risky(f) && !signedOff(f); }), list.filter(signedOff));
  }
  function line(f) {
    var ends = f.leases.map(function (l) { return l.text; }).join(", "), waits = f.waits.map(function (w) { return w.text; }).join(", ");
    return el("li", null, [
      el("span", "data", [f.name || "no name"]), " ", el("span", "mono muted", [short(f.id)], f.id), " ", el("span", "reach " + f.state, [stateText(f.state)]), " ",
      ends || waits ? el("span", "data mono", [(ends ? "holds " + ends : "") + (ends && waits ? "; " : "") + (waits ? "waits for " + waits : "")]) : null]);
  }
  function warningOf(list) {
    var active = list.filter(recent).length, holding = list.filter(risky).length - active, one = list.length === 1;
    if (!active && !holding) return [];
    function of(n, are, is) { return n + " of these " + (n === 1 ? is : are); }
    return [(one ? "It " + (active ? "is still active" : "still holds files") : active ? of(active, "are still active", "is still active") + (holding ? ", and " + holding + " more still " + (holding === 1 ? "holds" : "hold") + " files" : "") : of(holding, "still hold files", "still holds files")) +
      ". Revoking frees " + (one ? "its" : "their") + " files, but doesn't stop " + (one ? "its window." : "their windows.")];
  }
  // Not a warning: these hold nothing, and nothing of theirs is running.
  function signedOffText(list) {
    var n = list.filter(signedOff).length;
    if (!n) return "";
    return (list.length === 1 ? "It has" : n === list.length ? "All of these have" : n + " of these " + (n === 1 ? "has" : "have")) + " signed off and " + (n === 1 ? "holds" : "hold") + " nothing.";
  }
  function renderRevoke() {
    var a = asking;
    if (!a) return;
    var busy = a.phase === "checking" || a.phase === "sending", done = a.phase === "done", list = done ? [] : inOrder(a), one = a.shown.size === 1, many = plural(a.shown.size, "agent", "agents");
    var escalation = list.filter(function (f) { return f.escalation === "active"; });
    setText($("revoke-title"), done ? "Result" : "Revoke " + many + "?");
    setText($("revoke-permanent"), one ? "Permanent. Its tokens stop working." : "Permanent. Their tokens stop working.");
    $("revoke-list").hidden = $("revoke-permanent").hidden = $("revoke-pulls").hidden = done;
    var lines = list.map(line), at = $("revoke-list");
    if (at.children.length !== lines.length || lines.some(function (li, i) { return at.children[i].textContent !== li.textContent; })) replace(at, lines);
    say($("revoke-alert"), done ? [] : a.alert);
    say($("revoke-escalation"), escalation.map(function (f) { return label(f) + " holds the active workspace escalation. Every other agent starts again at once, perhaps in the middle of a destructive operation."; }));
    say($("revoke-active"), warningOf(list));
    setText($("revoke-signed-off"), signedOffText(list));
    setText($("revoke-pulls"), one ? "If it has an open pull request, its merge check will fail." : "If any has an open pull request, its merge check will fail.");
    say($("revoke-status"), done ? a.result : a.phase === "checking" ? ["Checking again before anything is sent."] : a.phase === "sending" ? [a.progress] : []);
    var go = $("revoke-go"), cancel = $("revoke-cancel");
    go.hidden = done;
    go.ariaDisabled = String(busy || justNews(a));
    setText(cancel, done ? "Close" : a.phase === "sending" && !one ? "Stop" : "Cancel");
    cancel.ariaDisabled = String(a.phase === "sending" && one);
  }

  async function goRevoke() {
    var a = asking;
    if (!a || a.phase !== "confirm" || justNews(a)) return;
    a.phase = "checking";
    a.alert = [];
    renderRevoke();
    var now = await freshFacts(a.at);
    if (asking !== a) return; // cancelled: nothing was sent
    if (now.failed) return backTo(a, [unsent(a) + " " + whyNot(now.failed)]);
    var news = takeIn(a, now);
    if (!a.shown.size) return finish(a, a.gone.concat(unsent(a)));
    if (news) return backTo(a, a.alert.concat(unsent(a) + " Look again, then confirm."));
    a.phase = "sending";
    return sendAll(a);
  }

  // Revokes one agent and says what came of it. Trying again is always safe: a revoked agent stays revoked, and a repeat changes nothing.
  async function revokeOne(at, f) {
    // Noted before it is sent: the dialog can be closed, and opened again, while it is on its way.
    var before = requested.has(f.id);
    requested.add(f.id);
    var r = await call(at, "POST", "revoke", { agentId: f.id });
    if (r.status >= 400 && r.status < 500 && !before) requested.delete(f.id);
    if (r.status === 200) {
      // What ended is what the service says it ended. The agent can have released a lease, or been granted one, since the page looked.
      var ended = (r.data && r.data.released) || [], late = ended.filter(function (l) { return !f.leases.some(function (x) { return x.id === l.id; }); });
      return { ok: true, text: label(f) + " is revoked." + (ended.length ? " Leases ended: " + ended.map(leaseText).join(", ") + "." : "") +
        (late.length ? " Granted at the last moment: " + late.map(leaseText).join(", ") + "." : "") };
    }
    if (r.status === 404) return { ok: true, text: label(f) + " is not known to the service. There was nothing to revoke." };
    if (r.status !== 0 && r.status < 500) return { ok: false, stop: r.status === 401 || r.status === 403 || r.status === 429, text: label(f) + " was not revoked. " + whyNot(r) };
    // The answer was lost, or the service failed after it may have committed. Look whether the agent is still there.
    for (var i = 0; i < 3; i++) {
      if (i) await pause(1000 * i);
      var look = await call(at, "GET", "reachability?agentId=" + encodeURIComponent(f.id));
      if (look.status !== 200 || !look.data) continue;
      if (!look.data.agents.length) return { ok: true, text: "The answer was lost, but " + label(f) + " is revoked." };
      return { ok: false, stop: true, text: "The answer was lost, and " + label(f) + " is still listed, so it was probably not revoked. Trying again is safe." };
    }
    return { ok: false, stop: true, text: "The service cannot be reached, so it is not known whether " + label(f) + " was revoked. Trying again is safe." };
  }

  // One after another, and each later one looked at again just before its turn. Stops at the first answer that would be the
  // same for the rest. An agent that was not revoked stays in the list, and ticked, to try again.
  async function sendAll(a) {
    var list = inOrder(a), lines = [], revoked = 0, sent = 0;
    for (; sent < list.length && !a.stop; sent++) {
      var f = list[sent];
      a.progress = list.length === 1 ? "Revoking." : "Revoking " + (sent + 1) + " of " + list.length + ": " + label(f);
      if (asking === a) renderRevoke();
      if (sent) {
        var look = await call(a.at, "GET", "reachability?agentId=" + encodeURIComponent(f.id));
        if (a.stop) break;
        if (look.status !== 200 || !look.data) { a.stop = whyNot(look.status === 200 ? { status: 0 } : look); break; }
        var now = look.data.agents[0], known = f.leases.map(function (l) { return l.id; });
        if (!now) { lines.push(label(f) + " was already revoked."); selected.delete(f.id); continue; }
        var late = now.leases.filter(function (l) { return known.indexOf(l.id) < 0; });
        if (late.length || (recent(now) && !recent(f))) {
          lines.push(label(f) + " was left alone: it was " + (late.length ? "just granted " + late.map(function (l) { return keyText(l.key); }).join(", ") : "heard from again") + ".");
          continue;
        }
      }
      var r = await revokeOne(a.at, f);
      lines.push(r.text);
      if (r.ok) { revoked++; selected.delete(f.id); }
      if (r.stop) a.stop = "It stopped there.";
    }
    if (sent < list.length) lines.push(a.stop + " Not tried: " + list.slice(sent).map(label).join(", ") + ".");
    renderTicks();
    finish(a, (list.length > 1 ? ["Revoked " + revoked + " of " + list.length + "."] : []).concat(lines));
  }

  $("revoke-ticked").addEventListener("click", askRevoke);
  $("tick-all").addEventListener("change", function () {
    var all = selected.size < agentRows.size;
    selected = new Set(all ? agentRows.keys() : []);
    renderTicks();
  });
  $("revoke-go").addEventListener("click", goRevoke);
  $("revoke-cancel").addEventListener("click", function () {
    var a = asking;
    if (a && a.phase === "sending") { if (a.shown.size > 1) a.stop = "You stopped it."; return; }
    $("revoke").close();
  });
  $("revoke").addEventListener("cancel", function (ev) { if (asking && asking.phase === "sending") ev.preventDefault(); });
  $("revoke").addEventListener("close", function () {
    var a = asking;
    asking = null;
    if (a && a.phase === "sending" && a.shown.size > 1) a.stop = "The dialog was closed.";
    // The browser gives the focus back to the button that opened it, which is disabled when nothing is ticked any more.
    var at = document.activeElement;
    if (!at || at === document.body || $("revoke").contains(at)) $("agents-title").focus();
  });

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
        el("td", "data mono", [keyText(r.key)]),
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
      if (e.event !== "claim_denied" || e.key !== key || String(e.detail).split(";")[0] !== "conflict" || !e.agentId) return;
      if (holders.some(function (l) { return l.agentId === e.agentId; })) return;
      if ((grants.get(e.agentId + "\\u0000" + key) || 0) > (e.seq || 0)) return;
      if (serverNow() - e.ts > CONTENDER_WINDOW_MS) return;
      latest.set(e.agentId, e);
    });
    return Array.from(latest.values());
  }

  // Waiting agents (docs/design.md "Waiting agents"), by the resource they are shown at: one that has a lease in their way, and
  // one that they wait for. The service says who goes first, and why. Between frames, a wait past lapsesAt is over.
  function waitsByKey() {
    var map = new Map(), now = serverNow(), live = new Map();
    view.leases.forEach(function (l) { if (l.heartbeatAt + l.ttlMs > now) live.set(l.id, l); });
    view.waits.forEach(function (w) {
      if (w.lapsesAt <= now) return;
      var blocked = (w.blockedBy || []).map(function (b) { return live.get(b.leaseId); }).filter(Boolean);
      if ((w.blockedBy || []).length && !blocked.length) return; // a lapsed lease blocks nobody: the next frame says where it stands
      var item = { w: w, blocked: blocked, rank: !placed(w, now) ? 2 : w.next ? 0 : 1 };
      new Set(blocked.map(function (l) { return l.key; }).concat(Array.isArray(w.keys) ? w.keys : [w.key])).forEach(function (key) {
        if (!map.has(key)) map.set(key, []);
        map.get(key).push(item);
      });
    });
    // Who has its turn, then the others in line, then who has no place. The service lists the oldest first, and that stays.
    map.forEach(function (items) { items.sort(function (a, b) { return a.rank - b.rank; }); });
    return map;
  }
  // Whether it has a place in line, or the queue is off and nobody has. It loses its place when it has not asked for a while.
  function placed(w, now) { return !w.noPlace && !(typeof w.place === "number" && w.freshUntil <= now); }
  // The keys are the ones the waiter asked for, which can differ from the holder's. Of a long list, the first few.
  var KEYS_SHOWN = 5;
  function waitKeys(w) { return (Array.isArray(w.keys) ? w.keys : [w.key]).map(keyText); }
  function waitText(w) {
    var keys = waitKeys(w), more = keys.length - KEYS_SHOWN;
    return keys.slice(0, KEYS_SHOWN).join(", ") + (more > 0 ? " and " + more + " more" : "");
  }
  var BLOCKERS_SHOWN = 3, waitById = new Map();
  /** Where it stands: its place, or why it has none. Nothing while the queue is off. */
  function placeItem(w) {
    if (!placed(w, serverNow())) {
      return el("span", "muted", [(w.noPlace === "refused" ? "no place in line now, for example because of what it holds" : "no place in line until it asks again: last asked " + ago(w.askedAt)) + " · "]);
    }
    if (typeof w.place !== "number") return null;
    return el("span", "place", [(w.next ? "next: gets it when it asks again" : "place " + w.place + " in line") + " · "]);
  }
  /** What is in its way: the leases, and who goes before it. */
  function wayItems(w, blocked) {
    var out = [], more = blocked.length - BLOCKERS_SHOWN, first = w.behind && waitById.get(w.behind);
    blocked.slice(0, BLOCKERS_SHOWN).forEach(function (l, i) {
      out.push(i ? ", " : "in its way: ", el("span", "data", [agentLabel(l.agentId)], l.agentId), " on ", el("span", "data mono", [keyText(l.key)]));
    });
    if (more > 0) out.push(" and " + more + " more");
    if (first && placed(w, serverNow())) {
      out.push(out.length ? "; behind " : "behind ", el("span", "data", [agentLabel(first.agentId)], first.agentId));
      if (w.place > 2) out.push(" and " + (w.place - 2) + " more");
    }
    return out.length ? el("div", "muted", out) : null;
  }
  var NOT_KNOWN = ${JSON.stringify(NOT_KNOWN)};
  /** When it may get its turn. Never a time that has passed: then a holder is overdue, and nobody knows. */
  function estimateItem(w) {
    var e = w.estimate, now = serverNow();
    if (!e || !placed(w, now)) return null;
    var why = e.unknown || (Math.min(e.at, typeof e.goodUntil === "number" ? e.goodUntil : e.at) < now ? "overdue" : "");
    if (why) return el("div", "muted", ["when is not known: " + (NOT_KNOWN[why] || "a holder did not say")]);
    return el("div", "muted", [(e.notBefore ? "not before about " : "expected about ") + time(e.at) + " (" + until(e.at) + ")"],
      e.notBefore ? "At the earliest, by the finish times that holders gave. It can be later: those that go first do not say how long they need, and others can get in between." : "By the finish time that the holder gave.");
  }
  // Every value becomes a Text node.
  function waiterItem(item) {
    var w = item.w, told = typeof w.notifiedAt === "number";
    return el("li", null, [
      placeItem(w),
      el("strong", "data", [agentLabel(w.agentId)], w.agentId), " waits for ", el("span", "data mono", [waitText(w)], w.keys ? waitKeys(w).join(", ") : ""),
      " (" + w.mode + ") · waiting " + dur(Math.max(0, Math.round((serverNow() - w.since) / 1000))) + " · ",
      el("span", told ? "notified" : "muted", [told ? "person notified " + ago(w.notifiedAt) : "no person notified"]),
      wayItems(w, item.blocked), estimateItem(w),
      w.purpose ? el("span", "purpose data", [w.purpose], w.purpose) : null,
    ]);
  }
  /**
   * Nobody holds this key itself. Until then it is kept for the first in line, unless that one asks again, which a frame would say.
   * waiters: those shown with it. A lease in the way of one can be on a part of it, such as a file of a directory. That is not free,
   * and only the service knows which keys overlap.
   */
  function freeItem(key, waiters) {
    var kept = view.kept.filter(function (k) { return k.key === key && k.until > serverNow(); })[0];
    if (!kept && waiters.some(function (item) { return item.blocked.length > 0; })) {
      return el("span", "muted", ["not held itself, but something is in the way of an agent that waits for it"], "What is in the way can be a part of it, such as one file of a directory. A claim for it can be refused.");
    }
    if (!kept) return el("span", "muted", ["free"]);
    var keeper = waitById.get(kept.waitId);
    return el("span", "kept", ["free, but kept for ", el("span", "data", [agentLabel(kept.agentId)], kept.agentId), " until " + time(kept.until) + " (" + until(kept.until) + ")" + (kept.shareable ? ", and others can share it" : "")],
      (keeper && keeper.next ? "It gets it when it asks again." : "It is not its turn yet: it waits for something else too. An agent that already holds something later in the order may get this one first.") + " If it does not ask by then, the next in line goes first.");
  }

  function renderResources() {
    var body = $("resources"), byKey = leasesByKey(), grants = lastGrants(), states = agentStates(), waiting = waitsByKey();
    waitById = new Map(view.waits.map(function (w) { return [w.id, w]; }));
    if (!view.resources.length) { replace(body, [el("tr", null, [el("td", "empty", ["No resources defined."])])]); body.firstChild.firstChild.colSpan = 5; return; }
    replace(body, view.resources.map(function (r, i) {
      var holders = byKey.get(r.key) || [], waiters = waiting.get(r.key) || [];
      var holderCell = holders.length ? holders.map(function (l) {
        var lapsed = l.heartbeatAt + l.ttlMs <= serverNow();
        var bits = [l.mode, "fence #" + l.fencingToken, "held " + dur(Math.max(0, Math.round((serverNow() - l.grantedAt) / 1000))), "heartbeat " + ago(l.heartbeatAt)];
        if (lapsed) bits.push("lapsed");
        var holderState = states.get(l.agentId);
        if (holderState === "dark" || holderState === "quiet") bits.push("holder " + stateText(holderState));
        return el("span", "chip" + (lapsed ? " lapsed" : ""), [
          el("strong", "data", [agentLabel(l.agentId)]), " · ", bits.join(" · "),
          lapsed ? null : finishItem(l),
          l.purpose ? el("span", "purpose data", [l.purpose], l.purpose) : null,
        ]);
      }) : [freeItem(r.key, waiters)];
      if (waiters.length) holderCell.push(el("ul", "waiters", waiters.map(waiterItem)));
      var cont = contenders(r.key, holders, grants);
      var contCell = cont.length ? cont.map(function (e) {
        return el("span", "chip", [el("span", "data", [agentLabel(e.agentId)]), " · refused " + ago(e.ts)]);
      }) : [el("span", "muted", ["none"])];
      return el("tr", null, [
        el("td", "num", [el("span", "order", [String(i + 1)])]),
        el("td", "num", [String(r.rank)]),
        el("td", "data mono", [keyText(r.key)], r.description || ""),
        el("td", "holders", holderCell),
        el("td", null, contCell),
      ]);
    }));
  }

  function renderGrid() {
    var head = $("grid-head"), body = $("grid-body");
    var agents = [], seen = new Set(), grants = lastGrants();
    // Without the rows that are only there for waiting agents. The numbers stay those of the list above.
    var columns = view.resources.map(function (r, i) { return { r: r, order: i + 1 }; }).filter(function (c) { return !c.r.waited; });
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
    replace(head, [el("tr", null, [el("th", "agent", ["Agent"])].concat(columns.map(function (c) {
      return el("th", "data mono", [String(c.order) + ". " + keyText(c.r.key)], "rank " + c.r.rank);
    })))]);
    if (!agents.length) {
      var td = el("td", "empty agent", ["No agent holds anything."]); td.colSpan = columns.length + 1;
      replace(body, [el("tr", null, [td])]);
      return;
    }
    var held = new Map();
    view.leases.forEach(function (l) { held.set(l.agentId + "\\u0000" + l.key, l); });
    replace(body, agents.map(function (a) {
      return el("tr", null, [el("td", "agent data", [agentLabel(a)])].concat(columns.map(function (c) {
        var k = a + "\\u0000" + c.r.key, l = held.get(k), bad = refused.get(k);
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
      return keyText(c.prefix) + " @ " + String(c.host) + ": " + String(c.verdict) + (c.error ? " (" + String(c.error) + (c.status ? " " + c.status : "") + ")" : "") +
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
        el("td", "ev mono", [e.event === "agent_dark" ? "agent_inactive" : String(e.event)], e.event === "agent_dark" ? "agent_dark in the API" : ""),
        el("td", "data", [agentLabel(e.agentId)], e.agentId || ""),
        el("td", "data mono", [actorText(e.actor)], actorTitle(e.actor)),
        el("td", "data mono", [keyText(e.key)]),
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
    mayRevoke = false; agentRows = new Map(); selected = new Set(); requested = new Set(); $("revoke-note").textContent = ""; $("revoke-bar").hidden = true;
    clearMetrics("Loading.");
    connect(workspace, token);
  });
  setInterval(function () { if (view) { renderEscalation(); renderResources(); renderAgents(); renderRevoke(); } }, 1000);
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
