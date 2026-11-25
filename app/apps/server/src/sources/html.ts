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
const RAW_DROP = new Set(["script", "style"]);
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

/** Parse a fragment or document. Never throws. */
export function parseHtml(src: string): HtmlElement {
  const root = el("#root", {}, null);
  let cur = root;
  let i = 0;
  const n = src.length;

  const pushText = (text: string, cdata = false) => {
    if (!text) return;
    const last = cur.children[cur.children.length - 1];
    if (!cdata && last && last.type === "text" && !last.cdata) last.text += text;
    else cur.children.push({ type: "text", text, ...(cdata ? { cdata: true } : {}) });
  };
  const inScope = (name: string, stopAt: Set<string>): HtmlElement | null => {
    for (let e: HtmlElement | null = cur; e && e !== root; e = e.parent) {
      if (e.name === name) return e;
      if (stopAt.has(e.name)) return null;
    }
    return null;
  };
  const closeTo = (target: HtmlElement) => {
    cur = target.parent ?? root;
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
      const end = src.indexOf(">", i);
      i = end < 0 ? n : end + 1;
      continue;
    }
    if (src[i + 1] === "/") {
      const end = src.indexOf(">", i);
      const name = src.slice(i + 2, end < 0 ? n : end).trim().toLowerCase();
      i = end < 0 ? n : end + 1;
      const open = inScope(name, new Set());
      if (open) closeTo(open);
      continue;
    }
    const m = /^<([a-zA-Z][a-zA-Z0-9:_-]*)/.exec(src.slice(i, i + 200));
    if (!m) {
      pushText("<");
      i += 1;
      continue;
    }
    // Find the tag end, respecting quotes.
    let j = i + m[0].length;
    let quote: string | null = null;
    while (j < n) {
      const ch = src[j];
      if (quote) {
        if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'") quote = ch;
      else if (ch === ">") break;
      j++;
    }
    const inner = src.slice(i + m[0].length, j);
    i = j + 1;
    const name = m[1].toLowerCase();
    const selfClosing = inner.trimEnd().endsWith("/");
    const attrs = parseAttrs(selfClosing ? inner.trimEnd().slice(0, -1) : inner);

    if (RAW_DROP.has(name)) {
      const close = src.toLowerCase().indexOf(`</${name}`, i);
      if (close < 0) i = n;
      else {
        const gt = src.indexOf(">", close);
        i = gt < 0 ? n : gt + 1;
      }
      continue;
    }

    // Implied end tags.
    if (BLOCKS_CLOSING_P.has(name)) {
      const p = inScope("p", new Set(["div", "li", "td", "th", "blockquote", "table"]));
      if (p) closeTo(p);
    }
    if (name === "li") {
      const li = inScope("li", new Set(["ul", "ol"]));
      if (li) closeTo(li);
    }
    if (name === "td" || name === "th") {
      const cell = inScope("td", new Set(["tr", "table"])) ?? inScope("th", new Set(["tr", "table"]));
      if (cell) closeTo(cell);
    }
    if (name === "tr") {
      const tr = inScope("tr", new Set(["table"]));
      if (tr) closeTo(tr);
    }

    const node = el(name, attrs, cur);
    cur.children.push(node);
    if (!selfClosing && !VOID.has(name)) cur = node;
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
