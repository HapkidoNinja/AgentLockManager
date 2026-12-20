import { describe, expect, it } from "vitest";
import { coversPath, parseFilePath, parsePathKey, pathsOverlap, type PathPattern } from "../src/core/paths";

// Literal file paths (changed files in a pull request) against path keys (docs/issues/007).

function pattern(body: string): PathPattern {
  const parsed = parsePathKey(`path:${body}`);
  if (!parsed.ok) throw new Error(`expected 'path:${body}' to parse: ${parsed.reason}`);
  return parsed.pattern;
}

function covers(key: string, file: string): boolean {
  const parsed = parseFilePath(file);
  if (!parsed.ok) throw new Error(`expected '${file}' to parse: ${parsed.reason}`);
  return coversPath(pattern(key), parsed.segments);
}

describe("parseFilePath", () => {
  it("splits on '/' and keeps glob characters as part of the name", () => {
    expect(parseFilePath("src/api/user.ts")).toEqual({ ok: true, segments: ["src", "api", "user.ts"] });
    expect(parseFilePath("app/[slug]/page.tsx")).toEqual({ ok: true, segments: ["app", "[slug]", "page.tsx"] });
    expect(parseFilePath("weird/a*b?.ts")).toEqual({ ok: true, segments: ["weird", "a*b?.ts"] });
    expect(parseFilePath("README.md")).toEqual({ ok: true, segments: ["README.md"] });
  });

  it("refuses paths no repository can contain", () => {
    for (const bad of ["", "/abs", "a//b", "a/", "./a", "a/../b", "a/."]) expect(parseFilePath(bad).ok).toBe(false);
  });
});

describe("coversPath", () => {
  it("a directory key covers the directory and everything beneath it", () => {
    expect(covers("src/api/", "src/api/user.ts")).toBe(true);
    expect(covers("src/api/", "src/api/v2/deep/x.ts")).toBe(true);
    expect(covers("src/api/", "src/api")).toBe(true);
    expect(covers("src/api/", "src/apis/x.ts")).toBe(false);
    expect(covers("src/api/", "src/x.ts")).toBe(false);
  });

  it("a key without a trailing slash covers exactly that entry", () => {
    expect(covers("src/api", "src/api")).toBe(true);
    expect(covers("src/api", "src/api/user.ts")).toBe(false);
    expect(covers("src/a.ts", "src/a.ts")).toBe(true);
    expect(covers("src/a.ts", "src/b.ts")).toBe(false);
  });

  it("matches * and ? within a segment and ** across segments", () => {
    expect(covers("src/*.ts", "src/a.ts")).toBe(true);
    expect(covers("src/*.ts", "src/x/a.ts")).toBe(false);
    expect(covers("src/**/*.test.ts", "src/a.test.ts")).toBe(true);
    expect(covers("src/**/*.test.ts", "src/x/y/a.test.ts")).toBe(true);
    expect(covers("src/**/*.test.ts", "src/x/a.ts")).toBe(false);
    expect(covers("src/?.ts", "src/a.ts")).toBe(true);
    expect(covers("src/?.ts", "src/ab.ts")).toBe(false);
    expect(covers("**", "anything/at/all")).toBe(true);
    expect(covers("**/", "a")).toBe(true);
  });

  it("reads glob characters in the file name literally", () => {
    expect(covers("app/", "app/[slug]/page.tsx")).toBe(true);
    expect(covers("app/*/page.tsx", "app/[slug]/page.tsx")).toBe(true);
    // A file literally named "a*b.ts" is covered by a key that matches it, and only by one that does.
    expect(covers("weird/a*b.ts", "weird/a*b.ts")).toBe(true);
    expect(covers("weird/axb.ts", "weird/a*b.ts")).toBe(false);
    expect(covers("weird/?", "weird/*")).toBe(true);
  });

  it("is case-sensitive and compares code points, as path keys do", () => {
    expect(covers("src/A.ts", "src/a.ts")).toBe(false);
    expect(covers("src/?.ts", "src/é.ts")).toBe(true);
    expect(covers("src/?.ts", "src/😀.ts")).toBe(true);
  });

  it("agrees with pathsOverlap for file paths without glob characters", () => {
    const keys = ["src/", "src/api/", "src/api", "src/*.ts", "src/**/*.ts", "**/x.ts", "src/a.ts", "docs/"];
    const files = ["src/a.ts", "src/api/x.ts", "src/api", "docs/x.ts", "x.ts", "src/deep/x.ts"];
    for (const k of keys) {
      for (const f of files) expect(covers(k, f), `${k} vs ${f}`).toBe(pathsOverlap(pattern(k), pattern(f)));
    }
  });
});
