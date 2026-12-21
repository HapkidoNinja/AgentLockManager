// Path resources: key syntax and set geometry for keys under `path:`.
//
// This module only answers questions about sets of paths: what a key covers, whether two
// keys can cover a common path, and where a key's span sits in the acquisition order.
// What those answers mean for claims (conflicts, ranking) is decided in engine.ts.
//
// Semantics:
//  - A key ending in `/` names a directory: it covers that path and everything beneath it.
//    `path:src/api/` and `path:src/api/**` cover the same set.
//  - Any other key covers exactly the paths it matches. `path:src/api/user.ts` is one path,
//    and `path:src/api` is the entry `src/api` only, not its contents. A trailing `/` is
//    what makes a lock cover a directory's contents.
//  - Paths are relative and `/`-separated. Every key and file path is normalized to NFC before
//    it is compared (issue 037), here and only here, so claims, fences and the merge check agree.
//    Case is a workspace setting: `sensitive` (the default, as git compares) or `insensitive`,
//    which compares segments after a locale-independent, one-code-point-for-one case fold.
//    Empty, `.` and `..` segments are rejected, so a path has only one spelling.
//  - Globs: `*` matches any run of characters within one segment, `?` matches one
//    character within a segment, and `**` (a whole segment) matches zero or more segments.
//    Other glob syntax (`[...]`, `{...}`, `\` escapes, leading `!`) is rejected rather than
//    guessed at, so every accepted key has an exact overlap test.

export const PATH_PREFIX = "path:";

/** How a workspace compares the case of path names. */
export type PathCase = "sensitive" | "insensitive";
export const PATH_CASES: readonly PathCase[] = ["sensitive", "insensitive"];

export interface PathOptions {
  /** Default `sensitive`. */
  case?: PathCase;
}

/**
 * Folds case one code point at a time, without regard to locale or context, and only where the
 * fold is a single code point (so `?` still matches one character on both sides). Upper then
 * lower makes `ς`, `σ` and `Σ` one letter, and `K` (Kelvin) and `k` one.
 */
function foldCase(s: string): string {
  let out = "";
  for (const c of s) {
    const u = c.toUpperCase();
    const v = Array.from(u).length === 1 ? u : c;
    const l = v.toLowerCase();
    out += Array.from(l).length === 1 ? l : v;
  }
  return out;
}

/** The form every path comparison uses: NFC, then case-folded in an insensitive workspace. */
export function canonicalPath(text: string, opts: PathOptions = {}): string {
  const nfc = text.normalize("NFC");
  return opts.case === "insensitive" ? foldCase(nfc).normalize("NFC") : nfc;
}

/** True if two `path:` keys are the same key once normalized (not merely overlapping). */
export function samePathKey(a: string, b: string, opts: PathOptions = {}): boolean {
  return a === b || canonicalPath(a, opts) === canonicalPath(b, opts);
}

/** A parsed path key. */
export interface PathPattern {
  /** The key as written. Kept for display and the ledger. */
  key: string;
  /** The normalized key (canonicalPath), for exact-key comparisons. */
  canonical: string;
  /**
   * The segments a covered path must match, in full. `**` matches zero or more segments.
   * A directory key (trailing `/`) ends in `**`, so it also matches everything beneath.
   */
  segments: string[];
  /** Leading segments with no wildcard. The key's acquisition span is the subtree they name. */
  literalPrefix: string[];
}

export type ParsedPathKey = { ok: true; pattern: PathPattern } | { ok: false; reason: string };

const GLOBSTAR = "**";
const UNPAIRED_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

export function isPathKey(key: string): boolean {
  return key.startsWith(PATH_PREFIX);
}

function hasWildcard(segment: string): boolean {
  return segment.includes("*") || segment.includes("?");
}

/** Parses and validates a `path:` key. Never throws. */
export function parsePathKey(key: string, opts: PathOptions = {}): ParsedPathKey {
  if (!isPathKey(key)) return { ok: false, reason: `path keys start with '${PATH_PREFIX}'` };
  if (UNPAIRED_SURROGATE.test(key)) return { ok: false, reason: "unpaired surrogate" };
  // Validated after normalizing, so the checks see the form that is compared.
  const canonical = canonicalPath(key, opts);
  let body = canonical.slice(PATH_PREFIX.length);
  if (body === "") return { ok: false, reason: "empty path" };
  if (body.startsWith("/")) return { ok: false, reason: "path must be relative" };
  if (/[\u0000-\u001f\u007f]/.test(body)) return { ok: false, reason: "control characters are not allowed" };
  if (/[\\[\]{}]/.test(body)) return { ok: false, reason: "unsupported glob syntax: only *, ? and ** are allowed" };
  if (body.startsWith("!")) return { ok: false, reason: "negated globs are not supported" };
  const directory = body.endsWith("/");
  if (directory) body = body.slice(0, -1);

  const segments = body.split("/");
  for (const s of segments) {
    if (s === "") return { ok: false, reason: "empty path segment" };
    if (s === "." || s === "..") return { ok: false, reason: "'.' and '..' segments are not allowed" };
    if (s !== GLOBSTAR && s.includes(GLOBSTAR)) return { ok: false, reason: "'**' must be a whole path segment" };
  }
  if (directory && segments[segments.length - 1] !== GLOBSTAR) segments.push(GLOBSTAR);

  const firstWild = segments.findIndex(hasWildcard);
  const literalPrefix = firstWild === -1 ? segments : segments.slice(0, firstWild);
  return { ok: true, pattern: { key, canonical, segments, literalPrefix } };
}

/** The pattern that covers every path. Used for a stored key that no longer parses. */
export const ALL_PATHS: PathPattern = { key: `${PATH_PREFIX}**`, canonical: `${PATH_PREFIX}**`, segments: [GLOBSTAR], literalPrefix: [] };

/**
 * True if some path is covered by both keys. Exact for every key parsePathKey accepts:
 * it searches the product of the two patterns, segment by segment, for a common path.
 */
export function pathsOverlap(a: PathPattern, b: PathPattern): boolean {
  const p = a.segments;
  const q = b.segments;
  const memo = new Map<number, boolean>();

  // Can some sequence of non-empty segments match both p[i..] and q[j..]?
  // Every step advances i or j, so the recursion terminates and memo bounds it to |p|·|q|.
  const go = (i: number, j: number): boolean => {
    const id = i * (q.length + 1) + j;
    const cached = memo.get(id);
    if (cached !== undefined) return cached;
    let r: boolean;
    if (i === p.length && j === q.length) r = true;
    // `**` matches no segment, or takes one segment from the other side and stays.
    // Every segment glob matches some non-empty segment, so taking one is always possible.
    else if (i < p.length && p[i] === GLOBSTAR) r = go(i + 1, j) || (j < q.length && go(i, j + 1));
    else if (j < q.length && q[j] === GLOBSTAR) r = go(i, j + 1) || (i < p.length && go(i + 1, j));
    else if (i === p.length || j === q.length) r = false;
    else r = segmentsOverlap(p[i], q[j]) && go(i + 1, j + 1);
    memo.set(id, r);
    return r;
  };
  return go(0, 0);
}

/**
 * True if some single segment matches both segment globs (`*` and `?`, no `/`).
 * If both can only agree on the empty string, both consist only of `*` and agree on
 * every string, so a non-empty common match exists whenever this returns true.
 */
export function segmentsOverlap(g: string, h: string): boolean {
  if (!hasWildcard(g) && !hasWildcard(h)) return g === h;
  const x = Array.from(g);
  const y = Array.from(h);
  const memo = new Map<number, boolean>();
  const go = (a: number, b: number): boolean => {
    const id = a * (y.length + 1) + b;
    const cached = memo.get(id);
    if (cached !== undefined) return cached;
    let r: boolean;
    if (a === x.length && b === y.length) r = true;
    // `*` ends here, or absorbs the other side's next character (or lets the other `*` end).
    else if (a < x.length && x[a] === "*") r = go(a + 1, b) || (b < y.length && go(a, b + 1));
    else if (b < y.length && y[b] === "*") r = go(a, b + 1) || (a < x.length && go(a + 1, b));
    else if (a === x.length || b === y.length) r = false;
    else r = (x[a] === "?" || y[b] === "?" || x[a] === y[b]) && go(a + 1, b + 1);
    memo.set(id, r);
    return r;
  };
  return go(0, 0);
}

/**
 * Splits a repository-relative file path (such as a changed file in a pull request) into
 * segments, taken literally: a `*` or `[` in a file name is part of the name, not a glob.
 * Refuses only what no repository path can be: empty, absolute, or with empty, `.` or `..`
 * segments. Never throws.
 */
export function parseFilePath(path: string, opts: PathOptions = {}): { ok: true; segments: string[] } | { ok: false; reason: string } {
  if (path === "") return { ok: false, reason: "empty path" };
  path = canonicalPath(path, opts);
  if (path.startsWith("/")) return { ok: false, reason: "path must be relative" };
  const segments = path.split("/");
  for (const s of segments) {
    if (s === "") return { ok: false, reason: "empty path segment" };
    if (s === "." || s === "..") return { ok: false, reason: "'.' and '..' segments are not allowed" };
  }
  return { ok: true, segments };
}

/**
 * True if the key covers the file path, whose segments are literal (see parseFilePath).
 * For a file path this is the same as overlap, without reading globs into the file name.
 */
export function coversPath(pattern: PathPattern, path: string[]): boolean {
  const p = pattern.segments;
  const memo = new Map<number, boolean>();
  const go = (i: number, j: number): boolean => {
    const id = i * (path.length + 1) + j;
    const cached = memo.get(id);
    if (cached !== undefined) return cached;
    let r: boolean;
    if (i === p.length) r = j === path.length;
    else if (p[i] === GLOBSTAR) r = go(i + 1, j) || (j < path.length && go(i, j + 1));
    else r = j < path.length && segmentMatches(p[i], path[j]) && go(i + 1, j + 1);
    memo.set(id, r);
    return r;
  };
  return go(0, 0);
}

/**
 * True if `outer` covers every path `inner` covers (pattern containment), as when a lease on
 * `outer` must protect all of a write to `inner`. Sound: a true answer is always right. It
 * lines up each wildcard of `inner` with a wildcard of `outer` at least as broad, so a few
 * equivalent spellings it cannot line up (such as `*?` and `?*`) count as not covered: it
 * fails closed. For a literal path it agrees with coversPath.
 */
export function patternCovers(outer: PathPattern, inner: PathPattern): boolean {
  const p = outer.segments;
  const q = inner.segments;
  const memo = new Map<number, boolean>();
  const go = (i: number, j: number): boolean => {
    const id = i * (q.length + 1) + j;
    const cached = memo.get(id);
    if (cached !== undefined) return cached;
    let r: boolean;
    if (i === p.length) r = j === q.length;
    // An outer `**` absorbs any run of inner segments, an inner `**` included.
    else if (p[i] === GLOBSTAR) r = go(i + 1, j) || (j < q.length && go(i, j + 1));
    // An inner `**` spans any number of segments, and only an outer `**` can match that.
    else if (j === q.length || q[j] === GLOBSTAR) r = false;
    else r = segmentCovers(p[i], q[j]) && go(i + 1, j + 1);
    memo.set(id, r);
    return r;
  };
  return go(0, 0);
}

/** True if segment glob `g` matches every segment that segment glob `h` matches. Sound, as patternCovers. */
function segmentCovers(g: string, h: string): boolean {
  if (!hasWildcard(g)) return g === h;
  const x = Array.from(g);
  const y = Array.from(h);
  const memo = new Map<number, boolean>();
  const go = (a: number, b: number): boolean => {
    const id = a * (y.length + 1) + b;
    const cached = memo.get(id);
    if (cached !== undefined) return cached;
    let r: boolean;
    if (a === x.length) r = b === y.length;
    // `*` absorbs any run of the other side, wildcards included.
    else if (x[a] === "*") r = go(a + 1, b) || (b < y.length && go(a, b + 1));
    // The other side's `*` can match any number of characters; only a `*` covers that.
    else if (b === y.length || y[b] === "*") r = false;
    // `?` covers one literal or `?`; a literal covers only itself (`?` is never literal in a key).
    else r = (x[a] === "?" || x[a] === y[b]) && go(a + 1, b + 1);
    memo.set(id, r);
    return r;
  };
  return go(0, 0);
}

/** True if a segment glob (`*`, `?`) matches a literal segment. */
function segmentMatches(glob: string, literal: string): boolean {
  if (!hasWildcard(glob)) return glob === literal;
  const g = Array.from(glob);
  const s = Array.from(literal);
  const memo = new Map<number, boolean>();
  const go = (a: number, b: number): boolean => {
    const id = a * (s.length + 1) + b;
    const cached = memo.get(id);
    if (cached !== undefined) return cached;
    let r: boolean;
    if (a === g.length) r = b === s.length;
    else if (g[a] === "*") r = go(a + 1, b) || (b < s.length && go(a, b + 1));
    else r = b < s.length && (g[a] === "?" || g[a] === s[b]) && go(a + 1, b + 1);
    memo.set(id, r);
    return r;
  };
  return go(0, 0);
}

/**
 * True if every path under prefix `a` sorts before every path under prefix `b`, in the
 * order that compares segment by segment and puts a directory just before its contents.
 * False when one prefix contains the other, because their subtrees then overlap.
 */
export function subtreeBefore(a: string[], b: string[]): boolean {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    if (a[i] !== b[i]) return a[i] < b[i];
  }
  return false;
}

/** Orders two `path:` keys segment by segment (a directory sorts before its contents). */
export function comparePathKeys(a: string, b: string, opts: PathOptions = {}): number {
  const x = pathSegments(canonicalPath(a, opts));
  const y = pathSegments(canonicalPath(b, opts));
  const n = Math.min(x.length, y.length);
  for (let i = 0; i < n; i++) {
    if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
  }
  return x.length - y.length;
}

function pathSegments(key: string): string[] {
  const body = key.slice(PATH_PREFIX.length);
  return (body.endsWith("/") ? body.slice(0, -1) : body).split("/");
}
