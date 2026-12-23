// The picture. Everything on screen is a function of (film time, recording time), so the live page
// and film.mjs draw the same thing. Live, the two clocks run together and the scenes follow the
// events. In the film, `edit()` maps film time to recording time.
//
// What is what, on screen: terminals are the agents' own output. The slab is a visualization of
// ALM's lease records. The red band is staging's own answer. The dashboard is ALM's page with the
// data its live stream sent during the take. Everything before the terminals is an illustration.
"use strict";
const $ = (id) => document.getElementById(id);
const COLOR = { A: "#f0b23e", B: "#58c4d4", none: "#3a414b", bad: "#e8392c" };
const clamp = (x, a = 0, b = 1) => Math.max(a, Math.min(b, x));
const ease = (x) => ((x = clamp(x)), x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2);
const out3 = (x) => 1 - Math.pow(1 - clamp(x), 3);
const lerp = (a, b, k) => a + (b - a) * k;

const LINE = 29;
const take = { events: [] };
const terms = {};
let fed = 0;

function setup(head) {
  Object.assign(take, head, { events: [] });
  for (const who of ["A", "B"]) {
    const t = new Terminal({
      cols: take.cols, rows: take.rows, fontSize: 22, lineHeight: 1, letterSpacing: 0, scrollback: 2000, allowTransparency: true, cursorBlink: false,
      fontFamily: '"JetBrains Mono","Cascadia Mono",Consolas,monospace', cursorInactiveStyle: "none", theme: { background: "#14171c", foreground: "#e9e6df", cursor: "#e9e6df", red: "#ff6a5e", brightRed: "#ff6a5e" },
    });
    t.open($(who).querySelector(".term"));
    terms[who] = t;
    const live = take.agents[who] === "claude-code";
    const src = $(who).querySelector(".src");
    src.classList.toggle("live", live);
    src.lastElementChild.textContent = live ? "LIVE  ·  Claude Code session" : "Scripted stand-in";
  }
}

// ---- facts from the recording ----
const first = (type, test = () => true, after = -1) => take.events.find((e) => e[1] === type && e[0] >= after && test(e[2]));
const at = (e) => (e ? e[0] : Infinity);
function facts() {
  const led = (event, who) => first("ledger", (l) => l.event === event && l.who === who);
  const refused = first("state", (s) => s.writes.some((w) => !w.accepted));
  const g = led("claim_granted", "A"), h = led("claim_granted", "B");
  const bad = refused && refused[2].writes.find((w) => !w.accepted);
  return {
    grantA: g ? g[2].ts : Infinity, tokenA: g && g[2].token,
    grantB: h ? h[2].ts : Infinity, tokenB: h && h[2].token,
    asksB: at(led("claim_denied", "B")), releaseB: led("release", "B") ? led("release", "B")[2].ts : Infinity,
    taskA: at(first("cue", (c) => c === "task-A")), taskB: at(first("cue", (c) => c === "task-B")),
    freeze: at(first("cue", (c) => c === "freeze")), wake: at(first("cue", (c) => c === "wake")),
    refused: bad ? bad.ts : Infinity, bad, end: at(first("cue", (c) => c === "end")),
  };
}
function stateAt(r) {
  let s = null;
  for (const e of take.events) {
    if (e[0] > r) break;
    if (e[1] === "state") s = e[2];
  }
  return s;
}

// ---- film time to recording time ----
const PITCH = 45; // the spoken opening, word for word (README.md). "Watch what happens." ends it
function edit() {
  const f = facts();
  const cuts = [
    [0, 34.6, 0, 0, "open"],
    [34.6, PITCH, 0, f.asksB + 700, "proof"],
    [PITCH, 51, f.asksB + 700, f.freeze, "staging"],
    [51, 60.5, f.freeze, f.grantB - 200, "staging"],
    [60.5, 66.5, f.grantB - 200, f.wake, "staging"],
    [66.5, 69.5, f.wake, f.refused, "conflict"],
    [69.5, 80, f.refused, f.releaseB - 200, "conflict"],
    [80, 91, f.releaseB - 200, f.releaseB - 200, "evidence"],
    [91, 98, f.releaseB - 200, f.releaseB - 200, "close"],
  ];
  return cuts.map(([v0, v1, r0, r1, scene]) => ({ v0, v1, r0, r1, scene }));
}

// ---- layout ----
const S = 1856;
const SCENES = {
  //         terminals: top, height   slab: top, height   dimming of B, slab content height, refused band
  setup: { ty: 76, th: 880, sy: 1100, sh: 600 },
  proof: { ty: 76, th: 700, sy: 796, sh: 220 },
  staging: { ty: 76, th: 340, sy: 436, sh: 580 },
  conflict: { ty: 76, th: 372, sy: 468, sh: 548 },
};
const box = (el, x, y, w, h) => {
  el.style.left = x + "px"; el.style.top = y + "px"; el.style.width = w + "px"; el.style.height = h + "px";
};

/** Terminal output ends above Claude Code's input box: the box, tips and status line are chrome. */
function contentEnd(t) {
  const b = t.buffer.active;
  const text = (y) => (b.getLine(b.baseY + y) ? b.getLine(b.baseY + y).translateToString(true) : "");
  let end = t.rows;
  const rules = [];
  for (let y = t.rows - 1; y >= 0 && rules.length < 2; y--) if (/^\s*[╭╰]?─{20,}/.test(text(y))) rules.push(y);
  if (rules.length === 2 && rules[0] - rules[1] < 8) end = rules[1];
  while (end > 1 && !text(end - 1).trim()) end--;
  return end;
}

function drawAgents(L, r, f, scene) {
  const caption = {
    A: r < f.taskA ? "Ready" : r < f.grantA ? "Starting its deployment" : r < f.freeze ? "Owns staging" : r < f.wake ? (r < f.grantB ? "Stalled mid-deployment" : `Stalled. Believes it still owns staging`) : r < f.refused ? `Still operating with #${f.tokenA}` : `Stopped at staging. Its #${f.tokenA} is stale`,
    B: r < f.taskB ? "Ready" : r < f.asksB ? "Starting its deployment" : r < f.grantB ? "Waiting to take ownership" : r < f.releaseB ? `Current owner: #${f.tokenB}` : "Finished, released staging",
  };
  ["A", "B"].forEach((who, i) => {
    const el = $(who);
    box(el, 32 + i * 944, L.ty, 912, L.th);
    el.querySelector("footer").textContent = caption[who];
    const t = terms[who];
    const viewH = L.th - 66 - 74 - 6;
    // Whole lines only, and the newest ones: the window crops the terminal, it never shrinks it.
    const lines = Math.floor(viewH / LINE);
    const end = scene === "setup" ? t.rows : contentEnd(t);
    const cell = el.querySelector(".xterm-screen").offsetHeight / t.rows || LINE;
    el.querySelector(".view").style.bottom = 74 + (viewH - lines * cell) + "px";
    el.querySelector(".term").style.top = -Math.max(0, end - lines) * cell + "px";
  });
  $("B").style.opacity = 1 - 0.4 * L.conflict;
}

function drawSlab(L, v, r, f, wipe) {
  const s = stateAt(r);
  const el = $("slab");
  box(el, 32, L.sy, S, L.sh);
  const owner = r >= f.grantB && r < f.releaseB ? "B" : s ? s.owner : null;
  const token = owner === "B" ? f.tokenB : owner ? s.token : null;
  $("f0").style.background = r >= f.grantB && wipe < 1 ? COLOR.A : COLOR[owner || "none"];
  $("f1").style.background = COLOR.B;
  $("f1").style.clipPath = `inset(0 0 0 ${owner === "B" ? 100 - 100 * wipe : 100}%)`;
  // During a refusal the owner stays on top and the band takes the rest.
  const H = lerp(L.sh, L.sh * 0.34, L.band);
  const q = (c) => el.querySelector(c).style;
  const pad = 44;
  const put = (c, x, y, size) => { q(c).left = x + "px"; q(c).top = y + "px"; q(c).fontSize = size + "px"; };
  const big = clamp((H - 230) / 300);
  put(".what", pad, lerp(24, 40, big), lerp(34, 54, big));
  put(".own", pad - 4, lerp(H * 0.36, 112, big), lerp(H * 0.42, 188, big));
  put(".say", pad, 330, 46); q(".say").opacity = big;
  put(".parts", pad, 420, 32); q(".parts").opacity = big; q(".parts").gap = "44px";
  const ts = lerp(H * 0.82, 400, big);
  el.querySelector(".tok").style.cssText += `;left:auto;right:${pad}px;top:${(H - ts) / 2 - lerp(8, 22, big)}px;font-size:${ts}px`;
  el.querySelector(".txt").style.color = owner ? "#0c0e11" : "#f3f1ec";
  el.querySelector(".own").textContent = owner ? `Agent ${owner}` : "No owner";
  el.querySelector(".tok").textContent = owner ? `#${token}` : "";
  const left = s && s.expiresAt ? Math.max(0, s.expiresAt - r) : 0;
  const stalled = r >= f.freeze && r < f.grantB;
  el.querySelector(".say").textContent = !owner ? "" : stalled ? `No heartbeat. Lease ends in ${Math.ceil(left / 1000)} s` : owner === "B" ? `Lease granted after #${f.tokenA} expired` : "Current owner. Heartbeat received";
  const parts = el.querySelector(".parts");
  const text = s ? Object.entries(s.components).map(([k, c]) => `${k}: ${c === "none" ? "empty" : c}`) : [];
  if (parts.dataset.t !== text.join()) {
    parts.dataset.t = text.join();
    parts.replaceChildren(...text.map((t) => Object.assign(document.createElement("span"), { textContent: t })));
  }
  const bar = $("lease");
  bar.style.height = lerp(12, 30, big) * (1 - L.band) + "px";
  bar.firstElementChild.style.width = owner ? clamp(left / take.ttlMs) * 100 + "%" : "0";
  // The band
  const band = $("refused");
  band.style.height = L.sh * 0.66 + "px";
  band.style.transform = `translateY(${(1 - L.slam) * 100}%)`;
  band.style.visibility = L.slam > 0 ? "visible" : "hidden";
  if (f.bad) band.lastElementChild.textContent = `STALE TOKEN #${f.bad.token}`;
  const jolt = L.slam >= 1 ? 9 * Math.exp(-(v - L.hit) * 7) * Math.cos((v - L.hit) * 55) : 0;
  el.style.transform = `translateY(${jolt}px)`;
  $("slabtag").style.top = L.sy + L.sh + 22 + "px";
  $("slabtag").textContent = L.slam > 0 ? "Red band: the answer staging gave Agent A (HTTP 409).  Above it: visualization of ALM's lease records" : "Visualization, driven by ALM's lease records";
}

// ---- ALM's dashboard, as captured ----
const DASH_SCALE = 1.856;
let dash = null;
function loadDashboard(d) {
  dash = { ready: false };
  const frame = $("evidence").querySelector("iframe");
  // The page runs unchanged. Its clock stands still at the capture, and its socket replays what ALM sent.
  const stub = `<script>(function(){var at=${take.startedAt + d.at};Date.now=function(){return at};history.replaceState=function(){};var F=${JSON.stringify(d.frames).replace(/</g, "\\u003c")};
    window.WebSocket=function(){var w=this;w.close=function(){};setTimeout(function(){w.onopen&&w.onopen();F.forEach(function(x){w.onmessage({data:x})});parent.postMessage("dash","*")},0)};
    window.fetch=function(){return Promise.reject(new Error("a recording"))};})()<\/script>`;
  const ready = new Promise((resolve, reject) => {
    addEventListener("message", (m) => m.data === "dash" && resolve());
    setTimeout(() => reject(new Error("the captured dashboard did not render")), 10000);
  });
  frame.onload = () => {
    const doc = frame.contentDocument;
    doc.getElementById("workspace").value = "stage";
    doc.getElementById("token").value = "";
    doc.getElementById("connect").requestSubmit();
  };
  frame.srcdoc = d.html.replace("<head>", "<head>" + stub);
  return ready.then(() => {
    const doc = frame.contentDocument;
    const row = doc.querySelector("#refusals tr").getBoundingClientRect();
    const section = doc.getElementById("refusals").closest("section").getBoundingClientRect();
    dash = { ready: true, row, section, cells: [...doc.querySelectorAll("#refusals tr:first-child td")].map((c) => c.innerText.trim()) };
  });
}
function drawEvidence(t) {
  if (!dash || !dash.ready) return;
  const k = DASH_SCALE;
  const pan = ease((t - 1.6) / 1.6);
  const y = lerp(0, dash.section.top * k - 24, pan);
  $("evidence").style.height = lerp(960, (dash.row.bottom - dash.section.top) * k + 60, pan) + "px";
  $("evidence").querySelector("iframe").style.top = -y + "px";
  const on = out3((t - 3.6) / 0.4);
  const ring = $("ring");
  box(ring, dash.row.left * k - 8, dash.row.top * k - y - 8, dash.row.width * k + 16, dash.row.height * k + 16);
  ring.style.opacity = on;
  // In large type, the words of the row itself.
  const [, who, , why, found] = dash.cells;
  $("evtag").style.opacity = on;
  $("evtag").style.top = 88 + (dash.row.bottom - dash.section.top) * k + 60 + 84 + "px";
  $("evtag").replaceChildren(
    ...[`${who.replace(/\s*\(.*/s, "")}, ${why} ${found.match(/#\d+/)}.`, `${found.replace(/^fence #\d+: i/, "I").split("\n")[0]}. ${dash.cells[6].replace(/\s+/g, " ")}.`].map((x) => Object.assign(document.createElement("div"), { textContent: x })),
    Object.assign(document.createElement("small"), { textContent: "ALM's dashboard, with the data it streamed during this run. \"Verified\" is about the token: ALM did not see the write itself." }),
  );
}

// ---- the opening: an illustration ----
const cx = document.querySelector("#open canvas").getContext("2d");
const rand = (i) => { const x = Math.sin(i * 127.1 + 11.7) * 43758.5453; return x - Math.floor(x); };
const FIELDS = ["Software", "Infrastructure", "Data", "Business operations"];
const FLEET = Array.from({ length: 96 }, (_, i) => {
  const col = i % 4, row = Math.floor(i / 4);
  return { col, x: 150 + col * 425 + (row % 6) * 58, y: 590 + Math.floor(row / 6) * 74, on: 0.5 + 6 * Math.pow(rand(i), 0.7), aim: Math.floor(rand(i + 500) * 4) };
});
const LINES = [
  [0.2, 7.9, "AI agents are moving beyond assistants."],
  [8.1, 13.2, "The more agents you run, the more likely they are to collide."],
  [13.5, 16.6, "Two agents. One resource."],
  [16.8, 18.6, "One can lose ownership."],
  [18.8, 20.1, "Another can take over."],
  [20.3, 23.0, "The first carries on, unaware."],
  [23.3, 26.1, "That’s a reliability problem."],
  [26.5, 34.6, "Agent Lock Manager"],
];
function pill(x, y, w, h, c, a = 1) {
  cx.globalAlpha = a; cx.fillStyle = c; cx.beginPath(); cx.roundRect(x - w / 2, y - h / 2, w, h, Math.min(w, h) * 0.28); cx.fill(); cx.globalAlpha = 1;
}
function label(t, x, y, size, c, align = "center", a = 1) {
  cx.globalAlpha = a; cx.fillStyle = c; cx.font = `800 ${size}px Inter,"Segoe UI",sans-serif`; cx.textAlign = align; cx.textBaseline = "middle"; cx.fillText(t, x, y); cx.globalAlpha = 1;
}
function wire(x0, y0, x1, y1, c, w, a, p = 1) {
  cx.globalAlpha = a; cx.strokeStyle = c; cx.lineWidth = w; cx.beginPath(); cx.moveTo(x0, y0); cx.lineTo(lerp(x0, x1, p), lerp(y0, y1, p)); cx.stroke(); cx.globalAlpha = 1;
}
function drawOpen(t) {
  cx.clearRect(0, 0, 1920, 1080);
  const l = LINES.find((x) => t >= x[0] && t < x[1]);
  const el = $("l0");
  el.textContent = l ? l[2] : "";
  if (l) {
    const k = out3((t - l[0]) / 0.45), g = clamp((l[1] - t) / 0.2);
    el.style.opacity = Math.min(k, l[1] === 34.6 ? 1 : g);
    el.style.top = 120 + (1 - k) * 26 + "px";
    el.style.fontSize = l[2] === "Agent Lock Manager" ? "168px" : l[2].length > 50 ? "92px" : "112px";
  }
  if (t < 13.4) {
    // a fleet, field by field, then what it reaches for
    const gone = clamp((13.4 - t) / 0.3), reach = ease((t - 8) / 1.4);
    const goals = [420, 780, 1140, 1500].map((x) => [x, 520]);
    const names = ["Staging", "Main database", "Release pipeline", "Billing"];
    FLEET.forEach((n, i) => {
      const k = out3((t - n.on) / 0.4) * gone;
      if (!k) return;
      const y = n.y + 60 * reach;
      const [gx, gy] = goals[n.aim];
      const mine = i % 3 === 0;
      if (reach > 0 && mine) wire(n.x, y, gx, gy, COLOR.bad, 2.5, 0.75 * gone * reach, ease((t - 8.2 - rand(i + 9) * 2.2) / 0.7));
      const hit = mine && t > 9.2 + rand(i + 9) * 2.2;
      pill(n.x, y, 40 * k, 40 * k, hit ? COLOR.bad : i % 2 ? COLOR.B : COLOR.A, gone);
    });
    FIELDS.forEach((n, i) => label(n, 130 + i * 425, 528, 32, "#f3f1ec", "left", out3((t - 3 - i * 0.55) / 0.5) * (1 - reach) * gone));
    if (reach > 0) names.forEach((n, i) => { pill(goals[i][0], goals[i][1], 330, 86, "#f3f1ec", reach * gone); label(n, goals[i][0], goals[i][1] + 2, 34, "#0c0e11", "center", reach * gone); });
  } else if (t < 26.3) {
    // two agents, one resource: the whole problem in one picture
    const inn = out3((t - 13.4) / 0.6), gone = clamp((26.3 - t) / 0.3), a = inn * gone;
    const X = [330, 1590], Y = 760, own = ease((t - 18.8) / 0.6), lost = ease((t - 16.8) / 0.6);
    wire(X[0] + 130, Y, 700, Y, COLOR.A, 16, a * (1 - lost), 1);
    wire(X[1] - 130, Y, 1220, Y, COLOR.B, 16, a * own, own);
    if (t > 20.3) {
      const p = ((t - 20.3) % 0.9) / 0.9;
      for (let i = 0; i < 4; i++) { const q = (i + p) / 4; pill(lerp(X[0] + 140, 690, q), Y, 40, 12, COLOR.A, a); }
    }
    pill(960, Y, 520, 250, "#3a414b", a);
    pill(960, Y, 520, 250, COLOR.A, a * (1 - lost));
    pill(960, Y, 520, 250, COLOR.B, a * own);
    label("Staging", 960, Y - 34, 74, lost > 0.5 && own < 0.5 ? "#f3f1ec" : "#0c0e11", "center", a);
    label(own > 0.5 ? "owned by B" : lost > 0.5 ? "no owner" : "owned by A", 960, Y + 46, 40, lost > 0.5 && own < 0.5 ? "#f3f1ec" : "#0c0e11", "center", a);
    [["A", COLOR.A], ["B", COLOR.B]].forEach(([n, c], i) => { pill(X[i], Y, 220, 220, c, a); label(n, X[i], Y + 6, 130, "#0c0e11", "center", a); });
    if (t > 20.3) label("“I own staging.”", X[0], Y + 170, 44, COLOR.A, "center", out3((t - 20.5) / 0.4) * gone);
  } else {
    const k = [27.4, 29.4, 31.4].map((x) => out3((t - x) / 0.5));
    ["Manages ownership of shared resources", "Hands over when an owner goes silent", "Lets a resource refuse a former owner"].forEach((s, i) => {
      pill(136, 560 + i * 120, 30, 30, [COLOR.A, COLOR.B, COLOR.bad][i], k[i]);
      label(s, 186, 562 + i * 120, 62, "#f3f1ec", "left", k[i]);
    });
  }
}

// ---- one frame ----
function draw(v, r, scene, since, prev, speed) {
  const f = facts();
  const stage = scene in SCENES;
  const from = SCENES[prev] ? prev : scene;
  $("open").hidden = scene !== "open";
  $("close").hidden = scene !== "close";
  $("evidence").hidden = $("evtag").hidden = scene !== "evidence";
  for (const id of ["A", "B", "slab", "slabtag"]) $(id).hidden = !stage;
  $("bar").hidden = scene === "open" || scene === "close";
  $("clock").textContent = scene === "evidence" ? "" : `run ${(Math.max(0, r) / 1000).toFixed(1).padStart(4, "0")} s${speed && Math.abs(speed - 1) > 0.15 ? `  shown at ${speed.toFixed(1)}×` : ""}`;
  if (scene === "open") drawOpen(v);
  if (scene === "evidence") drawEvidence(v - since);
  if (scene === "close") {
    const k = out3((v - since) / 0.7);
    $("close").firstElementChild.style.opacity = k;
    $("close").lastElementChild.style.opacity = out3((v - since - 1.6) / 0.7);
  }
  if (!stage) return;
  const k = ease((v - since) / 0.9);
  const L = {};
  for (const p of ["ty", "th", "sy", "sh"]) L[p] = lerp(SCENES[from][p], SCENES[scene][p], k);
  L.conflict = scene === "conflict" ? k : 0;
  L.hit = draw.hit ?? Infinity; // film time of the refusal
  if (r >= f.refused && draw.hit === undefined) L.hit = draw.hit = v;
  L.band = ease((v - L.hit + 0.12) / 0.25);
  L.slam = Math.pow(clamp((v - L.hit) / 0.16), 2);
  if (r >= f.grantB && draw.took === undefined) draw.took = v;
  drawAgents(L, r, f, scene);
  drawSlab(L, v, r, f, draw.took === undefined ? 1 : ease((v - draw.took) / 0.7));
}

/** Writes the terminal output up to `r`, and resolves when the terminals have taken it in. */
function feed(r) {
  const waits = [];
  for (; fed < take.events.length && take.events[fed][0] <= r; fed++) {
    const [, type, p] = take.events[fed];
    if (type === "pty") waits.push(new Promise((ok) => terms[p.who].write(p.data, ok)));
  }
  return Promise.all(waits);
}

// ---- the film: film.mjs calls these ----
window.film = {
  async load(t) {
    setup(t);
    take.events = t.events;
    this.cuts = edit();
    draw.hit = this.cuts[6].v0;
    draw.took = this.cuts[4].v0 + (0.2 * (this.cuts[4].v1 - this.cuts[4].v0) * 1000) / (this.cuts[4].r1 - this.cuts[4].r0);
    await document.fonts.ready;
    if (t.dashboard) await loadDashboard(t.dashboard);
    return this.cuts.at(-1).v1;
  },
  async frame(v) {
    const i = Math.max(0, this.cuts.findIndex((c) => v < c.v1));
    const c = this.cuts[i];
    const r = lerp(c.r0, c.r1, (v - c.v0) / (c.v1 - c.v0));
    let j = i;
    while (j > 0 && this.cuts[j - 1].scene === c.scene) j--;
    await feed(r);
    draw(v, r, c.scene, this.cuts[j].v0, j ? this.cuts[j - 1].scene : c.scene, (c.r1 - c.r0) / 1000 / (c.v1 - c.v0));
    await new Promise((ok) => requestAnimationFrame(() => requestAnimationFrame(ok)));
  },
};

// ---- live ----
const key = new URLSearchParams(location.search).get("key");
if (key) {
  const post = (path, body) => fetch(`${path}${path.includes("?") ? "&" : "?"}key=${key}`, { method: "POST", body });
  const fit = () => ($("film").style.transform = `scale(${Math.min(innerWidth / 1920, innerHeight / 1080)})`);
  addEventListener("resize", fit);
  fit();
  $("start").hidden = $("note").hidden = false;
  $("note").textContent = "Click a terminal to type in it. If it asks about trust, press the down arrow, then Enter. Start when both agents show an empty prompt.";
  let t0 = 0, scene = "setup", prev = "setup", since = 0;
  $("start").onclick = () => post("/start");
  const src = new EventSource(`/events?key=${key}`);
  src.onmessage = (m) => {
    const e = JSON.parse(m.data);
    if (!Array.isArray(e)) {
      if (terms.A) return location.reload(); // the stage was restarted
      setup(e);
      for (const who of ["A", "B"]) terms[who].onData((d) => t0 || post(`/type?who=${who}`, d));
      return;
    }
    take.events.push(e);
    if (e[1] === "cue" && e[2] === "start") {
      t0 = performance.now();
      $("start").hidden = $("note").hidden = true;
    }
    if (e[1] === "saved") {
      $("note").hidden = false;
      $("note").textContent = `Take saved: ${e[2]}`;
      src.close();
    }
  };
  const asking = () => ["A", "B"].some((who) => /trust this folder/i.test(Array.from({ length: take.rows }, (_, y) => terms[who].buffer.active.getLine(terms[who].buffer.active.baseY + y)?.translateToString(true) ?? "").join("\n")));
  const tick = () => {
    if (terms.A) {
      // Starting now would answer that question, and the default answer ends the agent.
      if (!t0) $("start").disabled = asking();
      const now = performance.now(), r = t0 ? now - t0 : 0, f = facts();
      feed(Infinity);
      const next = !t0 ? "setup" : r < f.asksB + 700 ? "proof" : r < f.wake ? "staging" : "conflict";
      if (next !== scene) [prev, scene, since] = [scene, next, now / 1000];
      draw(now / 1000, r, scene, since, prev, 1);
    }
    requestAnimationFrame(tick);
  };
  tick();
}
