import { describe, expect, it } from "vitest";
import { ROUTES } from "../../src/do/coordinator";
import "../../src/mcp/server"; // tests/mcp-preload.test.ts asks this of every file that names src/mcp
import { TOOLS } from "../../src/mcp/tools";
import { ENTRY_POINTS, MCP_TOOLS, TENANT_ROUTES, WORKSPACE_ROUTES } from "./surface";

// The red-team suite tests what surface.ts lists. This file reads the code and fails when the code serves anything
// surface.ts does not list, so a new route cannot arrive without an authorization test (docs/issues/085).

const files = import.meta.glob(["../../src/**/*.ts", "!../../src/client/**", "!../../src/dashboard/page.ts"], { query: "?raw", import: "default", eager: true });
const sources = Object.fromEntries(Object.entries(files).map(([path, text]) => [path.replace("../../src/", ""), text]));
const suite = Object.keys(import.meta.glob(["./*.test.ts"], { query: "?raw", import: "default", eager: true })).map((f) => f.slice(2));

const REGEX_LITERAL = String.raw`\/(?![*/])(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\\n[])+\/[a-z]*`;

const withoutComments = (code: string) => code.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|\s)\/\/.*$/gm, "$1");

/** The path patterns of a file that looks at request paths: regular expressions with a slash in them, and strings that start with one. */
function pathPatterns(source: string): string[] {
  const code = withoutComments(source);
  if (!/\bpathname\b|\.url\.\w+\(/.test(code)) return [];
  const found = [
    ...[...code.matchAll(new RegExp(`(?<=[=(:,?&|!]\\s*|return\\s+)${REGEX_LITERAL}`, "g"))].map((m) => m[0]).filter((r) => /\\\/.*[a-z]/i.test(r)),
    ...[...code.matchAll(/new RegExp\(\s*(`[^`]*`|"[^"]*"|'[^']*')/g)].map((m) => m[1]).filter((r) => r.includes("/")),
    ...[...code.matchAll(/(["'`])\/[a-z][^"'`\n]*\1/gi)].map((m) => m[0]),
    ...[...code.matchAll(/(?<=[=!]==?\s*)(["'`])\/\1/g)].map((m) => m[0]), // "/" alone is a path only where it is compared
  ];
  return [...new Set(found)].sort();
}

/** `"POST claim"`, `"DELETE :tenant"`: how the Coordinator and the gateway name the routes they serve. */
const routeKeys = (source: string) => [...new Set([...withoutComments(source).matchAll(/"((?:GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS) [^"]*)"/g)].map((m) => m[1]))].sort();

const HELP = "Something serves a route the red-team suite does not know. List it in tests/redteam/surface.ts, with who may use it.";

describe("the red-team suite covers everything the code serves", () => {
  it("every Coordinator route", () => {
    expect(Object.keys(WORKSPACE_ROUTES).sort(), HELP).toEqual(Object.keys(ROUTES).sort());
    expect(routeKeys(sources["do/coordinator.ts"]).filter((k) => !(k in ROUTES))).toEqual([]);
  });

  it("every tenant route", () => {
    const own = Object.values(ENTRY_POINTS).flatMap((patterns) => Object.values(patterns)).filter(Array.isArray).flat();
    expect(Object.keys(TENANT_ROUTES).filter((k) => !own.includes(k)).sort(), HELP).toEqual(routeKeys(sources["tenancy/gateway.ts"]));
    expect(own.filter((k) => !(k in TENANT_ROUTES))).toEqual([]);
  });

  it("every MCP tool", () => {
    expect(Object.keys(MCP_TOOLS).sort(), HELP).toEqual(TOOLS.map((t) => t.name).sort());
  });

  it("every path pattern in the source", () => {
    const inCode: Record<string, string[]> = {};
    for (const [file, text] of Object.entries(sources)) {
      const patterns = pathPatterns(text);
      if (patterns.length) inCode[file] = patterns;
    }
    expect(inCode, HELP).toEqual(Object.fromEntries(Object.entries(ENTRY_POINTS).map(([file, patterns]) => [file, Object.keys(patterns).sort()])));
  });

  it("names only test files that exist", () => {
    const named = Object.values(ENTRY_POINTS).flatMap((p) => Object.values(p)).filter((v): v is string => typeof v === "string" && v.endsWith(".test.ts"));
    expect(named.filter((f) => !suite.includes(f))).toEqual([]);
  });

  it.each([
    ["a regular expression", 'const NEW = /^\\/v1\\/export\\/?$/;\nif (NEW.test(url.pathname)) return a();'],
    ["a built regular expression", "const NEW = new RegExp(`^/v1/export/${ID}$`);\nurl.pathname.match(NEW);"],
    ["an unanchored one", "if (/\\/export$/.test(url.pathname)) return a();"],
    ["an equal path", 'if (url.pathname === "/v1/export") return a();'],
    ["a prefix", 'if (url.pathname.startsWith("/export")) return a();'],
    ["the whole URL", 'if (request.url.includes("/export")) return a();'],
  ])("would notice a new route matched by %s", (_how, code) => {
    expect(pathPatterns(code)).toHaveLength(1);
  });
});
