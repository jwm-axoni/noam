/**
 * Passage chunks of a note — the one structural chunker shared by the server's
 * passage index (`note_chunks`) and, later, any client that quotes a passage.
 *
 * Pure and dependency-free apart from the block parser (`./blocks.js`), so it
 * runs the same in Node and the browser.
 *
 *   - Frontmatter is never chunk text. Its `type`, `tags` and `aliases` come
 *     back as `metadata`.
 *   - A heading starts a section; a section never shares a chunk with another.
 *     Each chunk carries its heading path ("Page › Section › Subsection").
 *   - A long section is packed into balanced chunks of at most `maxTokens`,
 *     each after the first starting with a short overlap from the tail of the
 *     one before.
 *   - A table, code block, math block, HTML block, blockquote (callouts
 *     included) or `%%` comment is never split, even when it alone is over the
 *     limit. An oversized paragraph or list is split at item, then sentence,
 *     then word boundaries.
 *   - Chunk ids are stable: `b:<id>` when the chunk holds a block with an
 *     Obsidian `^id` (the section heading's first), otherwise `h:<hash>` of
 *     the in-page heading path and the chunk's own text (not the page title,
 *     not the overlap). Editing one section leaves every other chunk's id and
 *     `contentHash` alone, so a caller can keep their embeddings.
 *
 * Tokens are estimated as characters / 4, which is close for English prose
 * and conservative for code; an exact count would need a model's tokenizer.
 * Offsets are JS string (UTF-16) indices into the original text.
 */

import { parseBlocks } from "./blocks.js";

/** Bump when chunk boundaries, ids or text change shape, so stored chunks are redone. */
export const CHUNKER_VERSION = 2;
export const CHUNK_MAX_TOKENS = 500;
export const CHUNK_OVERLAP_TOKENS = 50;
export const HEADING_SEPARATOR = " › ";

const CHARS_PER_TOKEN = 4;
/** Kinds that are one unit of meaning: never split across chunks. */
const ATOMIC_KINDS = new Set(["table", "code", "math", "html", "blockquote", "comment"]);
/** A `^id` anchor at the end of a line, or a line that is only one. */
const LINE_END_ID_RE = /(?:^|[ \t])\^[A-Za-z0-9-]+[ \t]*$/gm;
const ATX_PREFIX_RE = /^ {0,3}#{1,6}(?:[ \t]+|$)/;
const ATX_CLOSE_RE = /[ \t]+#+[ \t]*$/;
const TOP_ITEM_RE = /^ {0,3}(?:[-*+]|\d{1,9}[.)])(?:[ \t]|$)/;
const SENTENCE_END_RE = /[.!?…。！？]["')\]]*\s+/g;

export function estimateTokens(text) {
  return Math.ceil(text.length / CHARS_PER_TOKEN);
}

/** The text an embedder should see: the heading path, a blank line, the chunk. */
export function embeddingTextOf(headingPath, text) {
  const path = headingPath.join(HEADING_SEPARATOR);
  return path ? `${path}\n\n${text}` : text;
}

// ── hashing (sync, no crypto: ids, not security) ────────────────────────────

function cyrb53(str, seed) {
  let h1 = 0xdeadbeef ^ seed;
  let h2 = 0x41c6ce57 ^ seed;
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(16).padStart(14, "0");
}

/** 24 hex characters (96 bits) of a deterministic hash of `str`. */
export function chunkHash(str) {
  return (cyrb53(str, 0) + cyrb53(str, 0x9e3779b9)).slice(0, 24);
}

// ── frontmatter metadata ────────────────────────────────────────────────────

function unquote(v) {
  const t = v.trim();
  if (t.length >= 2 && ((t[0] === '"' && t.at(-1) === '"') || (t[0] === "'" && t.at(-1) === "'"))) {
    return t.slice(1, -1).trim();
  }
  return t;
}

function scalarList(raw) {
  const v = raw.trim();
  if (v === "" || v === "~" || v === "null") return [];
  if (v.startsWith("[") && v.endsWith("]")) {
    return v
      .slice(1, -1)
      .split(",")
      .map(unquote)
      .filter(Boolean);
  }
  return [unquote(v)].filter(Boolean);
}

/**
 * `type`, `tags` and `aliases` from a frontmatter block (`---` lines included
 * or not). Reads the flat subset Noam writes: `key: value`, `key: [a, b]` and
 * `key:` followed by `- item` lines. Tags lose a leading `#`; a scalar `tags`
 * value is split on commas and spaces, as Obsidian reads it.
 */
export function frontmatterMetadata(frontmatterText) {
  const out = { type: null, types: [], tags: [], aliases: [] };
  if (!frontmatterText) return out;
  const lines = frontmatterText.split(/\r?\n/);
  const values = new Map();
  let listKey = null;
  for (const line of lines) {
    if (/^(?:---|\.\.\.)[ \t]*$/.test(line)) {
      listKey = null;
      continue;
    }
    const item = /^[ \t]*-[ \t]+(.*)$/.exec(line);
    if (item && listKey) {
      values.get(listKey).push(...scalarList(item[1]));
      continue;
    }
    const kv = /^([A-Za-z_][\w-]*)[ \t]*:(?:[ \t]+(.*)|[ \t]*)$/.exec(line);
    if (kv) {
      const key = kv[1].toLowerCase();
      const raw = kv[2] ?? "";
      if (!values.has(key)) values.set(key, []);
      if (raw.trim() === "") listKey = key;
      else {
        listKey = null;
        values.get(key).push(...scalarList(raw));
      }
      continue;
    }
    if (!/^[ \t]/.test(line)) listKey = null;
  }
  const uniq = (xs) => [...new Set(xs)];
  out.types = uniq(values.get("type") ?? []);
  out.type = out.types[0] ?? null;
  out.tags = uniq(
    (values.get("tags") ?? values.get("tag") ?? [])
      .flatMap((t) => t.split(/[,\s]+/))
      .map((t) => t.replace(/^#/, ""))
      .filter(Boolean),
  );
  out.aliases = uniq(values.get("aliases") ?? values.get("alias") ?? []);
  return out;
}

// ── units ───────────────────────────────────────────────────────────────────

/** Kinds whose text is literal: a line-end `^x` there is content (`a ^mask`), not an anchor. */
const LITERAL_KINDS = new Set(["code", "math", "html", "comment"]);
const BARE_ANCHOR_LINE_RE = /^ {0,3}\^[A-Za-z0-9-]+[ \t]*$/;
/** Leading container markers of a line nested in a list item or quote: indentation, `>`, `- `, `1. `. */
const CONTAINER_PREFIX_RE = /^[ \t]*(?:(?:>|(?:[-*+]|\d{1,9}[.)])(?=[ \t]))[ \t]*)*/;
const FENCE_RE = /^(`{3,}|~{3,})/;
/** A table's delimiter row, with or without outer pipes (`--- | ---`, `| :-- |`). */
const DELIM_ROW_RE = /^\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/;
const QUOTE_LINE_RE = /^[ \t]*(?:(?:[-*+]|\d{1,9}[.)])[ \t]+)*>/;

/** A line with its list-marker and quote prefixes removed. */
function innerLine(line) {
  return line.slice(CONTAINER_PREFIX_RE.exec(line)[0].length);
}

/**
 * A line with only its continuation prefix removed: indentation and `>`. Inside
 * an open fence a `- ` is the fence's text, never a new list item, so a literal
 * `- ```` line does not close it.
 */
function continuationInner(line) {
  return line.replace(/^[ \t]*(?:>[ \t]*)*/, "");
}

/**
 * Follows fences and `$$` blocks line by line, seeing through the list marker
 * or `>` a nested one starts after (`- ```js`, `> ~~~`, `- $$`). `step(line)`
 * says whether that line is part of one (opener and closer included);
 * `inside()` whether one is open before the next line.
 */
function literalTracker() {
  let fence = null;
  let math = false;
  return {
    inside: () => fence !== null || math,
    step(line) {
      if (fence) {
        const inner = continuationInner(line);
        const f = FENCE_RE.exec(inner);
        if (f && f[1][0] === fence[0] && f[1].length >= fence.length && inner.slice(f[1].length).trim() === "") fence = null;
        return true;
      }
      const inner = innerLine(line);
      if (math) {
        if (inner.includes("$$")) math = false;
        return true;
      }
      const f = FENCE_RE.exec(inner);
      if (f) {
        fence = f[1];
        return true;
      }
      if (inner.startsWith("$$")) {
        if (!inner.slice(2).includes("$$")) math = true;
        return true;
      }
      return false;
    },
  };
}

/**
 * Remove Markdown block anchors from a unit's text. Literal blocks keep every
 * line but a trailing standalone `^id` line (the parser joins a block's own id
 * line to it); elsewhere line-end anchors go, except on the lines of a fence
 * or `$$` nested in a list item or quote.
 */
function stripAnchors(text, kind = "paragraph") {
  const lines = text.split("\n");
  if (LITERAL_KINDS.has(kind)) {
    while (lines.length > 1 && BARE_ANCHOR_LINE_RE.test(lines.at(-1))) lines.pop();
    while (lines.length > 1 && lines.at(-1).trim() === "") lines.pop();
    return lines.join("\n").trim();
  }
  const literal = literalTracker();
  const out = lines.map((line) => (literal.step(line) ? line : line.replace(LINE_END_ID_RE, "")));
  return out.join("\n").replace(/\n{2,}$/g, "\n").trim();
}

/**
 * A heading block's text as every heading path names it: the `#` markers, a
 * closing `##` run and `^id` anchors gone, a setext heading's lines joined.
 * The web finds a cited section by comparing its own headings through this
 * same function (`@noam/contracts/excerpt` re-exports it).
 */
export function headingText(block) {
  const lines = block.text.split(/\r?\n/);
  if (ATX_PREFIX_RE.test(lines[0])) {
    return stripAnchors(lines[0].replace(ATX_PREFIX_RE, "").replace(ATX_CLOSE_RE, ""));
  }
  // Setext: every line but the underline.
  return stripAnchors(lines.slice(0, -1).join(" "));
}

/** A table's delimiter row, seen through a list marker's indentation (`  --- | ---`). */
function isBareDelimRow(line) {
  const inner = innerLine(line);
  return inner.includes("|") && inner.includes("-") && DELIM_ROW_RE.test(inner);
}

/** Columns of leading whitespace, a tab to the next multiple of 4. */
function indentOf(line) {
  let n = 0;
  for (const ch of line) {
    if (ch === " ") n++;
    else if (ch === "\t") n += 4 - (n % 4);
    else break;
  }
  return n;
}

/** A list item's marker and the spaces after it: their width is the item's content indent. */
const ITEM_MARKER_RE = /^[ \t]*(?:[-*+]|\d{1,9}[.)])(?:[ \t]+|$)/;

/**
 * A heading, fence, quote or thematic break (three or more of ONE of `*`, `-`,
 * `_`; `***___` is a one-cell row): a block that ends a table it meets.
 */
const TABLE_BREAK_RE =
  /^(?:#{1,6}(?:[ \t]|$)|`{3,}|~{3,}|>|\*(?:[ \t]*\*){2,}[ \t]*$|-(?:[ \t]*-){2,}[ \t]*$|_(?:[ \t]*_){2,}[ \t]*$)/;

/**
 * Does `line` end a table nested in a list item at `tableIndent`? A blank
 * line, a line less indented than the table (a sibling item, whatever it
 * holds), or a block that interrupts it ends it; a row with no `|` (one cell)
 * or one that reads like `2. cell | x` does not. A table at column 0 cannot
 * hold a list marker, so there one ends it too.
 */
function endsNestedTable(line, tableIndent) {
  if (line.trim() === "") return true;
  const indent = indentOf(line);
  if (indent < tableIndent) return true;
  if (tableIndent === 0 && TOP_ITEM_RE.test(line)) return true;
  return TABLE_BREAK_RE.test(line.trimStart());
}

/** Does this list item hold a fence, `$$` math, a table or a quote (which must stay whole)? */
function holdsAtomic(item) {
  return item.split(/\r?\n/).some((line) => {
    const inner = innerLine(line);
    return (
      FENCE_RE.test(inner) ||
      inner.startsWith("$$") ||
      QUOTE_LINE_RE.test(line) ||
      inner.startsWith("|") ||
      isBareDelimRow(line)
    );
  });
}

/**
 * [start, end) spans of `text` (relative), at most `maxChars` each where
 * possible, plus a `whole` flag on spans that may not be cut further.
 */
function atomSpans(text, kind, maxChars) {
  let spans = [];
  const whole = new Set();
  if (kind === "list") {
    // One span per top-level item, its nested lines included. A line inside a
    // fence or `$$` block, or a row of a table (a `2. cell | x` row is a cell,
    // not an item), never starts an item, and an item holding one of those (or
    // a quote) is never cut inside.
    let itemStart = 0;
    const literal = literalTracker();
    // The open table's indentation, or -1 when none: the content indent of
    // the list item holding it, else its header or delimiter row's, whichever
    // is least (a delimiter row may carry extra spaces).
    let tableIndent = -1;
    let itemContent = -1;
    let prevHasPipe = false;
    let prevIndent = 0;
    let pos = 0;
    while (pos <= text.length) {
      const nl = text.indexOf("\n", pos);
      const raw = text.slice(pos, nl === -1 ? text.length : nl);
      const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
      const literalLine = literal.inside();
      if (tableIndent >= 0 && (literalLine || endsNestedTable(line, tableIndent))) tableIndent = -1;
      const table = tableIndent >= 0;
      if (!literalLine && !table && pos > 0 && TOP_ITEM_RE.test(line)) {
        spans.push([itemStart, pos - 1]);
        itemStart = pos;
      }
      if (!literalLine && !table) {
        const marker = ITEM_MARKER_RE.exec(line);
        if (marker) itemContent = indentOf(marker[0].replace(/[^ \t]/g, " "));
      }
      if (!literalLine && !table && prevHasPipe && isBareDelimRow(line)) {
        const rows = Math.min(indentOf(line), prevIndent);
        tableIndent = itemContent >= 0 ? Math.min(itemContent, rows) : rows;
      }
      prevHasPipe = !literalLine && line.includes("|");
      prevIndent = indentOf(line);
      literal.step(line);
      if (nl === -1) break;
      pos = nl + 1;
    }
    spans.push([itemStart, text.length]);
    spans.forEach(([s, e], i) => {
      if (holdsAtomic(text.slice(s, e))) whole.add(i);
    });
  } else {
    let start = 0;
    SENTENCE_END_RE.lastIndex = 0;
    for (let m = SENTENCE_END_RE.exec(text); m; m = SENTENCE_END_RE.exec(text)) {
      const end = m.index + m[0].length;
      spans.push([start, end]);
      start = end;
    }
    if (start < text.length) spans.push([start, text.length]);
  }
  // Anything still too big: words, then hard cuts that never halve a surrogate pair.
  const out = [];
  for (const [i, [s, e]] of spans.entries()) {
    if (e - s <= maxChars || whole.has(i)) {
      out.push([s, e]);
      continue;
    }
    const wordRe = /\S+\s*/g;
    wordRe.lastIndex = s;
    let ws = s;
    for (let m = wordRe.exec(text); m && m.index < e; m = wordRe.exec(text)) {
      const we = Math.min(e, m.index + m[0].length);
      if (we - m.index > maxChars) {
        if (m.index > ws) out.push([ws, m.index]);
        let p = m.index;
        while (p < we) {
          let q = Math.min(we, p + maxChars);
          const c = text.charCodeAt(q - 1);
          if (q < we && c >= 0xd800 && c <= 0xdbff) q--;
          out.push([p, q]);
          p = q;
        }
        ws = we;
      } else {
        out.push([ws, we]);
        ws = we;
      }
      if (we >= e) break;
    }
    if (ws < e) out.push([ws, e]);
  }
  spans = out.filter(([s, e]) => e > s);
  return spans;
}

/** A section's body as packable units (`atomic` ones never split), sized in characters. */
function unitsOf(block, maxChars) {
  const atomic = ATOMIC_KINDS.has(block.kind);
  const unit = (start, end, id) => ({ start, end, id, atomic, kind: block.kind, chars: end - start });
  if (atomic || block.text.length <= maxChars) return [unit(block.startOffset, block.endOffset, block.id)];
  const atoms = atomSpans(block.text, block.kind, maxChars);
  // Pack atoms into pieces of at most maxChars, cut from the original text.
  const pieces = [];
  let cur = null;
  for (const [s, e] of atoms) {
    if (cur && e - cur[0] > maxChars) {
      pieces.push(cur);
      cur = null;
    }
    cur = cur ? [cur[0], e] : [s, e];
  }
  if (cur) pieces.push(cur);
  return pieces.map(([s, e], i) => unit(block.startOffset + s, block.startOffset + e, i === 0 ? block.id : null));
}

/** The last ~`overlapTokens` of `text`, starting on a word. */
function tailOf(text, overlapTokens) {
  const maxChars = overlapTokens * CHARS_PER_TOKEN;
  if (text.length <= maxChars) return text;
  let cut = text.length - maxChars;
  const sentence = text.slice(cut).search(/[.!?…]\s+\S/);
  if (sentence !== -1 && sentence < maxChars / 2) cut += sentence + 1;
  const space = text.indexOf(" ", cut);
  if (space !== -1 && space < text.length - 1) cut = space + 1;
  return text.slice(cut).trim();
}

// ── chunking ────────────────────────────────────────────────────────────────

/** Characters between two packed units ("\n\n"). */
const SEP = 2;

/** The packing limits for `opts`: tokens per chunk, overlap, and the characters of units one chunk holds. */
function packing(opts) {
  const maxTokens = Math.max(16, opts.maxTokens ?? CHUNK_MAX_TOKENS);
  const overlapTokens = Math.max(0, Math.min(opts.overlapTokens ?? CHUNK_OVERLAP_TOKENS, Math.floor(maxTokens / 4)));
  // Packing is in characters of the text as it is written out: each unit, the
  // "\n\n" between units, and room for the overlap and its separator, so no
  // chunk of splittable text passes maxTokens.
  const capacity = maxTokens * CHARS_PER_TOKEN - (overlapTokens > 0 ? overlapTokens * CHARS_PER_TOKEN + SEP : 0);
  return { maxTokens, overlapTokens, capacity };
}

/**
 * The section of `blocks` that heading `h` starts (-1: the text above the first heading): its body up to the
 * next heading of any level, thematic breaks left out.
 */
function sectionAt(blocks, h) {
  const heading = h >= 0 ? blocks[h] : null;
  const body = [];
  for (let n = h + 1; n < blocks.length && blocks[n].kind !== "heading"; n++) if (blocks[n].kind !== "hr") body.push(blocks[n]);
  const next = blocks[h + 1];
  return {
    heading,
    headingLabel: heading ? headingText(heading) : undefined,
    body,
    hasChild: !!heading && !!next && next.kind === "heading" && next.headingLevel > heading.headingLevel,
  };
}

/** The units a section's chunks are packed from, in page order. */
function unitsOfSection(s, capacity) {
  const units = s.body.flatMap((b) => unitsOf(b, capacity));
  if (units.length > 0) return units;
  // A heading with nothing under it and no subsection: keep its words findable.
  if (!s.heading || s.hasChild || !s.headingLabel) return [];
  return [{ start: s.heading.startOffset, end: s.heading.endOffset, id: null, atomic: true, kind: "heading", chars: s.headingLabel.length, headingOnly: true }];
}

/** A unit's text as a chunk holds it. */
function unitText(text, s, u) {
  return u.headingOnly ? s.headingLabel : stripAnchors(text.slice(u.start, u.end), u.kind);
}

/**
 * The units one section's chunks are packed from, each with its span in `text` and its text as a chunk
 * holds it, exactly as `chunkMarkdown` packs them (a chunk's text is some of them joined by blank lines,
 * after an overlap cut from the one before). The web reads a cited passage against these (#256). `blocks`
 * is `parseBlocks(text).blocks` and `h` the section's heading among them (-1 for the text above the first
 * one). Nothing outside the section is read.
 */
export function sectionUnits(text, blocks, h, opts = {}) {
  const s = sectionAt(blocks, h);
  return unitsOfSection(s, packing(opts).capacity).map((u) => ({ start: u.start, end: u.end, text: unitText(text, s, u) }));
}

/**
 * Chunk one note's markdown.
 *
 * @param {string} text the note's whole markdown, frontmatter included
 * @param {{ title?: string | null, maxTokens?: number, overlapTokens?: number }} [opts]
 *   `title` heads every heading path (dropped when the note's first H1 says the
 *   same); it is not part of any chunk id, so a rename keeps every id.
 */
export function chunkMarkdown(text, opts = {}) {
  const { overlapTokens, capacity } = packing(opts);
  const title = (opts.title ?? "").trim();
  const parsed = parseBlocks(text);
  const metadata = frontmatterMetadata(parsed.frontmatter?.text ?? "");

  // Sections: a heading (or the preamble) and the body blocks under it.
  const blocks = parsed.blocks;
  const sections = [{ path: [], headingId: null, ...sectionAt(blocks, -1) }];
  const stack = []; // { level, text }
  for (let n = 0; n < blocks.length; n++) {
    const b = blocks[n];
    if (b.kind !== "heading") continue;
    while (stack.length && stack.at(-1).level >= b.headingLevel) stack.pop();
    const s = sectionAt(blocks, n);
    stack.push({ level: b.headingLevel, text: s.headingLabel });
    sections.push({ path: stack.map((x) => x.text).filter(Boolean), headingId: b.id, ...s });
  }

  const dropTitle = title && sections.some((s) => s.path[0]?.toLowerCase() === title.toLowerCase() && s.heading?.headingLevel === 1);
  const chunks = [];
  const usedIds = new Set();
  const uniqueId = (base) => {
    let id = base;
    for (let k = 2; usedIds.has(id); k++) id = `${base}~${k}`;
    usedIds.add(id);
    return id;
  };

  for (const s of sections) {
    const units = unitsOfSection(s, capacity);
    if (units.length === 0) continue;
    const total = units.reduce((a, u) => a + u.chars, 0) + SEP * (units.length - 1);
    const perChunk = total / Math.max(1, Math.ceil(total / capacity));
    const groups = [];
    let group = [];
    let groupChars = 0;
    for (const u of units) {
      if (group.length && (groupChars + SEP + u.chars > capacity || groupChars >= perChunk)) {
        groups.push(group);
        group = [];
        groupChars = 0;
      }
      groupChars += (group.length ? SEP : 0) + u.chars;
      group.push(u);
    }
    if (group.length) groups.push(group);

    const inPagePath = s.path;
    const fullPath = title && !(dropTitle && inPagePath[0]?.toLowerCase() === title.toLowerCase()) ? [title, ...inPagePath] : [...inPagePath];
    groups.forEach((g, gi) => {
      const own = g
        .map((u) => unitText(text, s, u))
        .filter(Boolean)
        .join("\n\n");
      if (!own) return;
      let overlap = "";
      if (gi > 0 && overlapTokens > 0) {
        const prev = groups[gi - 1].at(-1);
        const prevText = text.slice(prev.start, prev.end);
        // Never a tail cut out of a fence, math, table or quote nested in a list item.
        if (!prev.atomic && !holdsAtomic(prevText)) overlap = tailOf(stripAnchors(prevText, prev.kind), overlapTokens);
      }
      const body = overlap ? `${overlap}\n\n${own}` : own;
      const blockIds = [...(gi === 0 && s.headingId ? [s.headingId] : []), ...g.map((u) => u.id).filter(Boolean)];
      const anchor = blockIds.find((id) => !usedIds.has(`b:${id}`)) ?? null;
      const id = anchor ? uniqueId(`b:${anchor}`) : uniqueId(`h:${chunkHash(`${inPagePath.join("\n")}\n\n${own}`)}`);
      const embeddingText = embeddingTextOf(fullPath, body);
      chunks.push({
        id,
        ordinal: chunks.length,
        headingPath: fullPath,
        heading: fullPath.join(HEADING_SEPARATOR),
        blockId: anchor,
        blockIds: [...new Set(blockIds)],
        text: body,
        embeddingText,
        contentHash: chunkHash(embeddingText),
        tokens: estimateTokens(body),
        startOffset: g[0].start,
        endOffset: g.at(-1).end,
      });
    });
  }
  return { metadata, chunks };
}
