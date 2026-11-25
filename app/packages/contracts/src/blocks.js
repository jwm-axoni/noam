/**
 * Markdown blocks with stable `^id` anchors — the one parser shared by the
 * server's MCP block tools and (later) the desktop.
 *
 * A note stays plain Markdown. A block is a TOP-LEVEL Markdown block: a
 * heading, paragraph, list, blockquote (callouts included), table, code fence
 * or indented code, `$$` math, HTML block, `%%` comment, thematic break, or a
 * line that is only an image / embed. Frontmatter is never a block.
 *
 * A block's stable id is the Obsidian-style `^id` anchor, written one of two
 * ways and read both ways:
 *
 *   - INLINE, at the end of the block's last line: `Some prose. ^intro`.
 *     Used when assigning to a paragraph, heading, image or embed.
 *   - ON ITS OWN LINE directly after the block, or after one blank line:
 *     `| a | b |\n\n^table1`. Used when assigning to every other kind, because
 *     a trailing `^id` on a list's last line names that ITEM (the board's
 *     `^t-…` task ids are exactly that) and a fence's last line is code.
 *
 * A heading's id names its SECTION, which runs to the next heading of the same
 * or higher level (`sectionEndOffset`).
 *
 * Pure and dependency-free. Offsets are JS string (UTF-16) indices. A block's
 * span never includes the line break that ends its last line; that and any
 * blank lines belong to the gap that follows, so
 * `serializeBlocks(parseBlocks(text)) === text` for every input.
 */

const ID_CHARS = "[A-Za-z0-9-]+";
const INLINE_ID_RE = new RegExp(`(?:^|[ \\t])\\^(${ID_CHARS})[ \\t]*$`);
const ID_LINE_RE = new RegExp(`^ {0,3}\\^(${ID_CHARS})[ \\t]*$`);
const VALID_ID_RE = new RegExp(`^${ID_CHARS}$`);

const BLANK_RE = /^[ \t]*$/;
const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})/;
const ATX_RE = /^ {0,3}(#{1,6})(?:[ \t]|$)/;
const HR_RE = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const QUOTE_RE = /^ {0,3}>/;
const LIST_ITEM_RE = /^[ \t]*(?:[-*+]|\d{1,9}[.)])(?:[ \t]|$)/;
const TOP_LIST_ITEM_RE = /^ {0,3}(?:[-*+]|\d{1,9}[.)])(?:[ \t]|$)/;
/** A list item that may interrupt a paragraph (CommonMark: non-empty, ordered only from 1). */
const INTERRUPTING_ITEM_RE = /^ {0,3}(?:[-*+]|1[.)])[ \t]+\S/;
const SETEXT_RE = /^ {0,3}(=+|-+)[ \t]*$/;
const MATH_RE = /^ {0,3}\$\$/;
const COMMENT_RE = /^ {0,3}%%/;
const INDENTED_RE = /^(?: {4}|\t)/;
const TABLE_DELIM_RE = /^ {0,3}\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/;
const HTML_COMMENT_RE = /^ {0,3}<!--/;
const HTML_RAW_RE = /^ {0,3}<(script|pre|style|textarea)(?:[\s>]|$)/i;
/** CommonMark HTML types 3–5, each with the text that ends it (types 1–2 above). */
const HTML_UNTIL = [
  { open: /^ {0,3}<\?/, close: "?>" }, // 3: processing instruction
  { open: /^ {0,3}<!\[CDATA\[/, close: "]]>" }, // 5: CDATA (before 4: also `<!`)
  { open: /^ {0,3}<![A-Za-z]/, close: ">" }, // 4: declaration
];
/** A standalone, unindented `^id` line (the id of the block it follows). */
const BARE_ID_LINE_RE = new RegExp(`^\\^${ID_CHARS}[ \\t]*$`);
const HTML_BLOCK_TAGS =
  "address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|search|section|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul";
const HTML_BLOCK_RE = new RegExp(`^ {0,3}</?(?:${HTML_BLOCK_TAGS})(?:[\\s/>]|$)`, "i");
/** CommonMark HTML type 7: a lone complete tag. Starts a block, cannot interrupt a paragraph. */
const HTML_LONE_TAG_RE = /^ {0,3}(?:<[A-Za-z][\w-]*(?:\s[^<>]*)?\/?>|<\/[A-Za-z][\w-]*\s*>)[ \t]*$/;
const FRONTMATTER_OPEN_RE = /^---[ \t]*\r?\n/;
const FRONTMATTER_CLOSE_RE = /^(?:---|\.\.\.)[ \t]*$/;

const MD_IMAGE_LINE_RE = /^ {0,3}!\[[^\]\n]*\]\([^)\n]*\)[ \t]*$/;
const WIKI_EMBED_LINE_RE = /^ {0,3}!\[\[[^\]\n]+\]\][ \t]*$/;

/** File extensions that make a `![[…]]` an attachment rather than a note embed. */
const IMAGE_EXTS = new Set(["png", "jpg", "jpeg", "gif", "webp", "svg", "bmp", "avif", "heic", "ico", "tif", "tiff"]);
const FILE_EXTS = new Set([
  ...IMAGE_EXTS,
  "pdf", "mp3", "wav", "m4a", "ogg", "flac", "aac", "mp4", "mov", "webm", "mkv", "avi",
  "docx", "doc", "xlsx", "xls", "pptx", "ppt", "csv", "zip", "txt", "json", "html", "htm", "canvas",
]);

/** Kinds whose assigned id goes inline at the end of the last line. */
const INLINE_ID_KINDS = new Set(["paragraph", "heading", "image", "embed"]);

/** Split into lines, each `{ start, end, next }` (end = before the line break, next = after it). */
function splitLines(text, from) {
  const lines = [];
  let pos = from;
  while (pos < text.length) {
    const nl = text.indexOf("\n", pos);
    if (nl === -1) {
      lines.push({ start: pos, end: text.length, next: text.length });
      break;
    }
    const end = nl > pos && text.charCodeAt(nl - 1) === 13 ? nl - 1 : nl;
    lines.push({ start: pos, end, next: nl + 1 });
    pos = nl + 1;
  }
  return lines;
}

function frontmatterEnd(text, from) {
  const rest = text.slice(from);
  if (!FRONTMATTER_OPEN_RE.test(rest)) return null;
  const lines = splitLines(text, from);
  for (let i = 1; i < lines.length; i++) {
    if (FRONTMATTER_CLOSE_RE.test(text.slice(lines[i].start, lines[i].end))) return lines[i].next;
  }
  return null; // unclosed: not frontmatter
}

/** Ext of a wikilink/url target ("" when none). */
function extOf(target) {
  const m = /\.([A-Za-z0-9]{1,8})$/.exec(target);
  return m ? m[1].toLowerCase() : "";
}

/** Does `line` start a block that ends a paragraph / lazy continuation? */
function interrupts(line) {
  return (
    FENCE_OPEN_RE.test(line) ||
    ATX_RE.test(line) ||
    HR_RE.test(line) ||
    QUOTE_RE.test(line) ||
    INTERRUPTING_ITEM_RE.test(line) ||
    MATH_RE.test(line) ||
    COMMENT_RE.test(line) ||
    HTML_COMMENT_RE.test(line) ||
    HTML_RAW_RE.test(line) ||
    HTML_UNTIL.some((h) => h.open.test(line)) ||
    HTML_BLOCK_RE.test(line)
  );
}

/**
 * Parse `text` into its frontmatter, ordered top-level blocks, and the gaps
 * between them (`gaps.length === blocks.length + 1`).
 */
export function parseBlocks(text) {
  let pos = 0;
  if (text.charCodeAt(0) === 0xfeff) pos = 1;
  let frontmatter = null;
  const fmEnd = frontmatterEnd(text, pos);
  if (fmEnd !== null) {
    frontmatter = { startOffset: pos, endOffset: fmEnd, text: text.slice(pos, fmEnd) };
    pos = fmEnd;
  }
  const prefixEnd = pos;
  const lines = splitLines(text, pos);
  const L = (i) => text.slice(lines[i].start, lines[i].end);
  const blank = (i) => i >= lines.length || BLANK_RE.test(L(i));
  /** Line k is a bare `^id` that closes the block above it (blank or EOF after). */
  const idCloses = (k) => k < lines.length && BARE_ID_LINE_RE.test(L(k)) && blank(k + 1);

  const raw = []; // { kind, first, last, headingLevel?, idLine? (line index of inline-id line) }
  let i = 0;
  while (i < lines.length) {
    const line = L(i);
    if (BLANK_RE.test(line)) {
      i++;
      continue;
    }
    let m;
    let j = i; // last line of the block (inclusive)
    let kind = "paragraph";
    let headingLevel;
    let idLine = null;

    if ((m = FENCE_OPEN_RE.exec(line))) {
      kind = "code";
      const ch = m[1][0];
      const close = new RegExp(`^ {0,3}${ch === "`" ? "`" : "~"}{${m[1].length},}[ \\t]*$`);
      j = lines.length - 1; // unclosed: runs to the end
      for (let k = i + 1; k < lines.length; k++) {
        if (close.test(L(k))) {
          j = k;
          break;
        }
      }
    } else if (MATH_RE.test(line)) {
      kind = "math";
      const after = line.replace(/^ {0,3}\$\$/, "");
      if (!after.includes("$$")) {
        j = lines.length - 1;
        for (let k = i + 1; k < lines.length; k++) {
          if (L(k).includes("$$")) {
            j = k;
            break;
          }
        }
      }
    } else if (COMMENT_RE.test(line) && commentBlockCloses(line) !== "prose") {
      // `%%` opening a comment block: one line when it also closes on this
      // line; `%%x%% and prose` is a paragraph with an inline comment.
      kind = "comment";
      if (commentBlockCloses(line) === "open") {
        j = lines.length - 1;
        for (let k = i + 1; k < lines.length; k++) {
          if (L(k).includes("%%")) {
            j = k;
            break;
          }
        }
      }
    } else if (HTML_COMMENT_RE.test(line)) {
      kind = "html";
      j = lines.length - 1;
      for (let k = i; k < lines.length; k++) {
        const s = k === i ? line.replace(/^ {0,3}<!--/, "") : L(k);
        if (s.includes("-->")) {
          j = k;
          break;
        }
      }
    } else if ((m = HTML_UNTIL.find((h) => h.open.test(line)))) {
      kind = "html";
      const opener = m.open.exec(line)[0].length;
      j = lines.length - 1; // unclosed: runs to the end
      for (let k = i; k < lines.length; k++) {
        const s = k === i ? line.slice(opener) : L(k);
        if (s.includes(m.close)) {
          j = k;
          break;
        }
      }
    } else if ((m = HTML_RAW_RE.exec(line))) {
      kind = "html";
      const closeTag = new RegExp(`</${m[1]}>`, "i");
      j = lines.length - 1;
      for (let k = i; k < lines.length; k++) {
        if (closeTag.test(L(k))) {
          j = k;
          break;
        }
      }
    } else if (HTML_BLOCK_RE.test(line) || HTML_LONE_TAG_RE.test(line)) {
      kind = "html";
      while (!blank(j + 1)) j++;
    } else if ((m = ATX_RE.exec(line))) {
      kind = "heading";
      headingLevel = m[1].length;
      idLine = i;
    } else if (HR_RE.test(line)) {
      kind = "hr";
    } else if (QUOTE_RE.test(line)) {
      kind = "blockquote";
      while (!blank(j + 1) && !idCloses(j + 1) && (QUOTE_RE.test(L(j + 1)) || !interrupts(L(j + 1)))) j++;
    } else if (TOP_LIST_ITEM_RE.test(line)) {
      kind = "list";
      const family = listFamily(line);
      for (;;) {
        if (!blank(j + 1)) {
          const nxt = L(j + 1);
          // A bare `^id` line right under the list is the LIST's id, not a lazy
          // line of its last item (an item's own id sits at the end of its line).
          if (idCloses(j + 1)) break;
          // Another item at any depth, an indented continuation, or a lazy line.
          if (LIST_ITEM_RE.test(nxt) || /^[ \t]/.test(nxt) || !interrupts(nxt)) {
            j++;
            continue;
          }
          break;
        }
        // Blank line(s): the list goes on only if what follows is an item or indented.
        let k = j + 1;
        while (k < lines.length && blank(k)) k++;
        // A top-level item of the other family (bullet vs ordered) starts a new list.
        if (k < lines.length && (/^[ \t]/.test(L(k)) || (LIST_ITEM_RE.test(L(k)) && listFamily(L(k)) === family))) {
          j = k;
          continue;
        }
        break;
      }
    } else if (INDENTED_RE.test(line)) {
      kind = "code";
      for (;;) {
        if (!blank(j + 1) && INDENTED_RE.test(L(j + 1))) {
          j++;
          continue;
        }
        let k = j + 1;
        while (k < lines.length && blank(k)) k++;
        if (k > j + 1 && k < lines.length && INDENTED_RE.test(L(k))) {
          j = k;
          continue;
        }
        break;
      }
    } else if (line.includes("|") && i + 1 < lines.length && TABLE_DELIM_RE.test(L(i + 1)) && L(i + 1).includes("-")) {
      kind = "table";
      j = i + 1;
      while (!blank(j + 1) && !idCloses(j + 1) && !interrupts(L(j + 1))) j++;
    } else {
      // Paragraph, possibly a setext heading.
      kind = "paragraph";
      for (;;) {
        if (blank(j + 1)) break;
        const nxt = L(j + 1);
        const st = SETEXT_RE.exec(nxt);
        if (st) {
          kind = "heading";
          headingLevel = st[1][0] === "=" ? 1 : 2;
          idLine = j;
          j++;
          break;
        }
        if (interrupts(nxt)) break;
        j++;
      }
      if (kind === "paragraph") {
        idLine = j;
        if (i === j && MD_IMAGE_LINE_RE.test(stripInlineId(line))) {
          kind = "image";
        } else if (i === j && WIKI_EMBED_LINE_RE.test(stripInlineId(line))) {
          const target = wikiTarget(stripInlineId(line).trim().slice(3, -2));
          kind = IMAGE_EXTS.has(extOf(target)) ? "image" : "embed";
        }
      }
    }
    raw.push({ kind, first: i, last: j, headingLevel, idLine });
    i = j + 1;
  }

  // Ids: inline on the id line, else a standalone `^id` line right after the
  // block or after one blank line (which then joins the block's span).
  const blocks = [];
  for (let n = 0; n < raw.length; n++) {
    const r = raw[n];
    let id = null;
    let last = r.last;
    if (r.idLine !== null) {
      const im = INLINE_ID_RE.exec(L(r.idLine));
      if (im) id = im[1];
    }
    // A paragraph that is only `^id` is an id line for the block before it.
    if (id !== null && r.kind === "paragraph" && r.first === r.last && ID_LINE_RE.test(L(r.first))) {
      const prev = blocks[blocks.length - 1];
      const prevRaw = raw[n - 1];
      if (
        prev &&
        prev.id === null &&
        prev.kind !== "heading" &&
        r.first - prevRaw.last <= 2 &&
        (r.first - prevRaw.last === 1 || blank(prevRaw.last + 1))
      ) {
        prev.id = id;
        prev.endOffset = lines[r.first].end;
        prev.text = text.slice(prev.startOffset, prev.endOffset);
        prevRaw.last = r.first;
        continue;
      }
    }
    blocks.push({
      id,
      kind: r.kind,
      startOffset: lines[r.first].start,
      endOffset: lines[last].end,
      text: text.slice(lines[r.first].start, lines[last].end),
      ...(r.headingLevel !== undefined ? { headingLevel: r.headingLevel } : {}),
    });
  }

  // Heading sections.
  for (let n = 0; n < blocks.length; n++) {
    const b = blocks[n];
    if (b.kind !== "heading") continue;
    let end = b.endOffset;
    for (let k = n + 1; k < blocks.length; k++) {
      const o = blocks[k];
      if (o.kind === "heading" && o.headingLevel <= b.headingLevel) break;
      end = o.endOffset;
    }
    b.sectionEndOffset = end;
  }

  const gaps = [];
  let cursor = prefixEnd;
  for (const b of blocks) {
    gaps.push(text.slice(cursor, b.startOffset));
    cursor = b.endOffset;
  }
  gaps.push(text.slice(cursor));
  return { prefix: text.slice(0, prefixEnd), frontmatter, blocks, gaps };
}

function listFamily(line) {
  return /^[ \t]*\d/.test(line) ? "ordered" : "bullet";
}

/** `%%` line: "open" (comment runs on), "closed" (ends on this line), "prose" (text after the close). */
function commentBlockCloses(line) {
  const after = line.replace(/^ {0,3}%%/, "");
  const at = after.indexOf("%%");
  if (at === -1) return "open";
  return after.slice(at + 2).trim() === "" ? "closed" : "prose";
}

function stripInlineId(line) {
  return line.replace(INLINE_ID_RE, "");
}

/** JS `\s` for one UTF-16 unit. */
function isWs(c) {
  return (
    c === 32 || (c >= 9 && c <= 13) || c === 0xa0 || c === 0x1680 || (c >= 0x2000 && c <= 0x200a) ||
    c === 0x2028 || c === 0x2029 || c === 0x202f || c === 0x205f || c === 0x3000 || c === 0xfeff
  );
}

/** `Target#sub|alias` → `Target`. */
function wikiTarget(inner) {
  return inner.split("|")[0].split("#")[0].trim();
}

/** Reassemble a parse. `serializeBlocks(parseBlocks(t)) === t`. */
export function serializeBlocks(parsed) {
  let out = parsed.prefix;
  parsed.blocks.forEach((b, n) => {
    out += parsed.gaps[n] + b.text;
  });
  return out + parsed.gaps[parsed.blocks.length];
}

/**
 * The embeds a block's markdown references: `![[target#sub|alias]]` and
 * `![alt](url)`. None for code, math, HTML or comment blocks, whose text is
 * not rendered as markdown.
 *
 * Each is `{ syntax: "wikilink", target, subpath, file }` (file = the target
 * has an attachment extension) or `{ syntax: "markdown", url, external }`.
 */
export function blockEmbeds(block) {
  if (block.kind === "code" || block.kind === "math" || block.kind === "html" || block.kind === "comment") {
    return [];
  }
  // Linear in the block's length, whatever its shape. Regexes over `![…`
  // retried from every `![` and re-scanned to the same far `]`/`)` each time:
  // quadratic (9 s at 128 KB for repeated `![`, 17 s for `![](` × N + ` x)`).
  // Here the cursor only moves forward, every "next `]` / `)` / line break"
  // is a precomputed table, and the image destination check is O(1) per `![`
  // after a one-time O(region) analysis per closing `)` (see `destAt`) — the
  // regions of distinct `)`s are disjoint, so the total stays O(L).
  const text = block.text.replace(/`[^`\n]*`/g, (s) => " ".repeat(s.length));
  const n = text.length;
  const nextBr = new Int32Array(n + 2);
  const nextPar = new Int32Array(n + 2);
  const nextNl = new Int32Array(n + 2);
  const nextNonWs = new Int32Array(n + 2);
  const nextBad = new Int32Array(n + 2); // next whitespace or `>`
  const prevStop = new Int32Array(n + 1); // index after the last `)` or line break before k
  for (const t of [nextBr, nextPar, nextNl, nextNonWs, nextBad]) t[n] = t[n + 1] = n;
  for (let k = n - 1; k >= 0; k--) {
    const c = text.charCodeAt(k);
    const ws = isWs(c);
    nextBr[k] = c === 93 ? k : nextBr[k + 1]; // ]
    nextPar[k] = c === 41 ? k : nextPar[k + 1]; // )
    nextNl[k] = c === 10 ? k : nextNl[k + 1];
    nextNonWs[k] = ws ? nextNonWs[k + 1] : k;
    nextBad[k] = ws || c === 62 ? k : nextBad[k + 1];
  }
  prevStop[0] = 0;
  for (let k = 1; k <= n; k++) {
    const c = text.charCodeAt(k - 1);
    prevStop[k] = c === 41 || c === 10 ? k : prevStop[k - 1];
  }
  const at = (tbl, k) => (k > n ? n : tbl[k]);

  // For a destination ending at `)` index p: where the URL may end, with and
  // without a trailing `"title"` — computed once per p.
  const tails = new Map();
  const tailOf = (p) => {
    let t = tails.get(p);
    if (t) return t;
    const rs = prevStop[p];
    let e = p;
    while (e > rs && isWs(text.charCodeAt(e - 1))) e--;
    let withTitle = -1;
    if (e - 1 >= rs && text.charCodeAt(e - 1) === 34) {
      let q = e - 2;
      while (q >= rs && text.charCodeAt(q) !== 34) q--;
      if (q >= rs + 1 && isWs(text.charCodeAt(q - 1))) {
        let u = q - 1;
        while (u > rs && isWs(text.charCodeAt(u - 1))) u--;
        withTitle = u;
      }
    }
    t = { withTitle, plain: e };
    tails.set(p, t);
    return t;
  };
  /** The URL of `( … )` opening at d and closing at p, or null — the same
   *  language as `^\s*<?([^\s>]+)>?(?:\s+"[^"\n]*")?\s*$`, in O(1). */
  const destAt = (d, p) => {
    const s0 = at(nextNonWs, d);
    if (s0 >= p) return null;
    const { withTitle, plain } = tailOf(p);
    const starts = text.charCodeAt(s0) === 60 ? [s0 + 1, s0] : [s0];
    for (const st of starts) {
      for (const u of [withTitle, plain]) {
        if (u <= st) continue;
        const ue = text.charCodeAt(u - 1) === 62 ? u - 1 : u;
        if (ue > st && at(nextBad, st) >= ue) return text.slice(st, ue);
      }
    }
    return null;
  };

  const out = [];
  let i = 0;
  while (i < n) {
    const start = text.indexOf("![", i);
    if (start === -1) break;
    // `![[inner]]`: inner is non-empty, holds no `]` and no line break.
    if (text.charCodeAt(start + 2) === 91) {
      const close = at(nextBr, start + 3);
      if (close > start + 3 && close < at(nextNl, start + 3) && text.charCodeAt(close + 1) === 93) {
        const inner = text.slice(start + 3, close);
        const target = wikiTarget(inner);
        if (target) {
          const head = inner.split("|")[0];
          const hash = head.indexOf("#");
          const subpath = hash === -1 ? null : head.slice(hash + 1).trim() || null;
          out.push({ syntax: "wikilink", target, subpath, file: FILE_EXTS.has(extOf(target)) });
        }
        i = close + 2;
        continue;
      }
    }
    // `![alt](dest "title")`: alt and dest stay on one line.
    const altEnd = at(nextBr, start + 2);
    if (altEnd < n && altEnd < at(nextNl, start + 2) && text.charCodeAt(altEnd + 1) === 40) {
      const parEnd = at(nextPar, altEnd + 2);
      if (parEnd < n && parEnd < at(nextNl, altEnd + 2)) {
        const url = destAt(altEnd + 2, parEnd);
        if (url !== null) {
          out.push({ syntax: "markdown", url, external: /^[A-Za-z][A-Za-z0-9+.-]*:/.test(url) });
          i = parEnd + 1;
          continue;
        }
      }
    }
    i = start + 2;
  }
  return out;
}

// ── edits ────────────────────────────────────────────────────────────────────

/** A block edit could not be planned; `code` is `not_found`, `ambiguous` or `invalid`. */
export class BlockEditError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
    this.name = "BlockEditError";
  }
}

export function normalizeBlockId(raw) {
  const id = typeof raw === "string" ? raw.trim().replace(/^\^/, "") : "";
  if (!VALID_ID_RE.test(id)) {
    throw new BlockEditError("invalid", "blockId must be letters, digits and dashes (optionally prefixed with ^)");
  }
  return id;
}

function eolOf(text) {
  return text.includes("\r\n") ? "\r\n" : "\n";
}

/** The caller's markdown in the note's line endings, without leading/trailing blank lines. */
function normalizeInsert(markdown, eol) {
  return markdown.replace(/\r\n?/g, "\n").replace(/^(?:[ \t]*\n)+/, "").replace(/\s+$/, "").replace(/\n/g, eol);
}

/** Where the block of index `n` ends for editing: its heading section, or itself. */
function targetEnd(block) {
  return block.sectionEndOffset ?? block.endOffset;
}

/** Find the one block carrying `id`. */
export function findBlock(parsed, id) {
  const hits = parsed.blocks.map((b, index) => ({ b, index })).filter((h) => h.b.id === id);
  if (hits.length === 0) {
    throw new BlockEditError(
      "not_found",
      `Unknown block ^${id}: no block in this note carries that id. Call list_blocks (the note may have changed), or anchor_block to give a block an id.`,
    );
  }
  if (hits.length > 1) {
    throw new BlockEditError("ambiguous", `Block id ^${id} appears on ${hits.length} blocks; edit_note can disambiguate`);
  }
  return hits[0];
}

/** The op that writes `id` onto `block` (a block of a parse of `text`). */
function anchorOp(text, block, id) {
  const eol = eolOf(text);
  if (INLINE_ID_KINDS.has(block.kind)) {
    // The id line: for a setext heading the text line, not the underline.
    let lineEnd = block.endOffset;
    if (block.kind === "heading") {
      const nl = block.text.indexOf("\n");
      if (nl !== -1) {
        // setext: first newline ends the (single) text line before the underline
        const lastNl = block.text.lastIndexOf("\n");
        lineEnd = block.startOffset + lastNl;
        if (text.charCodeAt(lineEnd - 1) === 13) lineEnd--;
      }
    }
    let at = lineEnd;
    while (at > block.startOffset && (text[at - 1] === " " || text[at - 1] === "\t")) at--;
    const lineStart = text.lastIndexOf("\n", at - 1) + 1;
    const sep = at === lineStart ? "" : " ";
    return { index: at, deleteLength: 0, insert: `${sep}^${id}` };
  }
  return { index: block.endOffset, deleteLength: 0, insert: `${eol}${eol}^${id}` };
}

function applyOp(text, op) {
  return text.slice(0, op.index) + op.insert + text.slice(op.index + op.deleteLength);
}

function hasIdAnywhere(text, id) {
  return new RegExp(`\\^${id.replace(/-/g, "\\-")}(?![A-Za-z0-9-])`).test(text);
}

/**
 * Pick a block by `{ index }` (0-based, as list_blocks numbers them) or by
 * `{ text }`: a block whose markdown equals it, else the ONE block containing it.
 */
export function locateBlock(parsed, locator) {
  const hasIndex = locator && locator.index !== undefined && locator.index !== null;
  const hasText = locator && typeof locator.text === "string" && locator.text.length > 0;
  if (hasIndex === hasText) {
    throw new BlockEditError("invalid", "Give exactly one of index or text to pick the block");
  }
  if (hasIndex) {
    const index = locator.index;
    if (!Number.isInteger(index) || index < 0 || index >= parsed.blocks.length) {
      throw new BlockEditError("not_found", `No block at index ${index}: this note has ${parsed.blocks.length} blocks`);
    }
    return { b: parsed.blocks[index], index };
  }
  const want = locator.text.replace(/\r\n?/g, "\n").trim();
  const norm = (b) => b.text.replace(/\r\n?/g, "\n").trim();
  let hits = parsed.blocks.map((b, index) => ({ b, index })).filter((h) => norm(h.b) === want);
  if (hits.length === 0) hits = parsed.blocks.map((b, index) => ({ b, index })).filter((h) => norm(h.b).includes(want));
  if (hits.length === 0) throw new BlockEditError("not_found", "No block contains that text");
  if (hits.length > 1) {
    throw new BlockEditError("ambiguous", `That text matches ${hits.length} blocks; give more of it, or pick by index`);
  }
  return hits[0];
}

/**
 * Plan writing an id onto the located block. Returns `{ id, created, ops }`;
 * a block that already has an id returns it with no ops. `makeId()` mints a
 * candidate; one already present anywhere in the note is skipped.
 */
export function planAnchor(text, locator, makeId) {
  const parsed = parseBlocks(text);
  const { b, index } = locateBlock(parsed, locator);
  if (b.id) return { id: b.id, index, created: false, ops: [] };
  let id = null;
  for (let tries = 0; tries < 20 && id === null; tries++) {
    const cand = makeId();
    if (VALID_ID_RE.test(cand) && !hasIdAnywhere(text, cand)) id = cand;
  }
  if (id === null) throw new BlockEditError("invalid", "Could not mint a unique block id");
  const op = anchorOp(text, b, id);
  // Belt and braces: the id must land on THIS block and change nothing else.
  const after = parseBlocks(applyOp(text, op));
  if (after.blocks.length !== parsed.blocks.length || after.blocks[index].id !== id) {
    throw new BlockEditError("invalid", `Block ${index} (${b.kind}) cannot carry an id here`);
  }
  return { id, index, created: true, ops: [op] };
}

/**
 * Plan one block edit as a single op over that block's span only.
 *
 *   replace       — the block (a heading: its whole section) becomes `markdown`.
 *                   The id is kept: if `markdown` does not carry `^blockId`
 *                   itself, it is written onto the first block of `markdown`.
 *   insert_before — `markdown` becomes new block(s) right before it.
 *   insert_after  — … right after it (a heading: after its section).
 *   delete        — the block (a heading: its section) and the gap after it.
 */
export function planBlockEdit(text, blockId, op, markdown) {
  const id = normalizeBlockId(blockId);
  const parsed = parseBlocks(text);
  const { b, index } = findBlock(parsed, id);
  const eol = eolOf(text);
  const end = targetEnd(b);
  const docStart = parsed.prefix.length;

  let op1;
  let body = "";
  if (op === "delete") {
    const next = parsed.blocks.find((o) => o.startOffset >= end);
    const prev = index > 0 ? parsed.blocks[index - 1] : null;
    if (next) op1 = { index: b.startOffset, deleteLength: next.startOffset - b.startOffset, insert: "" };
    else if (prev) op1 = { index: prev.endOffset, deleteLength: end - prev.endOffset, insert: "" };
    else op1 = { index: b.startOffset, deleteLength: end - b.startOffset, insert: "" };
  } else {
    if (op !== "replace" && op !== "insert_before" && op !== "insert_after") {
      throw new BlockEditError("invalid", "op must be one of replace, insert_before, insert_after, delete");
    }
    if (typeof markdown !== "string") throw new BlockEditError("invalid", `${op} needs markdown`);
    body = normalizeInsert(markdown, eol);
    if (body.length === 0) {
      throw new BlockEditError("invalid", `${op} needs non-empty markdown${op === "replace" ? " (use delete to remove a block)" : ""}`);
    }
    const mine = parseBlocks(body);
    if (mine.frontmatter || mine.prefix.length > 0) {
      throw new BlockEditError("invalid", "A block cannot contain frontmatter");
    }
    if (mine.blocks.length === 0) throw new BlockEditError("invalid", `${op} needs markdown with at least one block`);
    if (op === "replace" && !mine.blocks.some((o) => o.id === id)) {
      body = applyOp(body, anchorOp(body, mine.blocks[0], id));
    }
    // Blank lines on both sides as needed, so the new text cannot run on as a
    // lazy continuation of the block before it, or swallow the one after it.
    const from = op === "insert_after" ? end : b.startOffset;
    const to = op === "replace" ? end : from;
    let insert;
    if (op === "insert_before") insert = leadSeparator(text, from, docStart, eol) + body + eol + eol;
    else if (op === "insert_after") insert = eol + eol + body + trailSeparator(text, to, eol);
    else insert = leadSeparator(text, from, docStart, eol) + body + trailSeparator(text, to, eol);
    op1 = { index: from, deleteLength: to - from, insert };
  }
  checkBlockEdit(text, parsed, op, op1, body, id, b, end);
  return { blockId: id, ops: [op1] };
}

/** What must precede new text at `at` so it starts a block of its own. */
function leadSeparator(text, at, docStart, eol) {
  if (at <= docStart || /^\s*$/.test(text.slice(docStart, at))) return "";
  const before = text.slice(Math.max(docStart, at - 4), at);
  if (/\n[ \t]*\r?\n$/.test(before)) return "";
  return /\n$/.test(before) ? eol : eol + eol;
}

/** What must follow new text ending at `at` so the next block stays its own. */
function trailSeparator(text, at, eol) {
  if (text.slice(at).trim() === "") return "";
  const after = text.slice(at, at + 4);
  if (/^\r?\n[ \t]*(?:\r?\n|$)/.test(after)) return "";
  return /^\r?\n/.test(after) ? eol : eol + eol;
}

const sameBlock = (x, y) => x.text === y.text && x.id === y.id && x.kind === y.kind;

/**
 * Re-parse the result of a planned block edit and refuse it — nothing is
 * written — unless block boundaries held: every block outside the edited span
 * keeps its kind, text and id; the blocks in between are exactly the blocks of
 * what the caller wrote (so an unclosed fence or a lazy continuation cannot
 * swallow a neighbour); the target id survives a replace or an insert; and no
 * inserted id duplicates one already in the note.
 */
function checkBlockEdit(text, parsed, op, op1, body, id, target, end) {
  const next = parseBlocks(applyOp(text, op1));
  const blocks = parsed.blocks;
  const tIndex = blocks.indexOf(target);
  let keepBefore;
  let keepAfter;
  if (op === "insert_after") {
    keepBefore = blocks.filter((o) => o.endOffset <= end);
    keepAfter = blocks.filter((o) => o.startOffset >= end);
  } else if (op === "insert_before") {
    keepBefore = blocks.slice(0, tIndex);
    keepAfter = blocks.slice(tIndex);
  } else {
    keepBefore = blocks.slice(0, tIndex);
    keepAfter = blocks.filter((o) => o.startOffset >= end);
  }
  const middle = next.blocks.slice(keepBefore.length, next.blocks.length - keepAfter.length);
  const expected = op === "delete" ? [] : parseBlocks(body).blocks;
  const fail = (why) => {
    throw new BlockEditError(
      "invalid",
      `Refused: this ${op} would ${why}. Nothing was written — check that the markdown is complete (e.g. closed code fences) and call list_blocks again.`,
    );
  };
  if (next.blocks.length !== keepBefore.length + keepAfter.length + expected.length) {
    fail(`change the note's other blocks (${blocks.length} → ${next.blocks.length} blocks)`);
  }
  keepBefore.forEach((o, k) => {
    if (!sameBlock(o, next.blocks[k])) fail(`merge into or change the block before it (block ${k})`);
  });
  keepAfter.forEach((o, k) => {
    const got = next.blocks[keepBefore.length + expected.length + k];
    if (!sameBlock(o, got)) fail(`swallow or change a later block (${o.id ? `^${o.id}` : o.kind})`);
  });
  middle.forEach((o, k) => {
    if (!sameBlock(o, expected[k])) fail("not keep the new markdown as its own blocks");
  });
  if (op !== "delete") {
    const hits = next.blocks.filter((o) => o.id === id).length;
    if (hits !== 1) fail(hits === 0 ? `lose the block id ^${id}` : `duplicate the block id ^${id}`);
    const existing = new Set(blocks.map((o) => o.id).filter(Boolean));
    for (const o of expected) {
      if (o.id && existing.has(o.id) && !(op === "replace" && o.id === id)) {
        fail(`duplicate the block id ^${o.id}, which another block already carries`);
      }
    }
  }
}
