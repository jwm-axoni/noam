// A passage as one short line of plain text: what the web Ask shows under a
// cited section (#204), and what the web matches against the page it opens to
// light the passage. ONE contract for both sides (the server cuts the excerpt,
// the web compares a block's text with it), so a change here changes both.
//
// Markdown markers are dropped, not rendered: links and images keep their
// text, emphasis, code ticks, list and quote markers, callout types, `^id`
// anchors, `%%comments%%` and HTML tags go, and every run of whitespace is one
// space. It is a reading aid, never a source of truth: nothing here is sent to
// a model or written anywhere.

/** Characters an excerpt holds at most, the ellipsis included. */
export const EXCERPT_MAX_CHARS = 160;

/** Markdown as one line of plain words. */
export function plainLine(markdown) {
  return String(markdown ?? "")
    .replace(/%%[\s\S]*?%%/g, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/^\s*(```|~~~).*$/gm, " ")
    .replace(/^\s*\$\$\s*$/gm, " ")
    .replace(/!\[\[([^\]|]*)(?:\|[^\]]*)?\]\]/g, " ")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[\[([^\]|]*)\|([^\]]*)\]\]/g, "$2")
    .replace(/\[\[([^\]]*)\]\]/g, (_, t) => t.replace(/#\^?/, " "))
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/<[^>\n]+>/g, " ")
    .replace(/^\s*>\s?\[![^\]]*\][+-]?/gm, " ")
    .replace(/^\s*(?:>\s?)+/gm, " ")
    .replace(/^\s*#{1,6}\s+/gm, " ")
    .replace(/^\s*(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?/gm, " ")
    .replace(/^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)*\|?\s*$/gm, " ")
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
  const line = plainLine(markdown);
  if (!line) return null;
  if (line.length <= max) return line;
  const room = line.slice(0, max - 1);
  const at = room.lastIndexOf(" ");
  return `${(at > max / 2 ? room.slice(0, at) : room).replace(/[\s,;:.–—-]+$/, "")}…`;
}
