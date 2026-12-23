// The partner demo's audit page (docs/partner-demo.md): who owned staging, and what staging
// accepted or refused. Ownership rows come from the service's ledger, writes from staging's own
// log. All text is set with textContent, so nothing an agent wrote can become markup.

export function stagingPage(): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Staging: ownership and writes</title>
<style>
:root{--bg:#f7f8fa;--card:#fff;--ink:#17202b;--dim:#5b6776;--line:#dde2e8;--good:#137547;--bad:#b3261e;--badbg:#fdecea;--own:#1f5fbf}
@media (prefers-color-scheme:dark){:root{--bg:#10151c;--card:#19212b;--ink:#e8edf3;--dim:#9aa7b6;--line:#2c3743;--good:#5fd39a;--bad:#ff8f86;--badbg:#3a1d1c;--own:#8ab8ff}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:17px/1.45 system-ui,sans-serif}
main{max-width:1000px;margin:0 auto;padding:28px 20px}h1{font-size:26px;margin:0 0 4px}h2{font-size:18px;margin:28px 0 10px}p{margin:0;color:var(--dim)}
#now{display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:12px;margin-top:18px}
#now div{background:var(--card);border:1px solid var(--line);border-radius:8px;padding:12px 14px}#now span{display:block;color:var(--dim);font-size:14px}#now b{font-size:19px}
.scroll{overflow-x:auto;background:var(--card);border:1px solid var(--line);border-radius:8px}
table{border-collapse:collapse;width:100%}th,td{text-align:left;padding:9px 14px;border-bottom:1px solid var(--line);vertical-align:top}th{font-size:14px;color:var(--dim)}tr:last-child td{border-bottom:0}
td:first-child,td:nth-child(3){font-variant-numeric:tabular-nums;white-space:nowrap}td:nth-child(2){white-space:nowrap}
tr.owner td:last-child{color:var(--own);font-weight:600}tr.accepted td:last-child{color:var(--good)}tr.refused{background:var(--badbg)}tr.refused td:last-child{color:var(--bad);font-weight:700}
</style></head><body><main>
<h1>Staging environment</h1><p id="status" role="status">Connecting...</p>
<section id="now" aria-label="Staging now"></section>
<h2>Who owned it, and what it accepted</h2>
<div class="scroll"><table><thead><tr><th>Time</th><th>Agent</th><th>Token</th><th>What happened</th></tr></thead><tbody id="rows"></tbody></table></div>
</main><script>
var seen = "";
function el(tag, text) { var e = document.createElement(tag); e.textContent = text; return e; }
function card(label, value) { var d = document.createElement("div"); d.append(el("span", label), el("b", value)); return d; }
async function tick() {
  try {
    var data = await (await fetch("/audit", { cache: "no-store" })).json();
    var text = JSON.stringify(data);
    if (text !== seen) {
      seen = text;
      document.getElementById("now").replaceChildren(card("Owner now", data.owner), ...Object.entries(data.components).map(function (c) { return card(c[0], c[1]); }));
      document.getElementById("rows").replaceChildren(...data.rows.map(function (r) {
        var tr = document.createElement("tr"); tr.className = r.kind;
        tr.append(el("td", new Date(r.ts).toLocaleTimeString()), el("td", r.agent), el("td", r.token === undefined ? "none" : String(r.token)), el("td", r.text));
        return tr;
      }));
    }
    document.getElementById("status").textContent = "Live. Ownership comes from the lock service's ledger, writes from staging's own log.";
  } catch (e) { document.getElementById("status").textContent = "The demo has ended or cannot be reached."; }
  setTimeout(tick, 700);
}
tick();
</script></body></html>`;
}
