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

// ---- the score: the narration sets the pace ----
/** Each line's length in seconds, by id. The picture waits for the voice, whoever reads it. */
let voice = {};
let T = {}; // when things happen, in film time
/** When a phrase of a line is said, estimated from its place in the text. */
const said = (id, phrase) => {
  const l = voice[id], i = phrase ? l.text.indexOf(phrase) : 0;
  if (i < 0) throw new Error(`"${phrase}" is not in ${id}`);
  return l.at + (l.seconds * i) / l.text.length;
};
function score(lines) {
  voice = Object.fromEntries(lines.map((l) => [l.id.slice(0, 2), { ...l }]));
  let t = 0;
  const say = (n, pause) => ((voice[n].at = t + pause), (t = voice[n].at + voice[n].seconds));
  say("01", 0.8); say("02", 0.5);
  T.risk = t + 0.3; say("03", 0.6); say("04", 0.5);
  T.name = t + 0.5; say("05", 0.9);
  T.proof = t + 0.4; say("06", 1.8);
  T.staging = said("06", "with token");
  T.freeze = t + 0.7; say("07", 0.8); say("08", 2.2);
  T.expiry = t; say("09", 0.7);
  T.wake = t + 0.3; say("10", 0.6);
  T.refused = t + 0.5; say("11", 0.5 + SILENCE);
  T.evidence = t + 0.7; say("12", 1.2); say("13", 0.6);
  T.close = t + 0.6; say("14", 1.1);
  T.invite = t + 0.5; // the invitation, once the voice has finished
  T.end = T.invite + 8;
}
const SILENCE = 2.4; // nobody speaks over the refusal

// ---- film time to recording time ----
function edit() {
  const f = facts();
  const held = f.releaseB - 200;
  const cuts = [
    [0, T.proof, 0, 0, "open"],
    [T.proof, T.staging, Math.max(0, f.grantA - 5000), f.asksB + 700, "proof"],
    [T.staging, T.freeze, f.asksB + 700, f.freeze, "staging"],
    [T.freeze, T.expiry, f.freeze, f.grantB, "staging"],
    [T.expiry, T.wake, f.grantB, f.wake, "staging"],
    [T.wake, T.refused, f.wake, f.refused, "conflict"],
    [T.refused, T.evidence, f.refused, held, "conflict"],
    [T.evidence, T.close, held, held, "evidence"],
    [T.close, T.end, held, held, "close"],
  ];
  return cuts.map(([v0, v1, r0, r1, scene]) => ({ v0, v1, r0, r1, scene }));
}

// ---- layout ----
const S = 1856;
const SCENES = {
  // terminals: top, height; slab: top, height. From y = 950 down, the picture belongs to the captions.
  setup: { ty: 76, th: 880, sy: 1100, sh: 600 },
  proof: { ty: 76, th: 606, sy: 698, sh: 196 },
  staging: { ty: 76, th: 374, sy: 464, sh: 430 },
  conflict: { ty: 76, th: 374, sy: 464, sh: 430 },
};
const box = (el, x, y, w, h) => {
  el.style.left = x + "px"; el.style.top = y + "px"; el.style.width = w + "px"; el.style.height = h + "px";
};

/**
 * The rows worth showing, as [first, end). Claude Code's banner, input box, tips and status line are
 * chrome (and the banner names the account's plan), so its conversation is all that is left. Before
 * it has a task there is only the empty input box.
 */
function content(who, brief, lines) {
  const t = terms[who], b = t.buffer.active;
  const text = (y) => (b.getLine(b.baseY + y) ? b.getLine(b.baseY + y).translateToString(true) : "");
  let first = 0, end = t.rows;
  const rules = [];
  for (let y = t.rows - 1; y >= 0 && rules.length < 2; y--) if (/^\s*[╭╰]?─{20,}/.test(text(y))) rules.push(y);
  const boxed = rules.length === 2 && rules[0] - rules[1] < 8;
  if (take.agents[who] === "claude-code") {
    let task = 0;
    while (task < t.rows && !/^\s*[>❯]\s*You are Agent/.test(text(task))) task++;
    const typing = boxed && task > rules[1];
    if (typing || task === t.rows) {
      if (boxed) return [rules[1], rules[0] + 1];
    } else first = task;
    // In the small panels the task has been read, so its work comes first, and at the end its own report.
    if (brief && first === task) {
      const dots = [];
      for (let y = task; y < t.rows; y++) if (/^\s*●/.test(text(y))) dots.push(y);
      const done = Array.from({ length: t.rows - task }, (_, i) => text(task + i)).some((l) => /^\s*✻ \S+ for \d/.test(l));
      while (first < t.rows - 1 && text(first).trim()) first++;
      first++;
      if (done && dots.length) return [dots.at(-1), Math.min(dots.at(-1) + lines, boxed ? rules[1] : t.rows)];
    }
  }
  if (boxed) end = rules[1];
  while (end > first + 1 && !text(end - 1).trim()) end--;
  return [first, end];
}

function drawAgents(L, r, f, scene) {
  const caption = {
    A: r < f.taskA ? "Ready" : r < f.grantA ? "Starting its deployment" : r < f.freeze ? "Owns staging" : r < f.wake ? (r < f.grantB ? "Stalled mid-deployment" : `Stalled. Believes it still owns staging`) : r < f.refused ? `Still operating with #${f.tokenA}` : `Stopped at staging. Its #${f.tokenA} is stale`,
    B: r < f.taskB ? "Ready" : r < f.asksB ? "Starting its deployment" : r < f.grantB ? "Waiting to take ownership" : r < f.releaseB ? `Current owner: #${f.tokenB}` : "Finished, released staging",
  };
  ["A", "B"].forEach((who, i) => {
    const el = $(who);
    // The agent the story is about gets the wider panel and larger type. The other one is cropped, not shrunk.
    const w = 912 + (i ? -268 : 268) * L.focus;
    const zoom = Math.max(1, (w - 48) / (912 - 48));
    box(el, i ? 1888 - w : 32, L.ty, w, L.th);
    el.querySelector("footer").textContent = caption[who];
    const t = terms[who];
    const viewH = L.th - 66 - 74 - 6;
    const cell = (el.querySelector(".xterm-screen").offsetHeight / t.rows || LINE) * zoom;
    // Whole lines only, and the newest ones: the window crops the terminal, it never shrinks it.
    const lines = Math.floor(viewH / cell);
    const [first, end] = scene === "setup" ? [0, t.rows] : content(who, scene !== "proof", lines);
    el.querySelector(".view").style.bottom = 74 + (viewH - lines * cell) + "px";
    el.querySelector(".term").style.clipPath = `inset(0 0 ${Math.max(0, t.rows - end) * LINE}px 0)`; // nothing below the content either
    el.querySelector(".term").style.top = -Math.max(first, end - lines) * cell + "px";
    el.querySelector(".term").style.transform = zoom > 1 ? `scale(${zoom})` : "";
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
  const big = clamp((H - 210) / 200), u = H / 540;
  put(".what", pad, lerp(H * 0.13, 40 * u, big), lerp(H * 0.2, 54 * u, big));
  put(".own", pad - 4, lerp(H * 0.41, 112 * u, big), lerp(H * 0.41, 188 * u, big));
  // The small lines are gone before the shrinking name reaches them.
  const clear = Math.max(0, 1 - L.band * 8);
  put(".say", pad, 322 * u, 44); q(".say").opacity = big * clear;
  put(".parts", pad, 420 * u, 34); q(".parts").opacity = big * clear; q(".parts").gap = "44px";
  const ts = lerp(H * 0.82, 420 * u, big);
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
  bar.style.height = lerp(12, 26, big) * (1 - L.band) + "px";
  bar.firstElementChild.style.width = owner ? clamp(left / take.ttlMs) * 100 + "%" : "0";
  // The band
  const band = $("refused");
  band.style.height = L.sh * 0.66 + "px";
  band.style.transform = `translateY(${(1 - L.slam) * 100}%)`;
  band.style.visibility = L.slam > 0 ? "visible" : "hidden";
  if (f.bad) band.lastElementChild.textContent = `STALE TOKEN #${f.bad.token}`;
  const jolt = L.slam >= 1 ? 9 * Math.exp(-(v - L.hit) * 7) * Math.cos((v - L.hit) * 55) : 0;
  el.style.transform = `translateY(${jolt}px)`;
  $("slabtag").style.top = L.sy + L.sh + 16 + "px";
  $("slabtag").textContent = L.slam > 0 ? "Red band: the answer staging gave Agent A (HTTP 409).  Above it: visualization of ALM's lease records" : "Visualization, driven by ALM's lease records";
}

// ---- ALM's dashboard, as captured ----
const DASH_W = 880; // narrow enough that the whole row fits the picture, in large type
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
    const row = doc.querySelector("#refusals tr");
    const rect = (e) => e.getBoundingClientRect();
    const words = (cell) => {
      const range = doc.createRange();
      range.selectNodeContents(cell);
      return rect(range);
    };
    dash = { ready: true, row: rect(row), head: rect(row.closest("table").tHead), cells: [...row.children].map(words) };
  });
}
/** Where the narration is, as columns of the dashboard's own row. */
function pointers() {
  return [
    [said("12", "the resource"), 2],
    [said("12", "the requesting"), 1],
    [said("12", "the stale"), 3],
    [said("12", "the reason"), 4],
    [said("13"), 5],
    [said("13", "ALM"), 6],
  ];
}
function drawEvidence(v) {
  if (!dash || !dash.ready) return;
  const { row, head, cells } = dash;
  const W = 1856, H = 800, far = 1.3, near = W / DASH_W;
  // From the whole page straight into the row. The zoom keeps the row's line steady, so nothing slides sideways.
  const zoom = ease((v - T.evidence - 1) / 1.8);
  const k = far * Math.pow(near / far, zoom);
  const x = (W - DASH_W * k) / 2;
  const middle = (head.top + row.bottom) / 2;
  const y = lerp(0, H / 2 - middle * k, zoom);
  const el = $("evidence");
  box(el, 32, 76, W, H);
  const frame = el.querySelector("iframe").style;
  frame.transform = `scale(${k})`;
  frame.left = x + "px";
  frame.top = y + "px";
  // The spotlight: everything but the row and its headings goes dark.
  const dark = ease((v - T.evidence - 1.8) / 1);
  const top = head.top * k + y - 8, bottom = row.bottom * k + y + 8;
  box($("above"), 0, 0, W, Math.max(0, top));
  box($("below"), 0, bottom, W, Math.max(0, H - bottom));
  $("above").style.opacity = $("below").style.opacity = 0.86 * dark;
  // One pill follows the voice along the row: Agent A's color for what it tried, teal for who stopped it.
  const steps = pointers();
  let i = steps.length - 1;
  while (i > 0 && v < steps[i][0]) i--;
  const m = ease((v - steps[i][0] + 0.1) / 0.45);
  const to = cells[steps[i][1]], from = i ? cells[steps[i - 1][1]] : to;
  const edge = (side) => lerp(from[side], to[side], m) * k;
  const padX = 20, padY = 12;
  const pill = $("pill");
  box(pill, x + edge("left") - padX, y + edge("top") - padY, edge("right") - edge("left") + 2 * padX, edge("bottom") - edge("top") + 2 * padY);
  pill.style.background = i >= 4 ? COLOR.B : COLOR.A;
  pill.style.opacity = 0.3 * out3((v - steps[0][0] + 0.1) / 0.35);
  const verified = v > said("13", "ALM");
  $("evtag").textContent = verified ? "“Verified” is about the token: ALM’s records confirm it was no longer valid. ALM did not see the write itself." : "ALM’s own dashboard, with the data it streamed during this run";
}

// ---- the opening: an illustration ----
const cx = document.querySelector("#open canvas").getContext("2d");
const rand = (i) => { const x = Math.sin(i * 127.1 + 11.7) * 43758.5453; return x - Math.floor(x); };
const FIELDS = ["Software", "Infrastructure", "Data", "Business operations"];
const FLEET = Array.from({ length: 96 }, (_, i) => {
  const col = i % 4, row = Math.floor(i / 4);
  return { col, x: 150 + col * 425 + (row % 6) * 58, y: 590 + Math.floor(row / 6) * 74, on: Math.pow(rand(i), 0.7), aim: Math.floor(rand(i + 500) * 4) };
});
function pill(x, y, w, h, c, a = 1) {
  cx.globalAlpha = a; cx.fillStyle = c; cx.beginPath(); cx.roundRect(x - w / 2, y - h / 2, w, h, Math.min(w, h) * 0.28); cx.fill(); cx.globalAlpha = 1;
}
function label(t, x, y, size, c, align = "center", a = 1) {
  cx.globalAlpha = a; cx.fillStyle = c; cx.font = `800 ${size}px Inter,"Segoe UI",sans-serif`; cx.textAlign = align; cx.textBaseline = "middle"; cx.fillText(t, x, y); cx.globalAlpha = 1;
}
function wire(x0, y0, x1, y1, c, w, a, p = 1) {
  cx.globalAlpha = a; cx.strokeStyle = c; cx.lineWidth = w; cx.beginPath(); cx.moveTo(x0, y0); cx.lineTo(lerp(x0, x1, p), lerp(y0, y1, p)); cx.stroke(); cx.globalAlpha = 1;
}
/** Short titles that name the picture. The voice does the explaining. */
const titles = () => [
  [0.2, voice["02"].at - 0.1, "From assistants to fleets"],
  [voice["02"].at, T.risk, "Shared resources, no coordination"],
  [T.risk + 0.1, T.name, "Two agents, one resource"],
  [T.name + 0.1, Infinity, "Agent Lock Manager"],
];
function drawOpen(t) {
  cx.clearRect(0, 0, 1920, 1080);
  const l = titles().find((x) => t >= x[0] && t < x[1]);
  const el = $("l0");
  el.textContent = l ? l[2] : "";
  if (l) {
    const k = out3((t - l[0]) / 0.45);
    el.style.opacity = Math.min(k, clamp((l[1] - t) / 0.2));
    el.style.top = 120 + (1 - k) * 26 + "px";
    el.style.fontSize = l[1] === Infinity ? "168px" : "104px";
  }
  if (t < T.risk) {
    // a fleet, field by field as the voice names them, then what it reaches for
    const share = said("02", "share the same");
    const gone = clamp((T.risk - t) / 0.3), reach = ease((t - share + 0.6) / 1.2);
    const goals = [420, 780, 1140, 1500].map((x) => [x, 440]);
    const names = ["Staging", "Main database", "Release pipeline", "Billing"];
    FLEET.forEach((n, i) => {
      const k = out3((t - 0.6 - n.on * voice["01"].seconds * 0.8) / 0.4) * gone;
      if (!k) return;
      const y = n.y + 60 * reach;
      const [gx, gy] = goals[n.aim];
      const mine = i % 3 === 0, go = share + rand(i + 9) * 2.4;
      if (mine) wire(n.x, y, gx, gy, COLOR.bad, 2.5, 0.75 * gone * reach, ease((t - go) / 0.7));
      pill(n.x, y, 40 * k, 40 * k, mine && t > go + 0.6 ? COLOR.bad : i % 2 ? COLOR.B : COLOR.A, gone);
    });
    FIELDS.forEach((n, i) => label(n, 130 + i * 425, 528, 32, "#f3f1ec", "left", out3((t - said("01", n.toLowerCase())) / 0.4) * (1 - reach) * gone));
    if (reach > 0) names.forEach((n, i) => { pill(goals[i][0], goals[i][1], 330, 86, "#f3f1ec", reach * gone); label(n, goals[i][0], goals[i][1] + 2, 34, "#0c0e11", "center", reach * gone); });
  } else if (t < T.name) {
    // two agents, one resource: the whole problem in one picture
    const inn = out3((t - T.risk) / 0.6), gone = clamp((T.name - t) / 0.3), a = inn * gone;
    const unaware = said("03", "and the first");
    const X = [330, 1590], Y = 640, own = ease((t - said("03", "another can")) / 0.6), lost = ease((t - said("03", "One agent") - 0.5) / 0.6);
    wire(X[0] + 130, Y, 700, Y, COLOR.A, 16, a * (1 - lost), 1);
    wire(X[1] - 130, Y, 1220, Y, COLOR.B, 16, a * own, own);
    if (t > unaware) {
      const p = ((t - unaware) % 0.9) / 0.9;
      for (let i = 0; i < 4; i++) { const q = (i + p) / 4; pill(lerp(X[0] + 140, 690, q), Y, 40, 12, COLOR.A, a); }
    }
    pill(960, Y, 520, 250, "#3a414b", a);
    pill(960, Y, 520, 250, COLOR.A, a * (1 - lost));
    pill(960, Y, 520, 250, COLOR.B, a * own);
    const ink = lost > 0.5 && own < 0.5 ? "#f3f1ec" : "#0c0e11";
    label("Staging", 960, Y - 34, 74, ink, "center", a);
    label(own > 0.5 ? "owned by B" : lost > 0.5 ? "no owner" : "owned by A", 960, Y + 46, 40, ink, "center", a);
    [["A", COLOR.A], ["B", COLOR.B]].forEach(([n, c], i) => { pill(X[i], Y, 220, 220, c, a); label(n, X[i], Y + 6, 130, "#0c0e11", "center", a); });
    if (t > unaware) label("“I own staging.”", X[0], Y + 170, 44, COLOR.A, "center", out3((t - unaware) / 0.4) * gone);
  } else {
    // the product in one picture, the same one the demo uses: an owner and a number that only rises
    const inn = out3((t - T.name - 0.5) / 0.6), next = ease((t - said("05", "When ownership") - 1) / 0.8), a = inn;
    const x0 = 120, y0 = 470, w = 1680, h = 330;
    const face = (c, who, token) => {
      cx.fillStyle = c; cx.globalAlpha = a; cx.beginPath(); cx.roundRect(x0, y0, w, h, 10); cx.fill();
      label("Shared resource", x0 + 48, y0 + 62, 42, "#0c0e11", "left", a);
      label(`Agent ${who}`, x0 + 44, y0 + 200, 150, "#0c0e11", "left", a);
      label(token, x0 + w - 48, y0 + 178, 270, "#0c0e11", "right", a);
    };
    face(COLOR.A, "A", "#7");
    if (next > 0) {
      cx.save(); cx.beginPath(); cx.rect(x0 + w * (1 - next), y0, w * next, h); cx.clip();
      face(COLOR.B, "B", "#8");
      cx.restore();
    }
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
  if (scene === "evidence") drawEvidence(v);
  if (scene === "close") {
    $("claim").querySelector("p").style.opacity = out3((v - since) / 0.7);
    $("claim").querySelector("div").style.opacity = out3((v - since - 1.4) / 0.7);
    // The line moves up and makes room for the invitation.
    const up = ease((v - T.invite) / 0.9);
    const line = $("claim").style;
    line.top = lerp(330, 84, up) + "px";
    line.transform = `scale(${lerp(1, 0.6, up)})`;
    const parts = [...$("invite").children];
    parts.forEach((p, i) => {
      const k = out3((v - T.invite - 0.6 - i * 0.35) / 0.6);
      p.style.opacity = k;
      p.style.transform = `translateY(${(1 - k) * 24}px)`;
    });
  }
  const cue = window.film.captions?.find((c) => v >= c.from && v < c.to);
  $("caption").hidden = !cue;
  if (cue) $("caption").firstElementChild.textContent = cue.text;
  if (!stage) return;
  const k = ease((v - since) / 0.9);
  const L = {};
  for (const p of ["ty", "th", "sy", "sh"]) L[p] = lerp(SCENES[from][p], SCENES[scene][p], k);
  const side = scene === "setup" || scene === "proof" ? 0 : scene === "conflict" || r < f.grantB ? 1 : -1;
  const moves = (draw.moves ??= [[-9, 0]]);
  if (moves.at(-1)[1] !== side) moves.push([v, side]);
  L.focus = lerp(moves.at(-2)?.[1] ?? 0, side, ease((v - moves.at(-1)[0]) / 0.9));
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
  /** `lines`: narration.json, each line with the length of its recording in `seconds`. */
  async load(t, lines) {
    setup(t);
    take.events = t.events;
    score(lines);
    this.cuts = edit();
    // Fixed here, not found while drawing, so that a page can start filming anywhere.
    draw.hit = T.refused;
    draw.took = T.expiry;
    this.moves = [[-9, 0], [T.staging, 1], [T.expiry, -1], [T.wake, 1]];
    await document.fonts.ready;
    if (t.dashboard) await loadDashboard(t.dashboard);
    return { seconds: T.end, marks: T, lines: Object.values(voice).sort((a, b) => a.at - b.at) };
  },
  async frame(v) {
    const i = Math.max(0, this.cuts.findIndex((c) => v < c.v1));
    const c = this.cuts[i];
    const r = lerp(c.r0, c.r1, (v - c.v0) / (c.v1 - c.v0));
    let j = i;
    while (j > 0 && this.cuts[j - 1].scene === c.scene) j--;
    draw.moves = this.moves.filter(([at]) => at <= v);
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
