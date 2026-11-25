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

function codeSpan(text: string): string {
  const t = text.replace(/\s+/g, " ");
  if (!t.trim()) return t;
  let ticks = "`";
  while (t.includes(ticks)) ticks += "`";
  const pad = t.startsWith("`") || t.endsWith("`") ? " " : "";
  return `${ticks}${pad}${t}${pad}${ticks}`;
}

function fence(body: string, lang: string): string {
  let f = "```";
  while (body.includes(f)) f += "`";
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

function quote(lines: string, prefix = "> "): string {
  return lines
    .split("\n")
    .map((l) => (l ? `${prefix}${l}` : prefix.trimEnd()))
    .join("\n");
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
      return [quote(renderBlocks(e.children, ctx).join("\n\n"))];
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
    if (c.type !== "element") continue;
    const marker = ordered ? `${start + idx}. ` : "- ";
    const blocks = c.name === "li" ? renderBlocks(c.children, ctx) : renderBlock(c, ctx);
    if (c.name !== "li" && (c.name === "ul" || c.name === "ol") && items.length) {
      // A list nested directly in a list (no <li>): attach to the previous item.
      const pad = " ".repeat(ordered ? `${start + idx - 1}. `.length : 2);
      items[items.length - 1] += "\n" + blocks.join("\n").split("\n").map((l) => pad + l).join("\n");
      continue;
    }
    const body = blocks.join("\n") || "";
    const pad = " ".repeat(marker.length);
    const lines = body.split("\n");
    items.push(marker + lines[0] + lines.slice(1).map((l) => "\n" + (l ? pad + l : "")).join(""));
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

function renderTable(e: HtmlElement, ctx: ConvertContext): string {
  const rows = tableRows(e).map((tr) => {
    const cells: string[] = [];
    for (const td of childElements(tr)) {
      if (td.name !== "td" && td.name !== "th") continue;
      const text = renderBlocks(td.children, ctx)
        .join("\n")
        .replace(/\|/g, "\\|")
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean)
        .join(" <br> ");
      cells.push(text);
      const span = Math.min(Number.parseInt(td.attrs.colspan ?? "1", 10) || 1, 50);
      for (let k = 1; k < span; k++) cells.push("");
    }
    return cells;
  });
  if (!rows.length) return "";
  const width = Math.max(1, ...rows.map((r) => r.length));
  const line = (r: string[]) => `| ${Array.from({ length: width }, (_, i) => r[i] ?? "").join(" | ")} |`;
  return [line(rows[0]), `| ${Array(width).fill("---").join(" | ")} |`, ...rows.slice(1).map(line)].join("\n");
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
    const inner = body ? renderBlocks(body.children, ctx).join("\n\n") : "";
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

export function nodesToMarkdown(nodes: HtmlNode[], ctx: ConvertContext): string {
  const md = renderBlocks(nodes, ctx)
    .join("\n\n")
    .replace(/[ \t]+$/gm, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return md ? md + "\n" : "";
}
