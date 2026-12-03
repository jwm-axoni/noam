// A passage as one short line of plain text: what the web Ask shows under a
// cited section (#204), and what the web reads the page it opens with to light
// the passage. ONE contract for both sides (the server cuts the excerpt of a
// chunk, the web reads the section with the same `plainLine` and looks for
// where the same `cutExcerpt` could have cut it), so a change here changes both.
//
// Markdown markers are dropped, not rendered: links and images keep their
// text, emphasis, code ticks, list and quote markers, callout types, `^id`
// anchors, `%%comments%%` and HTML tags go, and every run of whitespace is one
// space. It is a reading aid, never a source of truth: nothing here is sent to
// a model or written anywhere.
//
// Every step is linear in its input: hand-written left-to-right passes, plus
// anchored checks of one line's start. `plainLine` reads at most
// `PLAIN_LINE_MAX_CHARS` of what it is given.

export { headingText } from "./chunks.js";

/** Characters an excerpt holds at most, the ellipsis included. */
export const EXCERPT_MAX_CHARS = 160;

/** Text with every `open … close` span replaced by a space; an unclosed opener is left as text. */
function removeSpans(text, open, close) {
  let out = "";
  let at = 0;
  for (;;) {
    const a = text.indexOf(open, at);
    if (a < 0) break;
    const b = text.indexOf(close, a + open.length);
    if (b < 0) break;
    out += `${text.slice(at, a)} `;
    at = b + close.length;
  }
  return out + text.slice(at);
}

const FENCE_LINE_RE = /^[ \t]*(?:```|~~~)/;
const MATH_LINE_RE = /^[ \t]*\$\$[ \t]*$/;
const CALLOUT_RE = /^[ \t]*>[ \t]?\[![^\]\n]*\][+-]?/;
const QUOTE_RE = /^(?:[ \t]*>[ \t]?)+/;
const HEADING_RE = /^[ \t]*#{1,6}[ \t]+/;
const ITEM_RE = /^[ \t]*(?:[-*+]|\d{1,9}[.)])[ \t]+(?:\[[ xX]\][ \t]+)?/;
const DELIM_ROW_RE = /^[ \t|:-]+$/;

/** One line's block markers removed (fence and `$$` lines, delimiter rows, callouts, quotes, headings, list markers). */
function lineText(line) {
  if (FENCE_LINE_RE.test(line) || MATH_LINE_RE.test(line)) return "";
  if (DELIM_ROW_RE.test(line) && line.includes("---")) return "";
  return line.replace(CALLOUT_RE, " ").replace(QUOTE_RE, " ").replace(HEADING_RE, " ").replace(ITEM_RE, " ");
}

// The inline steps, each one left-to-right pass by hand (no pattern that can
// rescan). Each pass gives exactly what its regular expression did before
// (`excerpt.test` pins a table of Markdown), in the same order:
//   1. `![[embed]]`            → a space
//   2. `![alt](src)`           → alt
//   3. `[[page|alias]]`        → alias
//   4. `[[page#heading]]`      → "page heading"
//   5. `[text](href)`          → text
//   6. `<tag …>`               → a space
//   7. `|`                     → a space
//   8. ` ^block-id` (ends a word run) → gone
//   9. `**`, `__`, `~~`, `==`  → gone
//  10. a run of `*`/`_` opening or closing a word → gone
//  11. backticks              → gone
//  12. whitespace runs        → one space, trimmed

/** JavaScript's `\s`, as a set of UTF-16 code units. */
const SPACE = new Set([9, 10, 11, 12, 13, 32, 0xa0, 0x1680, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000, 0xfeff]);
for (let c = 0x2000; c <= 0x200a; c++) SPACE.add(c);
const isSpace = (s, i) => i >= 0 && i < s.length && SPACE.has(s.charCodeAt(i));

/** One left-to-right rewrite: at each index `at(i)` gives `[end, replacement]` or null (the character is kept). */
function rewrite(s, at) {
  let out = "";
  let kept = 0;
  let i = 0;
  while (i < s.length) {
    const hit = at(i);
    if (hit) {
      out += s.slice(kept, i) + hit[1];
      i = kept = hit[0];
    } else i++;
  }
  return out + s.slice(kept);
}

/** The end of the run of characters not in `stop` from `i`. */
function runUntil(s, i, stop) {
  while (i < s.length && !stop.includes(s[i])) i++;
  return i;
}

/** `[inner](href)` from `open` (the `[`): [end, inner] or null. */
function linkAt(s, open) {
  const close = runUntil(s, open + 1, "[]\n");
  if (s[close] !== "]" || s[close + 1] !== "(") return null;
  const end = runUntil(s, close + 2, "()\n");
  return s[end] === ")" ? [end + 1, s.slice(open + 1, close)] : null;
}

function inlineText(s) {
  // 1. ![[embed]] and ![[embed|size]]
  s = rewrite(s, (i) => {
    if (s[i] !== "!" || s[i + 1] !== "[" || s[i + 2] !== "[") return null;
    let j = runUntil(s, i + 3, "[]|\n");
    if (s[j] === "|") j = runUntil(s, j + 1, "[]\n");
    return s[j] === "]" && s[j + 1] === "]" ? [j + 2, " "] : null;
  });
  // 2. ![alt](src)
  s = rewrite(s, (i) => (s[i] === "!" && s[i + 1] === "[" ? linkAt(s, i + 1) : null));
  // 3. [[page|alias]]
  s = rewrite(s, (i) => {
    if (s[i] !== "[" || s[i + 1] !== "[") return null;
    const bar = runUntil(s, i + 2, "[]|\n");
    if (s[bar] !== "|") return null;
    const end = runUntil(s, bar + 1, "[]\n");
    return s[end] === "]" && s[end + 1] === "]" ? [end + 2, s.slice(bar + 1, end)] : null;
  });
  // 4. [[page]], its first `#` or `#^` a space
  s = rewrite(s, (i) => {
    if (s[i] !== "[" || s[i + 1] !== "[") return null;
    const end = runUntil(s, i + 2, "[]\n");
    if (s[end] !== "]" || s[end + 1] !== "]") return null;
    const inner = s.slice(i + 2, end);
    const h = inner.indexOf("#");
    return [end + 2, h < 0 ? inner : `${inner.slice(0, h)} ${inner.slice(inner[h + 1] === "^" ? h + 2 : h + 1)}`];
  });
  // 5. [text](href)
  s = rewrite(s, (i) => (s[i] === "[" ? linkAt(s, i) : null));
  // 6. <tag …>
  s = rewrite(s, (i) => {
    if (s[i] !== "<") return null;
    const end = runUntil(s, i + 1, "<>\n");
    return end > i + 1 && s[end] === ">" ? [end + 1, " "] : null;
  });
  // 7. table pipes
  s = s.split("|").join(" ");
  // 8. a block anchor that starts the text or follows whitespace and ends its word run
  const idChar = (c) => (c >= "A" && c <= "Z") || (c >= "a" && c <= "z") || (c >= "0" && c <= "9") || c === "-";
  s = rewrite(s, (i) => {
    const tryFrom = (caret, keep) => {
      if (s[caret] !== "^") return null;
      let j = caret + 1;
      while (j < s.length && idChar(s[j])) j++;
      return j > caret + 1 && (j === s.length || isSpace(s, j)) ? [j, keep] : null;
    };
    return (i === 0 ? tryFrom(0, "") : null) ?? (isSpace(s, i) ? tryFrom(i + 1, s[i]) : null);
  });
  // 9. paired markers
  s = rewrite(s, (i) => {
    const c = s[i];
    return (c === "*" || c === "_" || c === "~" || c === "=") && s[i + 1] === c ? [i + 2, ""] : null;
  });
  // 10. emphasis runs: one opening a word (at the start, or after whitespace or `(`), or closing one
  const mark = (c) => c === "*" || c === "_";
  const runEnd = new Array(s.length + 1).fill(0);
  runEnd[s.length] = s.length;
  for (let k = s.length - 1; k >= 0; k--) runEnd[k] = mark(s[k]) ? runEnd[k + 1] : k;
  const closes = (c) => c === undefined || SPACE.has(c.charCodeAt(0)) || ").,;:!?".includes(c);
  s = rewrite(s, (i) => {
    const opening = (start, keep) => {
      if (!mark(s[start])) return null;
      const end = runEnd[start];
      if (end < s.length && !isSpace(s, end)) return [end, keep];
      return end - start >= 2 ? [end - 1, keep] : null;
    };
    const open =
      (i === 0 ? opening(0, "") : null) ?? (isSpace(s, i) || s[i] === "(" ? opening(i + 1, s[i]) : null);
    if (open) return open;
    if (i > 0 && !isSpace(s, i - 1) && mark(s[i]) && closes(s[runEnd[i]])) return [runEnd[i], ""];
    return null;
  });
  // 11. code ticks
  s = s.split("`").join("");
  // 12. whitespace
  let out = "";
  let i = 0;
  while (i < s.length) {
    while (i < s.length && SPACE.has(s.charCodeAt(i))) i++;
    const word = i;
    while (i < s.length && !SPACE.has(s.charCodeAt(i))) i++;
    if (i > word) out += (out ? " " : "") + s.slice(word, i);
  }
  return out;
}

/** Characters of Markdown `plainLine` reads at most (a section of a long page fits; anything past it is left out). */
export const PLAIN_LINE_MAX_CHARS = 200_000;

/** Markdown as one line of plain words, in time linear in its length. */
export function plainLine(markdown) {
  const text = removeSpans(removeSpans(String(markdown ?? "").slice(0, PLAIN_LINE_MAX_CHARS), "%%", "%%"), "<!--", "-->");
  return inlineText(text.split("\n").map(lineText).join("\n"));
}

/**
 * A passage's excerpt: its first words as one plain line, at most `max`
 * characters, cut at a word with an ellipsis. Null when nothing is left
 * (a passage of only an image or a fence marker).
 */
export function passageExcerpt(markdown, max = EXCERPT_MAX_CHARS) {
  const line = plainLine(markdown);
  return line ? cutExcerpt(line, max) : null;
}

/**
 * A plain line as an excerpt: the line itself when it fits in `max` characters, else its first words cut
 * at a word (a hard cut when no space falls past the middle) with an ellipsis. The one definition of the
 * cut, for the server's excerpt and the web's reading of it (#256).
 */
export function cutExcerpt(line, max = EXCERPT_MAX_CHARS) {
  if (line.length <= max) return line;
  const room = line.slice(0, max - 1);
  const at = room.lastIndexOf(" ");
  return `${(at > max / 2 ? room.slice(0, at) : room).replace(/[\s,;:.–—-]+$/, "")}…`;
}
