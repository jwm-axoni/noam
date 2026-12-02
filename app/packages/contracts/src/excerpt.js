// A passage as one short line of plain text: what the web Ask shows under a
// cited section (#204), and what the web matches against the page it opens to
// light the passage. ONE contract for both sides (the server cuts the excerpt,
// the web compares the page's text with it), so a change here changes both.
//
// Markdown markers are dropped, not rendered: links and images keep their
// text, emphasis, code ticks, list and quote markers, callout types, `^id`
// anchors, `%%comments%%` and HTML tags go, and every run of whitespace is one
// space. It is a reading aid, never a source of truth: nothing here is sent to
// a model or written anywhere.
//
// Every step is linear in its input (no pattern can rescan the rest of a line
// from each unmatched bracket), and callers cut what they hand it to
// `EXCERPT_SCAN_CHARS` first.

export { headingText } from "./chunks.js";

/** Characters an excerpt holds at most, the ellipsis included. */
export const EXCERPT_MAX_CHARS = 160;

/** Characters of a passage (or of one block of a page) ever read to make or match an excerpt. */
export const EXCERPT_SCAN_CHARS = 8000;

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

/** Markdown as one line of plain words. */
export function plainLine(markdown) {
  const text = removeSpans(removeSpans(String(markdown ?? ""), "%%", "%%"), "<!--", "-->");
  return text
    .split("\n")
    .map(lineText)
    .join("\n")
    .replace(/!\[\[[^[\]|\n]*(?:\|[^[\]\n]*)?\]\]/g, " ")
    .replace(/!\[([^[\]\n]*)\]\([^()\n]*\)/g, "$1")
    .replace(/\[\[[^[\]|\n]*\|([^[\]\n]*)\]\]/g, "$1")
    .replace(/\[\[([^[\]\n]*)\]\]/g, (_, t) => t.replace(/#\^?/, " "))
    .replace(/\[([^[\]\n]*)\]\([^()\n]*\)/g, "$1")
    .replace(/<[^<>\n]+>/g, " ")
    .replace(/\|/g, " ")
    .replace(/(^|\s)\^[A-Za-z0-9-]+(?=\s|$)/g, "$1")
    .replace(/(\*\*|__|~~|==)/g, "")
    .replace(/(^|[\s(])[*_]+(?=\S)|(?<=\S)[*_]+(?=[\s).,;:!?]|$)/g, "$1")
    .replace(/`+/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * A passage's excerpt: its first words as one plain line, at most `max`
 * characters, cut at a word with an ellipsis. Null when nothing is left
 * (a passage of only an image or a fence marker).
 */
export function passageExcerpt(markdown, max = EXCERPT_MAX_CHARS) {
  const line = plainLine(String(markdown ?? "").slice(0, EXCERPT_SCAN_CHARS));
  if (!line) return null;
  if (line.length <= max) return line;
  const room = line.slice(0, max - 1);
  const at = room.lastIndexOf(" ");
  return `${(at > max / 2 ? room.slice(0, at) : room).replace(/[\s,;:.–—-]+$/, "")}…`;
}

/** An excerpt as compared with a page's text: its ellipsis gone. Null for none. */
export function excerptBody(excerpt) {
  if (typeof excerpt !== "string") return null;
  const body = excerpt.replace(/…$/, "").trim();
  return body ? body : null;
}
