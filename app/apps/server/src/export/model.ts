import { marked, type Token, type Tokens } from "marked";
import { relAssetPath, stripFrontmatter } from "../render/note-html.js";

/**
 * The page's markdown, parsed once into a small format-neutral block model
 * that the Word and PDF writers both walk. Parsing is `marked`'s lexer only —
 * nothing here ever produces HTML, so raw HTML in a note stays visible text
 * in the export, the same posture as the public page.
 *
 * Deliberately a subset, like `render/note-html.ts`: headings, paragraphs,
 * bold/italic/strikethrough/inline code, links (http/https/mailto only),
 * images, nested and task lists, quotes, code blocks, tables and rules.
 * Wikilinks export as their visible text. Obsidian comments (`%%…%%`) are
 * private notes-to-self and never leave in a Word or PDF file.
 */

export interface Run {
  text: string;
  bold?: boolean;
  italic?: boolean;
  strike?: boolean;
  code?: boolean;
  /** Only http(s) and mailto targets survive; anything else is plain text. */
  link?: string;
}

export interface ListItem {
  runs: Run[];
  /** null = not a task item. */
  checked: boolean | null;
  children: Block[];
}

export type Block =
  | { kind: "heading"; level: 1 | 2 | 3 | 4 | 5 | 6; runs: Run[] }
  | { kind: "paragraph"; runs: Run[] }
  | { kind: "image"; relPath: string | null; alt: string }
  | { kind: "list"; ordered: boolean; start: number; items: ListItem[] }
  | { kind: "quote"; blocks: Block[] }
  | { kind: "code"; text: string }
  | { kind: "table"; header: Run[][]; rows: Run[][][]; align: Array<"left" | "center" | "right" | null> }
  | { kind: "rule" };

const SAFE_LINK_RE = /^(https?:\/\/|mailto:)/i;

/** Remove `%%comments%%` (inline or spanning lines), outside fenced code. */
export function stripComments(md: string): string {
  const out: string[] = [];
  let fence: string | null = null;
  let inComment = false;
  for (const line of md.split("\n")) {
    const f = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
    if (!inComment && f) {
      if (fence === null) fence = f[1][0];
      else if (f[1][0] === fence) fence = null;
      out.push(line);
      continue;
    }
    if (fence !== null) {
      out.push(line);
      continue;
    }
    let rest = line;
    let kept = "";
    for (;;) {
      const at = rest.indexOf("%%");
      if (at === -1) {
        if (!inComment) kept += rest;
        break;
      }
      if (!inComment) kept += rest.slice(0, at);
      inComment = !inComment;
      rest = rest.slice(at + 2);
    }
    // A line that was only a comment disappears instead of leaving a blank.
    if (kept.trim() === "" && line.trim() !== "") continue;
    out.push(kept);
  }
  return out.join("\n");
}

/** `[[Target|Alias]]` → `Alias`, `[[Target]]` → `Target`, `![[x]]` → `x`. */
function wikilinkText(s: string): string {
  return s.replace(/!?\[\[([^\[\]\n]+)\]\]/g, (_m, inner: string) => {
    const bar = inner.indexOf("|");
    const shown = bar === -1 ? inner : inner.slice(bar + 1);
    return shown.split("#")[0].trim() || inner;
  });
}

function safeDecode(s: string): string {
  try {
    return decodeURI(s);
  } catch {
    return s;
  }
}

/** The few entities `marked` leaves in text tokens. */
function decode(s: string): string {
  return s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&");
}

interface Marks {
  bold?: boolean;
  italic?: boolean;
  strike?: boolean;
  link?: string;
}

function inline(tokens: Token[] | undefined, marks: Marks, out: Run[], images: Block[] | null): void {
  for (const t of tokens ?? []) {
    switch (t.type) {
      case "strong":
        inline((t as Tokens.Strong).tokens, { ...marks, bold: true }, out, images);
        break;
      case "em":
        inline((t as Tokens.Em).tokens, { ...marks, italic: true }, out, images);
        break;
      case "del":
        inline((t as Tokens.Del).tokens, { ...marks, strike: true }, out, images);
        break;
      case "codespan":
        out.push({ ...marks, text: decode((t as Tokens.Codespan).text), code: true });
        break;
      case "br":
        out.push({ ...marks, text: "\n" });
        break;
      case "link": {
        const l = t as Tokens.Link;
        const href = SAFE_LINK_RE.test(l.href) ? l.href : undefined;
        inline(l.tokens, { ...marks, link: href ?? marks.link }, out, images);
        break;
      }
      case "image": {
        const img = t as Tokens.Image;
        if (images) images.push({ kind: "image", relPath: relAssetPath(safeDecode(img.href)), alt: img.text });
        else out.push({ ...marks, text: img.text ? `[${img.text}]` : "[image]" });
        break;
      }
      case "text": {
        const tx = t as Tokens.Text;
        if (tx.tokens && tx.tokens.length > 0) inline(tx.tokens, marks, out, images);
        else out.push({ ...marks, text: wikilinkText(decode(tx.text)) });
        break;
      }
      case "escape":
        out.push({ ...marks, text: decode((t as Tokens.Escape).text) });
        break;
      default:
        // html and anything unknown: the raw source, as visible text.
        if ("raw" in t && typeof t.raw === "string") out.push({ ...marks, text: t.raw });
    }
  }
}

/** Merge neighbours with identical marks so writers emit fewer runs. */
function tidy(runs: Run[]): Run[] {
  const out: Run[] = [];
  for (const r of runs) {
    if (r.text === "") continue;
    const p = out[out.length - 1];
    if (p && p.bold === r.bold && p.italic === r.italic && p.strike === r.strike && p.code === r.code && p.link === r.link) {
      p.text += r.text;
    } else out.push({ ...r });
  }
  return out;
}

function runsOf(tokens: Token[] | undefined): Run[] {
  const out: Run[] = [];
  inline(tokens, {}, out, null);
  return tidy(out);
}

/** A paragraph's runs, with its images lifted out as their own blocks. */
function paragraph(tokens: Token[] | undefined, into: Block[]): void {
  const runs: Run[] = [];
  const images: Block[] = [];
  inline(tokens, {}, runs, images);
  const t = tidy(runs);
  if (t.some((r) => r.text.trim() !== "")) into.push({ kind: "paragraph", runs: t });
  into.push(...images);
}

function blocks(tokens: Token[]): Block[] {
  const out: Block[] = [];
  for (const t of tokens) {
    switch (t.type) {
      case "heading": {
        const h = t as Tokens.Heading;
        out.push({ kind: "heading", level: Math.min(6, Math.max(1, h.depth)) as 1, runs: runsOf(h.tokens) });
        break;
      }
      case "paragraph":
        paragraph((t as Tokens.Paragraph).tokens, out);
        break;
      case "text": {
        const tx = t as Tokens.Text;
        paragraph(tx.tokens ?? [{ type: "text", raw: tx.text, text: tx.text } as Tokens.Text], out);
        break;
      }
      case "list": {
        const l = t as Tokens.List;
        out.push({
          kind: "list",
          ordered: l.ordered,
          start: typeof l.start === "number" ? l.start : 1,
          items: l.items.map((it) => {
            const inner = blocks(it.tokens);
            // The item's own line is its first paragraph; the rest nests.
            const first = inner[0]?.kind === "paragraph" ? inner.shift() : undefined;
            return {
              runs: first && first.kind === "paragraph" ? first.runs : [],
              checked: it.task ? Boolean(it.checked) : null,
              children: inner,
            };
          }),
        });
        break;
      }
      case "blockquote":
        out.push({ kind: "quote", blocks: blocks((t as Tokens.Blockquote).tokens) });
        break;
      case "code":
        out.push({ kind: "code", text: (t as Tokens.Code).text });
        break;
      case "table": {
        const tb = t as Tokens.Table;
        out.push({
          kind: "table",
          header: tb.header.map((c) => runsOf(c.tokens)),
          rows: tb.rows.map((r) => r.map((c) => runsOf(c.tokens))),
          align: tb.align,
        });
        break;
      }
      case "hr":
        out.push({ kind: "rule" });
        break;
      case "space":
      case "def":
        break;
      default:
        if ("raw" in t && typeof t.raw === "string" && t.raw.trim() !== "") {
          out.push({ kind: "paragraph", runs: [{ text: t.raw.trim() }] });
        }
    }
  }
  return out;
}

/** Parse a page's markdown (frontmatter and comments dropped) into blocks. */
export function parsePage(md: string): Block[] {
  const body = stripComments(stripFrontmatter(md.replace(/\r\n?/g, "\n")));
  return blocks(marked.lexer(body, { gfm: true }));
}

/** Every vault-relative image path the blocks embed, in order, deduplicated. */
export function imagePaths(bs: Block[]): string[] {
  const seen = new Set<string>();
  const walk = (list: Block[]) => {
    for (const b of list) {
      if (b.kind === "image" && b.relPath) seen.add(b.relPath);
      else if (b.kind === "quote") walk(b.blocks);
      else if (b.kind === "list") for (const it of b.items) walk(it.children);
    }
  };
  walk(bs);
  return [...seen];
}

/** True when the page's first block is a level-1 heading (it is then the title). */
export function opensWithH1(bs: Block[]): boolean {
  return bs[0]?.kind === "heading" && bs[0].level === 1;
}
