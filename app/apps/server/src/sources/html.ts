/**
 * A small, tolerant HTML/XHTML parser for imported content (Confluence storage
 * format and HTML exports). Dependency-free on purpose: it only has to produce
 * a tree good enough to convert to Markdown, never to render or sanitize HTML
 * (nothing it parses is ever served as HTML).
 *
 * Handles: elements with namespaced names (`ac:link`, `ri:page`), quoted and
 * bare attributes, self-closing tags, void elements, comments, CDATA (kept as
 * text, which is how storage format carries code bodies), doctype/processing
 * instructions (dropped), `<script>`/`<style>` (dropped with their content),
 * named and numeric entities, and the common implied end tags (`p`, `li`,
 * `td`/`th`, `tr`). An end tag with no matching open element is ignored.
 */

export interface HtmlElement {
  type: "element";
  name: string; // lower-cased
  attrs: Record<string, string>; // keys lower-cased
  children: HtmlNode[];
  parent: HtmlElement | null;
}
export interface HtmlText {
  type: "text";
  text: string;
  /** True for CDATA content: whitespace is significant. */
  cdata?: boolean;
}
export type HtmlNode = HtmlElement | HtmlText;

const VOID = new Set([
  "area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param",
  "source", "track", "wbr",
]);
const BLOCKS_CLOSING_P = new Set([
  "p", "div", "ul", "ol", "table", "pre", "blockquote", "h1", "h2", "h3", "h4", "h5", "h6",
  "hr", "section", "article", "header", "footer", "dl",
]);

const NAMED: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ndash: "–",
  mdash: "—", hellip: "…", lsquo: "‘", rsquo: "’", ldquo: "“",
  rdquo: "”", bull: "•", middot: "·", copy: "©", reg: "®",
  trade: "™", larr: "←", rarr: "→", uarr: "↑", darr: "↓",
  times: "×", divide: "÷", deg: "°", plusmn: "±", laquo: "«",
  raquo: "»", euro: "€", pound: "£", yen: "¥", cent: "¢",
  sect: "§", para: "¶", zwj: "‍", zwnj: "‌", shy: "",
  eacute: "é", egrave: "è", aacute: "á", agrave: "à", uuml: "ü",
  ouml: "ö", auml: "ä", szlig: "ß", ccedil: "ç", ntilde: "ñ",
  check: "✓",
};

export function decodeEntities(s: string): string {
  if (!s.includes("&")) return s;
  return s.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z][a-zA-Z0-9]*);/g, (m, body: string) => {
    if (body[0] === "#") {
      const code = body[1] === "x" || body[1] === "X" ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return "";
      if (code >= 0xd800 && code <= 0xdfff) return "";
      return String.fromCodePoint(code);
    }
    const v = NAMED[body] ?? NAMED[body.toLowerCase()];
    return v === undefined ? m : v;
  });
}

function el(name: string, attrs: Record<string, string>, parent: HtmlElement | null): HtmlElement {
  return { type: "element", name, attrs, children: [], parent };
}

const ATTR_RE = /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;

function parseAttrs(src: string): Record<string, string> {
  const out: Record<string, string> = {};
  ATTR_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = ATTR_RE.exec(src))) {
    const key = m[1].toLowerCase();
    if (key in out) continue;
    out[key] = decodeEntities(m[2] ?? m[3] ?? m[4] ?? "");
  }
  return out;
}

/** Deepest element nesting kept; deeper elements attach to the deepest open one. */
export const MAX_HTML_DEPTH = 64;
/** Longest start tag looked for; past it the `<` is text (no quadratic quote scans). */
const MAX_TAG_LENGTH = 8192;
const RAW_END: Record<string, RegExp> = {
  script: /<\/script\b[^>]*>/gi,
  style: /<\/style\b[^>]*>/gi,
};
const P_STOP = new Set(["div", "li", "td", "th", "blockquote", "table"]);
const LI_STOP = new Set(["ul", "ol"]);
const CELL_STOP = new Set(["tr", "table"]);
const TR_STOP = new Set(["table"]);
const NO_STOP = new Set<string>();

/**
 * Parse a fragment or document. Never throws, and runs in linear time: one
 * forward scan, raw-text end tags found by a forward regex search from the
 * current position, end tags matched against a stack with per-name open
 * counts (an unmatched closer costs O(1)), and a nesting cap so no walk up the
 * stack is longer than {@link MAX_HTML_DEPTH}.
 */
export function parseHtml(src: string): HtmlElement {
  const root = el("#root", {}, null);
  const stack: HtmlElement[] = [root];
  const open = new Map<string, number>();
  let i = 0;
  const n = src.length;
  const cur = () => stack[stack.length - 1];
  // `indexOf(">", from)` memoised: positions only move forward, so a run of
  // `<` with no `>` after them costs one scan, not one per `<`.
  let gtFrom = -1;
  let gtAt = -1;
  const nextGt = (from: number): number => {
    if (gtFrom >= 0 && from >= gtFrom && (gtAt < 0 || from <= gtAt)) return gtAt;
    gtFrom = from;
    gtAt = src.indexOf(">", from);
    return gtAt;
  };
  // Start tags before this index (inside a region where a quote-aware scan
  // already failed) end at the next `>`, quotes ignored. Keeps the scan linear.
  let plainUntil = 0;

  const pushText = (text: string, cdata = false) => {
    if (!text) return;
    const c = cur();
    const last = c.children[c.children.length - 1];
    if (!cdata && last && last.type === "text" && !last.cdata) last.text += text;
    else c.children.push({ type: "text", text, ...(cdata ? { cdata: true } : {}) });
  };
  const popTo = (idx: number) => {
    while (stack.length > idx) {
      const e = stack.pop()!;
      open.set(e.name, (open.get(e.name) ?? 1) - 1);
    }
  };
  /** Stack index of the nearest open `name` above any `stopAt` element, or -1. */
  const inScope = (name: string, stopAt: Set<string>): number => {
    if (!open.get(name)) return -1;
    for (let k = stack.length - 1; k > 0; k--) {
      const e = stack[k];
      if (e.name === name) return k;
      if (stopAt.has(e.name)) return -1;
    }
    return -1;
  };

  while (i < n) {
    const lt = src.indexOf("<", i);
    if (lt < 0) {
      pushText(decodeEntities(src.slice(i)));
      break;
    }
    if (lt > i) pushText(decodeEntities(src.slice(i, lt)));
    i = lt;
    if (src.startsWith("<!--", i)) {
      const end = src.indexOf("-->", i + 4);
      i = end < 0 ? n : end + 3;
      continue;
    }
    if (src.startsWith("<![CDATA[", i)) {
      const end = src.indexOf("]]>", i + 9);
      pushText(src.slice(i + 9, end < 0 ? n : end), true);
      i = end < 0 ? n : end + 3;
      continue;
    }
    if (src[i + 1] === "!" || src[i + 1] === "?") {
      const end = nextGt(i);
      i = end < 0 ? n : end + 1;
      continue;
    }
    if (src[i + 1] === "/") {
      const end = nextGt(i);
      const name = src.slice(i + 2, end < 0 ? n : end).trim().toLowerCase();
      i = end < 0 ? n : end + 1;
      const k = inScope(name, NO_STOP);
      if (k > 0) popTo(k);
      continue;
    }
    const m = /^<([a-zA-Z][a-zA-Z0-9:_-]{0,100})/.exec(src.slice(i, i + 102));
    if (!m) {
      pushText("<");
      i += 1;
      continue;
    }
    // Find the tag end, respecting quotes, within MAX_TAG_LENGTH.
    let j = i + m[0].length;
    if (i < plainUntil) {
      j = nextGt(j);
      if (j < 0 || j - i > MAX_TAG_LENGTH) {
        pushText("<");
        i += 1;
        continue;
      }
    } else {
      const limit = Math.min(n, i + MAX_TAG_LENGTH);
      let quote: string | null = null;
      while (j < limit) {
        const ch = src[j];
        if (quote) {
          if (ch === quote) quote = null;
        } else if (ch === '"' || ch === "'") quote = ch;
        else if (ch === ">") break;
        j++;
      }
      if (j >= limit) {
        // No end in reach (an unclosed quote, a stray `<`): it is text, and
        // tags starting inside the region just scanned end at a plain `>`.
        plainUntil = limit;
        pushText("<");
        i += 1;
        continue;
      }
    }
    const inner = src.slice(i + m[0].length, j);
    i = j + 1;
    const name = m[1].toLowerCase();
    const selfClosing = inner.trimEnd().endsWith("/");
    const attrs = parseAttrs(selfClosing ? inner.trimEnd().slice(0, -1) : inner);

    const rawEnd = RAW_END[name];
    if (rawEnd && !selfClosing) {
      rawEnd.lastIndex = i;
      const hit = rawEnd.exec(src);
      i = hit ? hit.index + hit[0].length : n;
      continue;
    }

    // Past the nesting cap a non-void start tag is ignored (its text still
    // lands in the deepest open element), and so are its implied ends.
    if (stack.length >= MAX_HTML_DEPTH && !selfClosing && !VOID.has(name)) continue;

    // Implied end tags.
    if (BLOCKS_CLOSING_P.has(name)) {
      const k = inScope("p", P_STOP);
      if (k > 0) popTo(k);
    }
    if (name === "li") {
      const k = inScope("li", LI_STOP);
      if (k > 0) popTo(k);
    }
    if (name === "td" || name === "th") {
      const k = Math.max(inScope("td", CELL_STOP), inScope("th", CELL_STOP));
      if (k > 0) popTo(k);
    }
    if (name === "tr") {
      const k = inScope("tr", TR_STOP);
      if (k > 0) popTo(k);
    }

    const parent = cur();
    const node = el(name, attrs, parent);
    parent.children.push(node);
    if (!selfClosing && !VOID.has(name)) {
      stack.push(node);
      open.set(name, (open.get(name) ?? 0) + 1);
    }
  }
  return root;
}

export function textContent(node: HtmlNode): string {
  if (node.type === "text") return node.text;
  return node.children.map(textContent).join("");
}

/** Depth-first search for the first element matching `pred`. */
export function findElement(node: HtmlElement, pred: (e: HtmlElement) => boolean): HtmlElement | null {
  for (const c of node.children) {
    if (c.type !== "element") continue;
    if (pred(c)) return c;
    const hit = findElement(c, pred);
    if (hit) return hit;
  }
  return null;
}

export function findAll(node: HtmlElement, pred: (e: HtmlElement) => boolean, out: HtmlElement[] = []): HtmlElement[] {
  for (const c of node.children) {
    if (c.type !== "element") continue;
    if (pred(c)) out.push(c);
    findAll(c, pred, out);
  }
  return out;
}

export function childElements(node: HtmlElement, name?: string): HtmlElement[] {
  return node.children.filter(
    (c): c is HtmlElement => c.type === "element" && (name === undefined || c.name === name),
  );
}
