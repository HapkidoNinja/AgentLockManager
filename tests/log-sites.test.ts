import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { sendAlert } from "../src/ops/canary";
import { errorFields } from "../src/ops/events";

// Every place src/ writes a log line (docs/issues/079). A new one that passes an error's message, a name or a built
// string fails here; what may be logged is in docs/design.md, "Logs".
const src = fileURLToPath(new URL("../src/", import.meta.url).href);
const files = (readdirSync(src, { recursive: true }) as string[]).filter((f) => f.endsWith(".ts")).map((f) => f.replaceAll("\\", "/"));

describe("log sites", () => {
  // The CLI (src/client) runs on the user's machine and prints to their terminal; it has no log.
  const sites = files
    .filter((f) => !f.startsWith("client/"))
    .flatMap((f) => readFileSync(src + f, "utf8").split(/\r?\n/).map((text, i) => ({ at: `${f}:${i + 1}`, text: text.trim() })))
    .filter((l) => /\bconsole\.\w+\(/.test(l.text) && !l.text.startsWith("//"));

  it("are a fixed message followed by fields, never an error's message or a built string", () => {
    expect(sites.length).toBeGreaterThan(15);
    const bad = sites.filter(({ at, text }) => {
      if (at.startsWith("ops/events.ts:") && text === "console.log(line);") return false; // the structured events' sink
      return !/^console\.(error|warn)\("[^"]*"(, .*)?\);$/.test(text) || /\.message|String\(|full_name|\.repo\b|\.name\b|purpose|token|secret|body/.test(text);
    });
    expect(bad).toEqual([]);
  });
});

describe("errorFields", () => {
  it("gives the class, status, SQLite code and frames, never the message", () => {
    class GitHubApiError extends Error {
      name = "GitHubApiError";
      status = 403;
    }
    const f = errorFields(new GitHubApiError("GitHub GET /repos/acme/secret-project: 403 alm_abc"));
    expect(f).toMatchObject({ error: "GitHubApiError", status: 403 });
    expect(f.at).toMatch(/log-sites\.test\.ts:\d+:\d+/);
    expect(JSON.stringify(f)).not.toMatch(/acme|secret-project|alm_/);
    expect(errorFields(new Error("UNIQUE constraint failed: leases.id: SQLITE_CONSTRAINT")).code).toBe("SQLITE_CONSTRAINT");
  });

  it("does not take a message that looks like stack frames, a changed message, or a thrown value", () => {
    const text = 'x\n    at alm_leak (acme.ts:1:1)\n    at more';
    expect(JSON.stringify(errorFields(new Error(text)))).not.toMatch(/alm_leak|acme/);
    const changed = new Error("alm_first");
    changed.message = "second";
    expect(JSON.stringify(errorFields(changed))).not.toContain("alm_first");
    expect(errorFields("alm_thrown")).toEqual({ error: "string" });
    const odd = new Error("m");
    odd.name = "acme/secret";
    expect(errorFields(odd).error).toBe("Error");
  });

  it("keeps the alert webhook's URL, a secret, out of the log when an alert cannot be sent", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const url = "https://hooks.test/services/T0/B0/s3cr3t";
    await sendAlert({ ALERT_WEBHOOK_URL: url }, "x", async (r) => { throw new TypeError(`Failed to fetch ${r.url}`); });
    await sendAlert({ ALERT_WEBHOOK_URL: "https://hooks.test:bad/s3cr3t" }, "x");
    await sendAlert({ ALERT_WEBHOOK_URL: url }, "x", async () => new Response("no", { status: 500 }));
    const lines = log.mock.calls.map((c) => c[0] as string);
    log.mockRestore();
    expect(lines).toHaveLength(3);
    expect(JSON.parse(lines[0])).toMatchObject({ name: "canary_alert_failed", error: "TypeError" });
    expect(JSON.parse(lines[2])).toMatchObject({ name: "canary_alert_failed", error: "http_status", status: 500 });
    expect(lines.join()).not.toMatch(/s3cr3t|hooks\.test/);
  });
});
