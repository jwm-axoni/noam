import { childElements, parseHtml, textContent, type HtmlElement, type HtmlNode } from "./html.js";

/**
 * HTML / Confluence storage format → Markdown.
 *
 * Covers headings, paragraphs, emphasis, inline code, links, lists (nested,
 * ordered, task lists), tables (GFM; cell blocks joined with `<br>`), code
 * blocks, quotes, rules, and the common Confluence macros: `code`/`noformat`
 * become fenced code, `info`/`note`/`tip`/`warning`/`panel` and `expand`
 * become Obsidian callouts, `status` becomes bold text, `toc` is dropped (the
 * editor has its own outline). Any other macro becomes ONE short callout
 * naming it — raw storage XML never reaches a note — and is counted in
 * `gaps` so the run report can say what was not carried over.
 *
 * Links to other imported pages become `[[wikilinks]]` through the caller's
 * resolver; images that are attachments are not imported (counted in gaps)
 * and leave a short placeholder.
 */

export interface PageRef {
  title?: string;
  spaceKey?: string;
  pageId?: string;
}

export interface ConvertContext {
  /** The wikilink target (file stem) of an imported page, or null. */
  resolvePage(ref: PageRef): string | null;
  /** An `<a href>` that points at an imported page → its wikilink target, or null. */
  resolveHref?(href: string): string | null;
  /** Gap counters, keyed `macro:<name>` / `attachment` / `user_mention`. */
  gaps: Map<string, number>;
}

function gap(ctx: ConvertContext, key: string) {
  ctx.gaps.set(key, (ctx.gaps.get(key) ?? 0) + 1);
}

const BLOCK = new Set([
  "p", "div", "section", "article", "header", "footer", "main", "nav", "aside", "figure",
  "h1", "h2", "h3", "h4", "h5", "h6", "ul", "ol", "li", "pre", "blockquote", "hr", "table",
  "dl", "dt", "dd", "body", "html", "center", "details", "summary",
  "ac:task-list", "ac:layout", "ac:layout-section", "ac:layout-cell", "ac:rich-text-body",
]);
const INLINE_MACROS = new Set(["status", "anchor", "jira", "emoticon", "mention"]);
const CALLOUTS: Record<string, string> = {
  info: "info",
  note: "note",
  tip: "tip",
  warning: "warning",
  panel: "note",
  "excerpt": "quote",
};
/** Dropped without a gap: the editor covers them or they carry no content. */
const SILENT_MACROS = new Set(["toc", "toc-zone", "anchor", "excerpt-include-placeholder"]);

function isMacro(e: HtmlElement): boolean {
  return e.name === "ac:structured-macro" || e.name === "ac:macro";
}
function macroName(e: HtmlElement): string {
  return (e.attrs["ac:name"] ?? "unknown").toLowerCase();
}
function macroParam(e: HtmlElement, name: string): string | null {
  for (const p of childElements(e, "ac:parameter")) {
    if ((p.attrs["ac:name"] ?? "").toLowerCase() === name) return textContent(p).trim();
  }
  return null;
}

function isBlock(n: HtmlNode): boolean {
  if (n.type !== "element") return false;
  if (isMacro(n)) return !INLINE_MACROS.has(macroName(n));
  return BLOCK.has(n.name);
}

// ── text escaping ─────────────────────────────────────────────────────────────

function escapeText(s: string): string {
  return s
    .replace(/\\/g, "\\\\")
    .replace(/([*`[\]<])/g, "\\$1")
    .replace(/(?<![\p{L}\p{N}])_|_(?![\p{L}\p{N}])/gu, "\\_");
}

function wrap(inner: string, mark: string): string {
  const m = /^(\s*)([\s\S]*?)(\s*)$/.exec(inner)!;
  if (!m[2]) return inner;
  return `${m[1]}${mark}${m[2]}${mark}${m[3]}`;
}

/** Length of the longest run of backticks in `s` (one linear pass). */
export function longestBacktickRun(s: string): number {
  let best = 0;
  let run = 0;
  for (let i = 0; i < s.length; i++) {
    if (s.charCodeAt(i) === 96) {
      run++;
      if (run > best) best = run;
    } else run = 0;
  }
  return best;
}

function codeSpan(text: string): string {
  const t = text.replace(/\s+/g, " ");
  if (!t.trim()) return t;
  const ticks = "`".repeat(longestBacktickRun(t) + 1);
  const pad = t.startsWith("`") || t.endsWith("`") ? " " : "";
  return `${ticks}${pad}${t}${pad}${ticks}`;
}

function fence(body: string, lang: string): string {
  const f = "`".repeat(Math.max(3, longestBacktickRun(body) + 1));
  const clean = body.replace(/^\n+/, "").replace(/\s+$/, "");
  return `${f}${lang.replace(/[^A-Za-z0-9_+#.-]/g, "")}\n${clean}\n${f}`;
}

function wikilink(target: string, text: string): string {
  const t = text.trim();
  if (!t || t === target) return `[[${target}]]`;
  return `[[${target}|${t.replace(/[[\]|]/g, "")}]]`;
}

function safeUrl(href: string): string | null {
  const h = href.trim();
  if (/^(https?:|mailto:)/i.test(h)) {
    return h.replace(/[()\s<>"`\\]/g, (c) => (c === "(" ? "%28" : c === ")" ? "%29" : encodeURIComponent(c)));
  }
  return null;
}

// ── inline ────────────────────────────────────────────────────────────────────

function inlineAll(nodes: HtmlNode[], ctx: ConvertContext): string {
  return nodes.map((n) => inline(n, ctx)).join("");
}

function inline(node: HtmlNode, ctx: ConvertContext): string {
  if (node.type === "text") {
    return node.cdata ? escapeText(node.text) : escapeText(node.text.replace(/\s+/g, " "));
  }
  const e = node;
  switch (e.name) {
    case "br":
      return "\n";
    case "strong":
    case "b":
      return wrap(inlineAll(e.children, ctx), "**");
    case "em":
    case "i":
    case "cite":
      return wrap(inlineAll(e.children, ctx), "*");
    case "s":
    case "del":
    case "strike":
      return wrap(inlineAll(e.children, ctx), "~~");
    case "mark":
      return wrap(inlineAll(e.children, ctx), "==");
    case "code":
    case "tt":
    case "kbd":
    case "samp":
      return codeSpan(textContent(e));
    case "a":
      return anchor(e, ctx);
    case "img":
      return image(e.attrs.src ?? "", e.attrs.alt ?? "", ctx);
    case "ac:link":
      return acLink(e, ctx);
    case "ac:image":
      return acImage(e, ctx);
    case "ri:user":
      gap(ctx, "user_mention");
      return "@user";
    case "time":
      return escapeText(e.attrs.datetime ?? textContent(e));
    case "ac:emoticon":
      return e.attrs["ac:emoji-fallback"] ?? "";
    case "ac:placeholder":
    case "ac:parameter":
      return "";
    case "ac:structured-macro":
    case "ac:macro":
      return inlineMacro(e, ctx);
    default:
      if (isBlock(e)) return inlineAll(e.children, ctx) + " ";
      return inlineAll(e.children, ctx);
  }
}

function anchor(e: HtmlElement, ctx: ConvertContext): string {
  const text = inlineAll(e.children, ctx);
  const href = e.attrs.href ?? "";
  const internal = href ? ctx.resolveHref?.(href) ?? null : null;
  if (internal) return wikilink(internal, textContent(e).replace(/\s+/g, " "));
  const url = safeUrl(href);
  if (!url) return text;
  const label = text.trim() || escapeText(url);
  return `[${label}](${url})`;
}

function image(src: string, alt: string, ctx: ConvertContext): string {
  const url = safeUrl(src);
  if (url && /^https?:/i.test(url)) return `![${escapeText(alt)}](${url})`;
  gap(ctx, "attachment");
  const name = alt || src.split(/[\\/]/).pop() || "image";
  return `*(image not imported: ${escapeText(decodeURIComponentSafe(name))})*`;
}

function decodeURIComponentSafe(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

function acLink(e: HtmlElement, ctx: ConvertContext): string {
  const page = childElements(e, "ri:page")[0];
  const plain = childElements(e, "ac:plain-text-link-body")[0];
  const rich = childElements(e, "ac:link-body")[0];
  const bodyText = plain ? textContent(plain) : rich ? textContent(rich) : "";
  if (page) {
    const ref: PageRef = {
      title: page.attrs["ri:content-title"],
      spaceKey: page.attrs["ri:space-key"],
      pageId: page.attrs["ri:content-id"],
    };
    const target = ctx.resolvePage(ref);
    const label = bodyText.trim() || ref.title || "";
    if (target) return wikilink(target, label);
    return escapeText(label);
  }
  const url = childElements(e, "ri:url")[0];
  if (url) {
    const u = safeUrl(url.attrs["ri:value"] ?? "");
    const label = escapeText(bodyText.trim()) || (u ? escapeText(u) : "");
    return u ? `[${label}](${u})` : label;
  }
  if (childElements(e, "ri:user")[0]) {
    gap(ctx, "user_mention");
    return bodyText.trim() ? escapeText(bodyText.trim()) : "@user";
  }
  const att = childElements(e, "ri:attachment")[0];
  if (att) {
    gap(ctx, "attachment");
    return `*(attachment not imported: ${escapeText(att.attrs["ri:filename"] ?? "file")})*`;
  }
  return escapeText(bodyText);
}

function acImage(e: HtmlElement, ctx: ConvertContext): string {
  const url = childElements(e, "ri:url")[0];
  if (url) return image(url.attrs["ri:value"] ?? "", e.attrs["ac:alt"] ?? "", ctx);
  const att = childElements(e, "ri:attachment")[0];
  gap(ctx, "attachment");
  return `*(image not imported: ${escapeText(att?.attrs["ri:filename"] ?? e.attrs["ac:alt"] ?? "image")})*`;
}

function inlineMacro(e: HtmlElement, ctx: ConvertContext): string {
  const name = macroName(e);
  if (name === "status") {
    const title = macroParam(e, "title") || macroParam(e, "colour") || "status";
    return `**[${escapeText(title)}]**`;
  }
  if (name === "anchor") return "";
  if (name === "jira") {
    gap(ctx, "macro:jira");
    const key = macroParam(e, "key");
    return key ? `*(issue ${escapeText(key)})*` : "*(issue list not imported)*";
  }
  const body = childElements(e, "ac:rich-text-body")[0];
  if (body) return inlineAll(body.children, ctx);
  gap(ctx, `macro:${name}`);
  return `*(Confluence macro "${escapeText(name)}" not imported)*`;
}

// ── blocks ────────────────────────────────────────────────────────────────────

function cleanInline(s: string): string {
  return s
    .split("\n")
    .map((l) => l.replace(/[ \t ]+/g, (m) => (m.includes(" ") ? " " : m)).replace(/\s+/g, " ").trim())
    .filter((l, i, a) => l || (i > 0 && i < a.length - 1))
    .join("\n")
    .trim();
}

function renderBlocks(nodes: HtmlNode[], ctx: ConvertContext): string[] {
  const out: string[] = [];
  let buf: HtmlNode[] = [];
  const flush = () => {
    const s = cleanInline(inlineAll(buf, ctx));
    if (s) out.push(s);
    buf = [];
  };
  for (const n of nodes) {
    if (isBlock(n)) {
      flush();
      out.push(...renderBlock(n as HtmlElement, ctx).filter((b) => b.trim()));
    } else buf.push(n);
  }
  flush();
  return out;
}

/**
 * Lists and quotes deeper than this stop adding indentation: every level
 * re-pads all lines below it, so unbounded nesting would multiply the output
 * by its depth. Rendering is synchronous, so a module counter is safe.
 */
export const MAX_VISUAL_NESTING = 16;
let nesting = 0;
/**
 * A block's text past the page cap can never be kept (the wrappers around it
 * only add characters before it, and the page is cut at that cap), so it is
 * cut BEFORE being indented again: otherwise each of the 16 levels re-pads
 * megabytes the final cut throws away. `cutEarly` records it, so the page
 * still ends with the truncation marker. Known edge: a table cell trims its
 * lines, so a single cell holding over 4M chars of indented list can lose
 * text the trimmed cell would have fitted; it is still marked as truncated.
 */
let cutEarly = false;
function capped(s: string): string {
  if (s.length <= MAX_MARKDOWN_CHARS) return s;
  cutEarly = true;
  return s.slice(0, MAX_MARKDOWN_CHARS);
}
function nested<T>(fn: () => T): T {
  nesting++;
  try {
    return fn();
  } finally {
    nesting--;
  }
}

function quote(lines: string, prefix = "> "): string {
  if (nesting > MAX_VISUAL_NESTING) return lines;
  lines = capped(lines);
  // One regex pass instead of split/map/join: this runs once per nesting
  // level over everything below it, and a per-line array at every level was
  // most of the cost (and the garbage) of a deeply nested page.
  const bare = prefix.trimEnd();
  // Only the start and LF boundaries: a multiline `^` would also match after
  // a lone CR and split a CRLF line inside imported code.
  return lines.replace(/(^|\n)(?=([^\n]?))/g, (_m, lead: string, next: string) => lead + (next ? prefix : bare));
}

function renderBlock(e: HtmlElement, ctx: ConvertContext): string[] {
  const h = /^h([1-6])$/.exec(e.name);
  if (h) {
    const text = cleanInline(inlineAll(e.children, ctx)).replace(/\n/g, " ");
    return text ? [`${"#".repeat(Number(h[1]))} ${text}`] : [];
  }
  switch (e.name) {
    case "ul":
    case "ol":
      return [renderList(e, e.name === "ol", ctx)];
    case "li":
      return [renderList({ ...e, name: "ul", children: [e] }, false, ctx)];
    case "pre":
      return [fence(textContent(e), "")];
    case "blockquote":
      return [quote(nested(() => renderBlocks(e.children, ctx).join("\n\n")))];
    case "hr":
      return ["---"];
    case "table":
      return [renderTable(e, ctx)];
    case "dt":
      return [`**${cleanInline(inlineAll(e.children, ctx))}**`];
    case "ac:task-list":
      return [renderTasks(e, ctx)];
    case "ac:structured-macro":
    case "ac:macro":
      return renderMacro(e, ctx);
    default:
      return renderBlocks(e.children, ctx);
  }
}

function renderList(e: HtmlElement, ordered: boolean, ctx: ConvertContext): string {
  const start = Number.parseInt(e.attrs.start ?? "1", 10) || 1;
  const items: string[] = [];
  let idx = 0;
  for (const c of e.children) {
    if (c.type !== "element") {
      // Stray text directly in a list (malformed HTML, or past the parser's
      // nesting cap): keep it as an item rather than dropping it.
      const t = cleanInline(inline(c, ctx));
      if (t) {
        items.push((ordered ? `${start + idx}. ` : "- ") + t);
        idx++;
      }
      continue;
    }
    const marker = ordered ? `${start + idx}. ` : "- ";
    const blocks = nested(() => (c.name === "li" ? renderBlocks(c.children, ctx) : renderBlock(c, ctx)));
    const flat = nesting >= MAX_VISUAL_NESTING;
    if (c.name !== "li" && (c.name === "ul" || c.name === "ol") && items.length) {
      // A list nested directly in a list (no <li>): attach to the previous item.
      const pad = flat ? "" : " ".repeat(ordered ? `${start + idx - 1}. `.length : 2);
      const sub = capped(blocks.join("\n"));
      items[items.length - 1] += "\n" + (pad ? pad + sub.replace(/\n(?=[^\n])/g, "\n" + pad) : sub);
      continue;
    }
    const body = capped(blocks.join("\n"));
    const pad = flat ? "" : " ".repeat(marker.length);
    // Every non-empty line after the first is indented under the marker.
    items.push(marker + (pad ? body.replace(/\n(?=[^\n])/g, "\n" + pad) : body));
    idx++;
  }
  return items.join("\n");
}

function renderTasks(e: HtmlElement, ctx: ConvertContext): string {
  const out: string[] = [];
  for (const t of childElements(e, "ac:task")) {
    const status = textContent(childElements(t, "ac:task-status")[0] ?? t).trim().toLowerCase();
    const body = childElements(t, "ac:task-body")[0];
    const text = body ? renderBlocks(body.children, ctx).join(" ").replace(/\n/g, " ") : "";
    out.push(`- [${status === "complete" ? "x" : " "}] ${text}`);
  }
  return out.join("\n");
}

function tableRows(e: HtmlElement): HtmlElement[] {
  const rows: HtmlElement[] = [];
  for (const c of childElements(e)) {
    if (c.name === "tr") rows.push(c);
    else if (c.name === "thead" || c.name === "tbody" || c.name === "tfoot") rows.push(...childElements(c, "tr"));
  }
  return rows;
}

/** Table bounds: a colspan or a ragged row can no longer multiply the output. */
export const TABLE_MAX_COLUMNS = 64;
export const TABLE_MAX_ROWS = 2000;
export const TABLE_MAX_CHARS = 1_000_000;

/** Text sitting directly in a table, its sections or rows (malformed HTML): kept, after the table. */
function strayTableText(e: HtmlElement, ctx: ConvertContext): string {
  const parts: string[] = [];
  const walk = (n: HtmlElement) => {
    for (const c of n.children) {
      if (c.type === "text") parts.push(inline(c, ctx));
      else if (["thead", "tbody", "tfoot", "tr"].includes(c.name)) walk(c);
    }
  };
  walk(e);
  return cleanInline(parts.join(" "));
}

function renderTable(e: HtmlElement, ctx: ConvertContext): string {
  const stray = strayTableText(e, ctx);
  const table = renderTableRows(e, ctx);
  return [table, stray].filter(Boolean).join("\n\n");
}

function renderTableRows(e: HtmlElement, ctx: ConvertContext): string {
  const all = tableRows(e);
  let droppedCols = false;
  const rows = all.slice(0, TABLE_MAX_ROWS).map((tr) => {
    const cells: string[] = [];
    for (const td of childElements(tr)) {
      if (td.name !== "td" && td.name !== "th") continue;
      if (cells.length >= TABLE_MAX_COLUMNS) {
        droppedCols = true;
        break;
      }
      const text = renderBlocks(td.children, ctx)
        .join("\n")
        .replace(/\|/g, "\\|")
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean)
        .join(" <br> ");
      cells.push(text);
      const span = Math.min(Number.parseInt(td.attrs.colspan ?? "1", 10) || 1, TABLE_MAX_COLUMNS - cells.length + 1);
      for (let k = 1; k < span; k++) cells.push("");
    }
    return cells;
  });
  if (!rows.length) return "";
  let width = 1;
  for (const r of rows) if (r.length > width) width = r.length;
  const line = (r: string[]) => `| ${Array.from({ length: width }, (_, i) => r[i] ?? "").join(" | ")} |`;
  const out = [line(rows[0]), `| ${Array(width).fill("---").join(" | ")} |`];
  let size = out[0].length + out[1].length;
  let kept = 1;
  for (const r of rows.slice(1)) {
    const l = line(r);
    if (size + l.length + 1 > TABLE_MAX_CHARS) break;
    out.push(l);
    size += l.length + 1;
    kept++;
  }
  const droppedRows = all.length - kept;
  if (droppedRows > 0 || droppedCols) {
    gap(ctx, "table_truncated");
    out.push("", `*(table truncated: ${droppedRows > 0 ? `${droppedRows} more rows` : "extra columns"} not imported)*`);
  }
  return out.join("\n");
}

function renderMacro(e: HtmlElement, ctx: ConvertContext): string[] {
  const name = macroName(e);
  const body = childElements(e, "ac:rich-text-body")[0];
  const plain = childElements(e, "ac:plain-text-body")[0];
  if (name === "code" || name === "noformat") {
    return [fence(plain ? textContent(plain) : textContent(body ?? e), macroParam(e, "language") ?? "")];
  }
  if (SILENT_MACROS.has(name)) return [];
  if (name in CALLOUTS || name === "expand") {
    const kind = name === "expand" ? "note" : CALLOUTS[name];
    const title = macroParam(e, "title") ?? "";
    const head = `[!${kind}]${name === "expand" ? "-" : ""}${title ? " " + escapeText(title) : ""}`;
    const inner = body ? nested(() => renderBlocks(body.children, ctx).join("\n\n")) : "";
    return [quote(inner ? `${head}\n${inner}` : head)];
  }
  if (INLINE_MACROS.has(name)) return [cleanInline(inlineMacro(e, ctx))];
  if (body) return renderBlocks(body.children, ctx);
  gap(ctx, `macro:${name}`);
  return [`> [!note] Confluence macro "${escapeText(name)}" was not imported`];
}

/** Convert an HTML/storage-format fragment to Markdown (always ends with "\n" unless empty). */
export function htmlToMarkdown(src: string, ctx: ConvertContext): string {
  return nodesToMarkdown(parseHtml(src).children, ctx);
}

/** Longest Markdown one page may become; the rest is cut with a marker. */
export const MAX_MARKDOWN_CHARS = 4_000_000;

export function nodesToMarkdown(nodes: HtmlNode[], ctx: ConvertContext): string {
  cutEarly = false;
  let joined = renderBlocks(nodes, ctx).join("\n\n");
  if (joined.length > MAX_MARKDOWN_CHARS || cutEarly) {
    cutEarly = false;
    gap(ctx, "page_truncated");
    joined = joined.slice(0, MAX_MARKDOWN_CHARS) + "\n\n*(page truncated: the rest was not imported)*";
  }
  const md = tidyOutsideFences(joined).trim();
  return md ? md + "\n" : "";
}

/**
 * A line that opens (or closes) a fenced code block, after any container
 * prefix our own output gives it (indent, `>`, a list marker): the backtick
 * run's length, or 0. An opener's info string has no backticks (CommonMark),
 * which keeps an inline code span at the start of a line from counting.
 */
function fenceRun(line: string): { ticks: number; rest: string } | null {
  const m = /^(?:[ \t]|>|[-*+](?= )|\d{1,9}[.)](?= ))*(`{3,})([^`]*)$/.exec(line);
  return m ? { ticks: m[1].length, rest: m[2] } : null;
}

/**
 * Drop trailing spaces/tabs and collapse runs of blank lines to one — but only
 * OUTSIDE fenced code, whose text (a Python string with blank lines, trailing
 * spaces that mean something) is kept byte for byte. One forward pass over the
 * lines, so it stays linear however deep the indentation.
 */
export function tidyOutsideFences(src: string): string {
  const out: string[] = [];
  let open = 0; // the open fence's backtick count, 0 outside a fence
  let blank = false;
  for (let start = 0; start <= src.length; ) {
    let end = src.indexOf("\n", start);
    if (end < 0) end = src.length;
    const raw = src.slice(start, end);
    start = end + 1;
    if (open) {
      out.push(raw);
      const f = raw.includes("```") ? fenceRun(raw) : null;
      if (f && f.ticks >= open && !f.rest.trim()) open = 0;
      continue;
    }
    let cut = raw.length;
    while (cut > 0 && (raw.charCodeAt(cut - 1) === 32 || raw.charCodeAt(cut - 1) === 9)) cut--;
    const line = cut === raw.length ? raw : raw.slice(0, cut);
    if (!line) {
      if (!blank && out.length) out.push("");
      blank = true;
      continue;
    }
    blank = false;
    out.push(line);
    const f = line.includes("```") ? fenceRun(line) : null;
    if (f) open = f.ticks;
  }
  return out.join("\n");
}
