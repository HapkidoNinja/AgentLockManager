import { describe, expect, it } from "vitest";
import { compareOrder } from "../src/core/engine";
import {
  comparePathKeys,
  coversPath,
  parsePathKey,
  pathsOverlap,
  patternCovers,
  segmentsOverlap,
  subtreeBefore,
  type PathPattern,
} from "../src/core/paths";

function pattern(body: string): PathPattern {
  const parsed = parsePathKey(`path:${body}`);
  if (!parsed.ok) throw new Error(`expected 'path:${body}' to parse: ${parsed.reason}`);
  return parsed.pattern;
}

function overlap(a: string, b: string): boolean {
  return pathsOverlap(pattern(a), pattern(b));
}

describe("parsePathKey", () => {
  it("accepts relative paths, directory keys and globs", () => {
    expect(pattern("src/api/user.ts").segments).toEqual(["src", "api", "user.ts"]);
    expect(pattern("src/api/").segments).toEqual(["src", "api", "**"]);
    expect(pattern("src/api/**").segments).toEqual(["src", "api", "**"]);
    expect(pattern("src/**/*.test.ts").segments).toEqual(["src", "**", "*.test.ts"]);
  });

  it("takes the literal prefix up to the first wildcard segment", () => {
    expect(pattern("src/api/user.ts").literalPrefix).toEqual(["src", "api", "user.ts"]);
    expect(pattern("src/api/").literalPrefix).toEqual(["src", "api"]);
    expect(pattern("src/**/*.test.ts").literalPrefix).toEqual(["src"]);
    expect(pattern("src/a*/b.ts").literalPrefix).toEqual(["src"]);
    expect(pattern("*.md").literalPrefix).toEqual([]);
  });

  it.each([
    ["path:", "empty path"],
    ["path:/etc/passwd", "relative"],
    ["path:src//a.ts", "empty path segment"],
    ["path:src/../secret", "'..'"],
    ["path:./src", "'.'"],
    ["path:src\\a.ts", "unsupported glob syntax"],
    ["path:src/[ab].ts", "unsupported glob syntax"],
    ["path:src/{a,b}.ts", "unsupported glob syntax"],
    ["path:!src/a.ts", "negated"],
    ["path:src/a**.ts", "whole path segment"],
    ["path:src/a\u0000.ts", "control characters"],
    ["db:schema", "start with 'path:'"],
  ])("rejects %j", (key, reason) => {
    const parsed = parsePathKey(key);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.reason).toContain(reason);
  });
});

describe("pathsOverlap", () => {
  it.each([
    // A directory overlaps everything beneath it.
    ["src/", "src/a.ts", true],
    ["src/api/", "src/api/user.ts", true],
    ["src/api/", "src/api/v2/deep/user.ts", true],
    ["src/api/", "src/api", true],
    ["src/", "src/**", true],
    ["src/api/", "src/", true],
    // Siblings and look-alike names do not.
    ["src/a.ts", "src/a.ts", true],
    ["src/a.ts", "src/b.ts", false],
    ["src/a.ts", "src/a.ts.bak", false],
    ["src/", "src-old/x.ts", false],
    ["src/api/", "src/apis/x.ts", false],
    // Without a trailing slash a key is one path, not a directory's contents.
    ["src/api", "src/api/user.ts", false],
    // Globs.
    ["src/**/*.test.ts", "src/api/user.test.ts", true],
    ["src/**/*.test.ts", "src/user.test.ts", true],
    ["src/**/*.test.ts", "src/api/user.ts", false],
    ["src/**/*.test.ts", "src/api/", true],
    ["src/**/*.test.ts", "lib/a.test.ts", false],
    ["src/*.ts", "src/x.ts", true],
    ["src/*.ts", "src/api/x.ts", false],
    ["src/*.ts", "src/*.test.ts", true],
    ["src/*.js", "src/*.ts", false],
    ["*.md", "docs/a.md", false],
    ["**/*.md", "docs/a.md", true],
    ["src/a?.ts", "src/ab.ts", true],
    ["src/a?.ts", "src/abc.ts", false],
    ["a*b", "*c", false],
    ["a/**/b", "a/b", true],
    ["**/x/", "y/**", true],
    ["**", "anything/at/all", true],
    ["src/*/index.ts", "src/**/index.ts", true],
    ["src/*/index.ts", "src/index.ts", false],
    ["src/*/", "src/index.ts", true],
    ["docs/?.md", "docs/\u{1F600}.md", true],
  ])("%s vs %s -> %s, in both directions", (a, b, expected) => {
    expect(overlap(a, b)).toBe(expected);
    expect(overlap(b, a)).toBe(expected);
  });

  it("matches a brute-force search over every small pattern pair", () => {
    // An independent matcher: does a concrete path match a pattern, in full?
    const segmentRegex = (g: string) =>
      new RegExp(`^${Array.from(g).map((c) => (c === "*" ? "[^/]*" : c === "?" ? "[^/]" : c)).join("")}$`, "u");
    const matches = (segments: string[], path: string[]): boolean => {
      const go = (i: number, j: number): boolean => {
        if (i === segments.length) return j === path.length;
        if (segments[i] === "**") {
          for (let k = j; k <= path.length; k++) if (go(i + 1, k)) return true;
          return false;
        }
        return j < path.length && segmentRegex(segments[i]).test(path[j]) && go(i + 1, j + 1);
      };
      return go(0, 0);
    };

    // Every path of depth 1 to 3 with segments of 1 or 2 letters from {a, b}. With patterns
    // of at most two segments plus a trailing slash, any common path needs at most this much.
    const names = ["a", "b", "aa", "ab", "ba", "bb"];
    let paths: string[][] = names.map((s) => [s]);
    for (let depth = 2, layer = paths; depth <= 3; depth++) {
      layer = layer.flatMap((p) => names.map((s) => [...p, s]));
      paths = paths.concat(layer);
    }

    const parts = ["a", "b", "ab", "*", "?", "a*", "*b", "?a", "**"];
    const bodies = [...parts, ...parts.flatMap((x) => parts.map((y) => `${x}/${y}`))].flatMap((b) => [b, `${b}/`]);
    const coverage = new Map<string, bigint>();
    for (const body of bodies) {
      let bits = 0n;
      paths.forEach((p, i) => {
        if (matches(pattern(body).segments, p)) bits |= 1n << BigInt(i);
      });
      coverage.set(body, bits);
    }

    let checked = 0;
    for (const a of bodies) {
      for (const b of bodies) {
        const expected = (coverage.get(a)! & coverage.get(b)!) !== 0n;
        if (overlap(a, b) !== expected) throw new Error(`${a} vs ${b}: expected ${expected}`);
        checked++;
      }
    }
    expect(checked).toBe(bodies.length ** 2);
  });
});

describe("segmentsOverlap", () => {
  it.each([
    ["a*", "*b", true],
    ["*.ts", "*.test.ts", true],
    ["*.js", "*.ts", false],
    ["?", "ab", false],
    ["??", "ab", true],
    ["*a*", "*b*", true],
    ["a", "a", true],
    ["a", "b", false],
  ])("%s vs %s -> %s", (g, h, expected) => {
    expect(segmentsOverlap(g, h)).toBe(expected);
    expect(segmentsOverlap(h, g)).toBe(expected);
  });
});

describe("path ordering", () => {
  it("compares path keys segment by segment, a directory just before its contents", () => {
    const keys = ["path:src-old/a.ts", "path:src/b.ts", "path:docs/", "path:src/a/z.ts", "path:src/"];
    const sorted = [...keys].sort((a, b) => compareOrder({ rank: 0, key: a }, { rank: 0, key: b }));
    expect(sorted).toEqual(["path:docs/", "path:src/", "path:src/a/z.ts", "path:src/b.ts", "path:src-old/a.ts"]);
    expect(comparePathKeys("path:src", "path:src-old")).toBeLessThan(0);
  });

  it("keeps all path keys in one block among other keys of the same rank", () => {
    const keys = ["zeta", "path:b.ts", "alpha", "path:a/", "pat"];
    const sorted = [...keys].sort((a, b) => compareOrder({ rank: 0, key: a }, { rank: 0, key: b }));
    expect(sorted).toEqual(["alpha", "pat", "path:a/", "path:b.ts", "zeta"]);
  });

  it("never orders two overlapping keys, and agrees with compareOrder otherwise", () => {
    const bodies = [
      "src/", "src/a.ts", "src/a.ts.bak", "src/api/", "src/api/user.ts", "src/**/*.test.ts",
      "src-old/", "docs/*.md", "**/*.md", "*.md", "src/*/index.ts", "lib/x.ts",
    ];
    for (const a of bodies) {
      for (const b of bodies) {
        const pa = pattern(a);
        const pb = pattern(b);
        const before = subtreeBefore(pa.literalPrefix, pb.literalPrefix);
        // Safety: keys that can conflict must have overlapping spans.
        if (pathsOverlap(pa, pb)) expect(before, `${a} before ${b}`).toBe(false);
        // Liveness: claiming keys sorted by compareOrder passes the ranking check.
        if (before) expect(compareOrder({ rank: 0, key: pa.key }, { rank: 0, key: pb.key })).toBeLessThan(0);
      }
    }
  });
});

describe("patternCovers", () => {
  const covers = (outer: string, inner: string) => patternCovers(pattern(outer), pattern(inner));

  it("a directory covers itself, its entry and everything beneath it", () => {
    expect(covers("src/api/", "src/api/user.ts")).toBe(true);
    expect(covers("src/api/", "src/api")).toBe(true);
    expect(covers("src/api/", "src/api/v2/")).toBe(true);
    expect(covers("src/api/", "src/api/**/*.ts")).toBe(true);
    expect(covers("src/api/", "src/api/")).toBe(true);
    expect(covers("src/api/", "src/api/**")).toBe(true);
    expect(covers("**", "anything/at/all/")).toBe(true);
    expect(covers("src/api/", "src/")).toBe(false);
    expect(covers("src/api/", "src/apix/a.ts")).toBe(false);
    expect(covers("src/api/", "src/*/a.ts")).toBe(false);
    expect(covers("src/api/", "**/a.ts")).toBe(false);
  });

  it("a file covers only itself", () => {
    expect(covers("src/a.ts", "src/a.ts")).toBe(true);
    expect(covers("src/a.ts", "src/")).toBe(false);
    expect(covers("src/a.ts", "src/*.ts")).toBe(false);
    expect(covers("src/a.ts", "src/a.ts/x")).toBe(false);
  });

  it("a glob covers the narrower patterns it contains", () => {
    expect(covers("src/**/*.test.ts", "src/a.test.ts")).toBe(true);
    expect(covers("src/**/*.test.ts", "src/x/y/a.test.ts")).toBe(true);
    expect(covers("src/**/*.test.ts", "src/x/*.test.ts")).toBe(true);
    expect(covers("src/**/*.test.ts", "src/**/unit/*.test.ts")).toBe(true);
    expect(covers("src/**/*.ts", "src/**/*.test.ts")).toBe(true);
    expect(covers("src/*.ts", "src/a?.ts")).toBe(true);
    expect(covers("src/a?.ts", "src/ab.ts")).toBe(true);
    expect(covers("src/**/*.test.ts", "src/**/*.ts")).toBe(false);
    expect(covers("src/**/*.test.ts", "src/x/")).toBe(false);
    expect(covers("src/*.ts", "src/**/*.ts")).toBe(false);
    expect(covers("src/*.ts", "src/x/a.ts")).toBe(false);
    expect(covers("src/a?.ts", "src/a*.ts")).toBe(false);
    expect(covers("src/a?.ts", "src/a??.ts")).toBe(false);
  });

  // Over a small alphabet, compare with what each pattern matches among every path up to depth 3.
  const SEGS = ["a", "b", "ab", "ba", "aa", "abc"];
  const PATHS: string[][] = [[]];
  for (let depth = 0; depth < 3; depth++) {
    for (const p of PATHS.filter((x) => x.length === depth)) for (const s of SEGS) PATHS.push([...p, s]);
  }
  const ALL = PATHS.filter((p) => p.length > 0);
  const PATTERNS = ["a", "a/", "a/b", "a/*", "*/b", "*", "**", "a/**/b", "**/b", "a?", "?", "*b", "a*", "a/*b/", "*/*", "**/a*", "a/**", "ab*/b", "*/a/"];

  it("is sound: a covered pattern matches nothing its cover misses", () => {
    for (const o of PATTERNS) {
      for (const i of PATTERNS) {
        if (!covers(o, i)) continue;
        for (const path of ALL) {
          if (coversPath(pattern(i), path)) expect(coversPath(pattern(o), path), `${o} covers ${i}, but not ${path.join("/")}`).toBe(true);
        }
      }
    }
  });

  it("agrees with coversPath for every literal path", () => {
    for (const o of PATTERNS) {
      for (const path of ALL) expect(covers(o, path.join("/"))).toBe(coversPath(pattern(o), path));
    }
  });
});
