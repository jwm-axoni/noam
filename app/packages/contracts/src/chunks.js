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
export const CHUNKER_VERSION = 1;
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

function stripAnchors(text) {
  return text.replace(LINE_END_ID_RE, "").replace(/\n{2,}$/g, "\n").trim();
}

function headingText(block) {
  const lines = block.text.split(/\r?\n/);
  if (ATX_PREFIX_RE.test(lines[0])) {
    return stripAnchors(lines[0].replace(ATX_PREFIX_RE, "").replace(ATX_CLOSE_RE, ""));
  }
  // Setext: every line but the underline.
  return stripAnchors(lines.slice(0, -1).join(" "));
}

/** [start, end) spans of `text` (relative), at most `maxChars` each where possible. */
function atomSpans(text, kind, maxChars) {
  let spans = [];
  if (kind === "list") {
    // One span per top-level item, its nested lines included.
    let itemStart = 0;
    for (let nl = text.indexOf("\n"); nl !== -1; nl = text.indexOf("\n", nl + 1)) {
      const lineEnd = text.indexOf("\n", nl + 1);
      if (TOP_ITEM_RE.test(text.slice(nl + 1, lineEnd === -1 ? text.length : lineEnd))) {
        spans.push([itemStart, nl]);
        itemStart = nl + 1;
      }
    }
    spans.push([itemStart, text.length]);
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
  for (const [s, e] of spans) {
    if (e - s <= maxChars) {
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

/** A section's body as packable units (`atomic` ones never split). */
function unitsOf(block, source, maxTokens) {
  const tokens = estimateTokens(block.text);
  if (ATOMIC_KINDS.has(block.kind) || tokens <= maxTokens) {
    return [{ start: block.startOffset, end: block.endOffset, id: block.id, atomic: ATOMIC_KINDS.has(block.kind), tokens }];
  }
  const maxChars = maxTokens * CHARS_PER_TOKEN;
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
  return pieces.map(([s, e], i) => ({
    start: block.startOffset + s,
    end: block.startOffset + e,
    id: i === 0 ? block.id : null,
    atomic: false,
    tokens: estimateTokens(source.slice(block.startOffset + s, block.startOffset + e)),
  }));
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

/**
 * Chunk one note's markdown.
 *
 * @param {string} text the note's whole markdown, frontmatter included
 * @param {{ title?: string | null, maxTokens?: number, overlapTokens?: number }} [opts]
 *   `title` heads every heading path (dropped when the note's first H1 says the
 *   same); it is not part of any chunk id, so a rename keeps every id.
 */
export function chunkMarkdown(text, opts = {}) {
  const maxTokens = Math.max(16, opts.maxTokens ?? CHUNK_MAX_TOKENS);
  const overlapTokens = Math.max(0, Math.min(opts.overlapTokens ?? CHUNK_OVERLAP_TOKENS, Math.floor(maxTokens / 4)));
  const title = (opts.title ?? "").trim();
  const parsed = parseBlocks(text);
  const metadata = frontmatterMetadata(parsed.frontmatter?.text ?? "");

  // Sections: a heading (or the preamble) and the body blocks under it.
  const sections = [];
  const stack = []; // { level, text }
  let current = { path: [], headingId: null, heading: null, body: [] };
  const blocks = parsed.blocks;
  for (let n = 0; n < blocks.length; n++) {
    const b = blocks[n];
    if (b.kind === "heading") {
      sections.push(current);
      while (stack.length && stack.at(-1).level >= b.headingLevel) stack.pop();
      const h = headingText(b);
      stack.push({ level: b.headingLevel, text: h });
      const next = blocks[n + 1];
      current = {
        path: stack.map((s) => s.text).filter(Boolean),
        headingId: b.id,
        heading: b,
        headingLabel: h,
        body: [],
        hasChild: !!next && next.kind === "heading" && next.headingLevel > b.headingLevel,
      };
      continue;
    }
    if (b.kind === "hr") continue;
    current.body.push(b);
  }
  sections.push(current);

  const dropTitle = title && sections.some((s) => s.path[0]?.toLowerCase() === title.toLowerCase() && s.heading?.headingLevel === 1);
  const chunks = [];
  const usedIds = new Set();
  const uniqueId = (base) => {
    let id = base;
    for (let k = 2; usedIds.has(id); k++) id = `${base}~${k}`;
    usedIds.add(id);
    return id;
  };

  // Room for the overlap, so no chunk of splittable text passes maxTokens.
  const capacity = maxTokens - overlapTokens;
  for (const s of sections) {
    let units = s.body.flatMap((b) => unitsOf(b, text, capacity));
    if (units.length === 0) {
      // A heading with nothing under it and no subsection: keep its words findable.
      if (!s.heading || s.hasChild || !s.headingLabel) continue;
      units = [{ start: s.heading.startOffset, end: s.heading.endOffset, id: null, atomic: true, tokens: estimateTokens(s.headingLabel), headingOnly: true }];
    }
    const total = units.reduce((a, u) => a + u.tokens, 0);
    const perChunk = total / Math.max(1, Math.ceil(total / capacity));
    const groups = [];
    let group = [];
    let groupTokens = 0;
    for (const u of units) {
      if (group.length && (groupTokens + u.tokens > capacity || groupTokens >= perChunk)) {
        groups.push(group);
        group = [];
        groupTokens = 0;
      }
      group.push(u);
      groupTokens += u.tokens;
    }
    if (group.length) groups.push(group);

    const inPagePath = s.path;
    const fullPath = title && !(dropTitle && inPagePath[0]?.toLowerCase() === title.toLowerCase()) ? [title, ...inPagePath] : [...inPagePath];
    groups.forEach((g, gi) => {
      const own = g
        .map((u) => (u.headingOnly ? s.headingLabel : stripAnchors(text.slice(u.start, u.end))))
        .filter(Boolean)
        .join("\n\n");
      if (!own) return;
      let overlap = "";
      if (gi > 0 && overlapTokens > 0) {
        const prev = groups[gi - 1].at(-1);
        if (!prev.atomic) overlap = tailOf(stripAnchors(text.slice(prev.start, prev.end)), overlapTokens);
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
