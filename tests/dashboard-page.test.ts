import { describe, expect, it } from "vitest";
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

  it("catches a broken string literal (the check itself works)", () => {
    expect(() => new Function('var s = ["a", "b"].join("\n");')).toThrow(SyntaxError);
  });
});
