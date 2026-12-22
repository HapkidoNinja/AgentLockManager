import { describe, expect, it } from "vitest";
import { compareOrder } from "../src/core/engine";
import { MemoryStore } from "../src/core/store";
import {
  canonicalPath,
  comparePathKeys,
  coversPath,
  parseFilePath,
  parsePathKey,
  pathsOverlap,
  patternCovers,
  samePathKey,
  subtreeBefore,
  type PathOptions,
  type PathPattern,
} from "../src/core/paths";
import { pathNormalizationSuite } from "./path-normalization.suite";

// Path keys and file paths are normalized to NFC, and case-folded in an insensitive workspace,
// in one place (canonicalPath), before any overlap, cover or order test (docs/issues/037).

const NFC = "caf\u00e9"; // é as one code point
const NFD = "cafe\u0301"; // e + combining acute accent
const SENSITIVE: PathOptions = { case: "sensitive" };
const INSENSITIVE: PathOptions = { case: "insensitive" };

function pattern(body: string, opts: PathOptions = {}): PathPattern {
  const parsed = parsePathKey(`path:${body}`, opts);
  if (!parsed.ok) throw new Error(`expected 'path:${body}' to parse: ${parsed.reason}`);
  return parsed.pattern;
}
const overlap = (a: string, b: string, opts: PathOptions = {}) => pathsOverlap(pattern(a, opts), pattern(b, opts));
const covers = (key: string, file: string, opts: PathOptions = {}) => {
  const parsed = parseFilePath(file, opts);
  if (!parsed.ok) throw new Error(parsed.reason);
  return coversPath(pattern(key, opts), parsed.segments);
};

describe("canonicalPath", () => {
  it("normalizes to NFC and keeps case by default", () => {
    expect(canonicalPath(NFD)).toBe(NFC);
    expect(canonicalPath("src/Api.ts")).toBe("src/Api.ts");
    expect(canonicalPath("src/Api.ts", SENSITIVE)).toBe("src/Api.ts");
  });

  it("folds case in an insensitive workspace, without regard to locale", () => {
    expect(canonicalPath("SRC/Api.TS", INSENSITIVE)).toBe("src/api.ts");
    expect(canonicalPath("CAFE\u0301", INSENSITIVE)).toBe(NFC);
    // Final, medial and capital sigma are one letter; the Kelvin sign is K.
    expect(canonicalPath("\u03c2", INSENSITIVE)).toBe(canonicalPath("\u03a3", INSENSITIVE));
    expect(canonicalPath("\u212a", INSENSITIVE)).toBe("k");
    // Capital sharp s folds to ß; ß is not expanded to "ss", so `?` still matches one character.
    expect(canonicalPath("\u1e9e", INSENSITIVE)).toBe("\u00df");
    expect(canonicalPath("\u00df", INSENSITIVE)).toBe("\u00df");
  });

  it("leaves glob characters, '/' and '.' alone", () => {
    expect(canonicalPath("A/**/*?.Ts", INSENSITIVE)).toBe("a/**/*?.ts");
  });

  // Every code point there is, 1.1 million of them: one test per Unicode plane, because all 17 in one test
  // take most of the default timeout on a busy machine.
  it.each(Array.from({ length: 17 }, (_, plane) => plane))("is idempotent and keeps the code point count for every code point of plane %i", (plane) => {
    for (let cp = plane * 0x10000; cp <= plane * 0x10000 + 0xffff; cp++) {
      if (cp >= 0xd800 && cp <= 0xdfff) continue;
      const c = String.fromCodePoint(cp);
      for (const opts of [SENSITIVE, INSENSITIVE]) {
        const once = canonicalPath(c, opts);
        if (canonicalPath(once, opts) !== once) throw new Error(`not idempotent at U+${cp.toString(16)}`);
      }
      // The case fold maps one code point to one (NFC may still decompose a singleton).
      const nfc = c.normalize("NFC");
      if (Array.from(canonicalPath(nfc, INSENSITIVE)).length !== Array.from(nfc).length) {
        throw new Error(`fold changed the length at U+${cp.toString(16)}`);
      }
    }
  });
});

describe("parsePathKey normalizes", () => {
  it("compares the NFC form and keeps the key as written", () => {
    const p = pattern(`docs/${NFD}/`);
    expect(p.key).toBe(`path:docs/${NFD}/`);
    expect(p.canonical).toBe(`path:docs/${NFC}/`);
    expect(p.segments).toEqual(["docs", NFC, "**"]);
    expect(p.literalPrefix).toEqual(["docs", NFC]);
  });

  it("validates the normalized form", () => {
    expect(parsePathKey("path:a/../b").ok).toBe(false);
    expect(parsePathKey("path:\ud800x").ok).toBe(false);
  });

  it("samePathKey is exact identity after normalizing, not overlap", () => {
    expect(samePathKey(`path:${NFC}`, `path:${NFD}`)).toBe(true);
    expect(samePathKey("path:src/Api.ts", "path:src/api.ts")).toBe(false);
    expect(samePathKey("path:src/Api.ts", "path:src/api.ts", INSENSITIVE)).toBe(true);
    expect(samePathKey("path:src/", "path:src/**", INSENSITIVE)).toBe(false);
  });
});

describe("overlap and cover use the normalized form", () => {
  it("NFC and NFD spellings overlap under both settings", () => {
    for (const opts of [SENSITIVE, INSENSITIVE]) {
      expect(overlap(`docs/${NFC}.md`, `docs/${NFD}.md`, opts)).toBe(true);
      expect(overlap(`docs/${NFD}/`, `docs/${NFC}/x.md`, opts)).toBe(true);
      expect(overlap(`docs/caf?.md`, `docs/${NFD}.md`, opts)).toBe(true);
      expect(overlap(`**/*${NFD}*`, `docs/${NFC}.md`, opts)).toBe(true);
    }
  });

  it("case variants overlap only in an insensitive workspace", () => {
    expect(overlap("src/Api.ts", "src/api.ts")).toBe(false);
    expect(overlap("src/Api.ts", "src/api.ts", SENSITIVE)).toBe(false);
    expect(overlap("src/Api.ts", "src/api.ts", INSENSITIVE)).toBe(true);
    expect(overlap("SRC/", "src/api.ts", INSENSITIVE)).toBe(true);
    expect(overlap("src/*.TS", "src/api.ts", INSENSITIVE)).toBe(true);
    expect(overlap("src/*.TS", "src/api.ts", SENSITIVE)).toBe(false);
    expect(overlap("Src/A?i.ts", "sRc/api.TS", INSENSITIVE)).toBe(true);
    expect(overlap("src/a.ts", "src/b.ts", INSENSITIVE)).toBe(false);
  });

  it("patternCovers (fence containment) agrees", () => {
    expect(patternCovers(pattern(`docs/${NFD}/`), pattern(`docs/${NFC}/a.md`))).toBe(true);
    expect(patternCovers(pattern("SRC/"), pattern("src/api/*.ts"))).toBe(false);
    expect(patternCovers(pattern("SRC/", INSENSITIVE), pattern("src/api/*.ts", INSENSITIVE))).toBe(true);
    expect(patternCovers(pattern("src/*.TS", INSENSITIVE), pattern("Src/a.ts", INSENSITIVE))).toBe(true);
  });

  it("merge check file names are normalized the same way", () => {
    expect(parseFilePath(`docs/${NFD}.md`)).toEqual({ ok: true, segments: ["docs", `${NFC}.md`] });
    expect(covers(`docs/${NFC}.md`, `docs/${NFD}.md`)).toBe(true);
    expect(covers(`docs/${NFD}/`, `docs/${NFC}/x.md`)).toBe(true);
    expect(covers("src/api.ts", "src/Api.ts")).toBe(false);
    expect(covers("src/api.ts", "src/Api.ts", INSENSITIVE)).toBe(true);
    expect(covers("src/**/*.TEST.ts", "Src/a/b.test.TS", INSENSITIVE)).toBe(true);
    // A file name is still literal: '*' is part of it, after normalizing.
    expect(covers("weird/A*b.ts", "weird/a*B.ts", INSENSITIVE)).toBe(true);
    expect(covers("weird/a?b.ts", "weird/a*b.ts", INSENSITIVE)).toBe(true);
  });
});

describe("ordering uses the normalized form", () => {
  it("NFC and NFD spellings sort as one key", () => {
    // NFD 'e' + accent would sort before 'f' byte for byte; NFC 'é' (U+00E9) sorts after it.
    expect(comparePathKeys("path:e\u0301/", "path:f/")).toBeGreaterThan(0);
    expect(comparePathKeys("path:e\u0301/", "path:\u00e9/")).toBe(0);
    expect(comparePathKeys(`path:${NFD}/`, `path:${NFC}/`)).toBe(0);
    expect(subtreeBefore(pattern("f/").literalPrefix, pattern("e\u0301/").literalPrefix)).toBe(true);
  });

  it("case is ordered by the folded form in an insensitive workspace", () => {
    // Sensitive: 'B' (0x42) sorts before 'a' (0x61). Insensitive: a < b.
    expect(comparePathKeys("path:B/", "path:a/")).toBeLessThan(0);
    expect(comparePathKeys("path:B/", "path:a/", INSENSITIVE)).toBeGreaterThan(0);
    expect(comparePathKeys("path:SRC/", "path:src/", INSENSITIVE)).toBe(0);
    expect(subtreeBefore(pattern("a/", INSENSITIVE).literalPrefix, pattern("B/", INSENSITIVE).literalPrefix)).toBe(true);
    expect(compareOrder({ rank: 0, key: "path:B/" }, { rank: 0, key: "path:a/" }, INSENSITIVE)).toBeGreaterThan(0);
  });

  it("overlapping keys always have overlapping spans, under both settings", () => {
    const keys = ["src/", "SRC/api.ts", "src/API/", `docs/${NFD}/`, `DOCS/${NFC}/x`, "src/*.TS", "Src/**/a", "b/", "B/c"];
    for (const opts of [SENSITIVE, INSENSITIVE]) {
      for (const a of keys) {
        for (const b of keys) {
          const pa = pattern(a, opts);
          const pb = pattern(b, opts);
          if (!pathsOverlap(pa, pb)) continue;
          expect(subtreeBefore(pa.literalPrefix, pb.literalPrefix) || subtreeBefore(pb.literalPrefix, pa.literalPrefix)).toBe(false);
        }
      }
    }
  });
});

describe("engine path normalization over MemoryStore", () => pathNormalizationSuite(() => new MemoryStore()));
