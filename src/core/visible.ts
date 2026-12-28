// Which characters people can see, and how to show text that has others (docs/issues/011, issue 156).
//
// The input rules (limits.ts), the text shown to people and the `alm` command all use this one list. No imports, and only
// syntax that Node can strip: the command line runs this file as it is.

// C0 and C1 controls (tab and newline included), DEL, and the Unicode line and paragraph separators.
const CONTROL = "\\u0000-\\u001F\\u007F-\\u009F\\u2028\\u2029";
// Characters that people do not see, which can hide text or make it read differently from what it is (issue 156): what
// Unicode says to show as nothing (zero-width characters, most bidi controls, tags, variation selectors), and the other
// format controls. The exceptions are signs that show, such as the Arabic number sign.
const HIDDEN = "[\\p{Default_Ignorable_Code_Point}\\p{Cf}]--[\\u0600-\\u0605\\u06DD\\u070F\\u0890\\u0891\\u08E2\\u{110BD}\\u{110CD}]";
const SURROGATE = "\\uD800-\\uDFFF"; // with the `v` flag, only an unpaired one
/** One refused character, or a black flag with the tags after it, which `isEmoji` looks at as a whole. */
const SUSPECT = `\\u{1F3F4}[\\u{E0020}-\\u{E007F}]+|[${CONTROL}${SURROGATE}[${HIDDEN}]]`;
const ANY_SUSPECT = new RegExp(SUSPECT, "gv");
const IS_CONTROL = new RegExp(`^[${CONTROL}]$`, "v");
const IS_SURROGATE = new RegExp(`^[${SURROGATE}]$`, "v");
// Unicode's own lists. The one of joined emoji is left out: joiners are refused (issue 162).
const EMOJI = new RegExp("^[\\p{Basic_Emoji}\\p{Emoji_Keycap_Sequence}\\p{RGI_Emoji_Tag_Sequence}]$", "v");
/**
 * The same rule in one regular expression, for the dashboard's script: a match is an ordinary emoji, or in group 1 a
 * character that textProblem refuses. Flags `gv`. It is slower than the functions below on long hostile text.
 */
export const EMOJI_OR_REFUSED = `\\p{RGI_Emoji_Tag_Sequence}(?![\\u{E0020}-\\u{E007F}])|[\\p{Basic_Emoji}\\p{Emoji_Keycap_Sequence}]|([${CONTROL}${SURROGATE}[${HIDDEN}]])`;

/** Whether a suspect at `at` is the unseen part of an ordinary emoji, such as the U+FE0F of a red heart or of a keycap. */
function isEmoji(suspect: string, at: number, text: string): boolean {
  if (suspect.startsWith("\u{1F3F4}")) return EMOJI.test(suspect);
  if (suspect !== "\uFE0F" || at === 0) return false;
  const pair = /[\uDC00-\uDFFF]/.test(text[at - 1]) && at > 1 ? 2 : 1;
  const before = text.slice(at - pair, at + 1);
  return EMOJI.test(before) || EMOJI.test(before + (text[at + 1] ?? ""));
}

/** `text` with every character that textProblem refuses replaced. */
function replaceRefused(text: string, by: (char: string) => string): string {
  return text.replace(ANY_SUSPECT, (suspect, at: number) => {
    if (isEmoji(suspect, at, text)) return suspect;
    const [first, ...tags] = suspect;
    return tags.length > 0 ? first + tags.map(by).join("") : by(suspect);
  });
}

const codePoint = (char: string): string => `U+${char.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}`;

/**
 * Why a string is not acceptable coordination text, or undefined if it is. All agent text is one line of visible
 * characters: no controls, nothing that people do not see except inside an ordinary emoji, valid UTF-16.
 */
export function textProblem(value: string): string | undefined {
  for (const m of value.matchAll(ANY_SUSPECT)) {
    if (isEmoji(m[0], m.index, value)) continue;
    const char = [...m[0]].at(m[0].startsWith("\u{1F3F4}") ? 1 : 0)!;
    if (IS_CONTROL.test(char)) return `control characters are not allowed (${codePoint(char)})`;
    if (IS_SURROGATE.test(char)) return "invalid Unicode (unpaired surrogate)";
    return `invisible or direction-changing characters are not allowed (${codePoint(char)})`;
  }
  return undefined;
}

/** Whether nothing of `text` can be seen: only spaces, the empty braille cell, or characters that textProblem refuses. */
export const isBlank = (text: string): boolean => /^[\s\u2800]*$/.test(visibleText(text));

/** Free text, with every character textProblem refuses replaced by a space: for showing text from outside, such as GitHub's. */
export const visibleText = (text: string): string => replaceRefused(text, () => " ");

/** A ledger detail can name a key, so what is hidden in it is marked, not only taken out: no key then reads as another one. */
export const visibleDetail = (text: string): string => replaceRefused(text, (c) => (IS_CONTROL.test(c) ? " " : "\0")).replace(/\0+/g, "<hidden>");

/**
 * A key or a file name for people to read, with each refused character as its code, such as `<U+00AD>`. A key is never
 * cleaned: it would read as another one. Say next to it that codes are shown (`!== key`): a key can hold such text itself.
 */
export const markedKey = (key: string): string => replaceRefused(key, (c) => `<${codePoint(c)}>`);

/** JSON in which nothing is hidden: the characters textProblem refuses are escaped, so every value stays exactly the same. */
export function visibleJson(value: unknown, indent?: number): string {
  // JSON has no raw line break inside a string, so one found here is from the indenting.
  const escape = (c: string) => c === "\n" ? c : Array.from({ length: c.length }, (_, i) => `\\u${c.charCodeAt(i).toString(16).padStart(4, "0")}`).join("");
  return replaceRefused(JSON.stringify(value, null, indent) ?? "", escape);
}

/** The first `max` characters of `text`, or fewer: an emoji made of several is not cut in two. */
export function cutText(text: string, max: number): string {
  const chars = [...text];
  if (chars.length <= max) return text;
  let end = max;
  while (end > 0 && /^[\uFE0F\u20E3\u{E0020}-\u{E007F}\p{Emoji_Modifier}]$/u.test(chars[end])) end--;
  return chars.slice(0, end || max).join("");
}
