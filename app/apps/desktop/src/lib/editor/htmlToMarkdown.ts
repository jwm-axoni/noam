// HTML → Markdown, for paste.
//
// When you copy from Notion, Google Docs, a webpage, etc., the clipboard carries
// a rich `text/html` flavor. Pasting that verbatim would dump `<div>`/`<table>`
// soup into the buffer, which the Markdown parser turns into a document-spanning
// `HTMLBlock` — and the live-preview renders that as one un-editable block
// widget, trapping the caret (arrows / select-all / mouse selection all die).
//
// So on paste we convert the HTML to clean Markdown ourselves and insert *that*.
// The buffer stays real Markdown, round-trips losslessly, and Notion formatting
// (headings, bold, lists, links, tables) survives as its Markdown equivalent.
// It's a *convert, never embed*: we only read text + known structural tags and
// emit Markdown, so no raw HTML (and no script) ever reaches the document.

/** Block-level tags that break the inline flow and start their own line/para. */
const BLOCK_TAGS = new Set([
  "ADDRESS", "ARTICLE", "ASIDE", "BLOCKQUOTE", "DETAILS", "DIV", "DL", "DD", "DT",
  "FIELDSET", "FIGCAPTION", "FIGURE", "FOOTER", "FORM", "H1", "H2", "H3", "H4",
  "H5", "H6", "HEADER", "HR", "LI", "MAIN", "NAV", "OL", "P", "PRE", "SECTION",
  "TABLE", "UL",
]);

function isElement(n: Node): n is Element {
  return n.nodeType === 1;
}
function isText(n: Node): n is Text {
  return n.nodeType === 3;
}

/** Collapse HTML whitespace runs to single spaces, the way rendering would. */
function collapse(s: string): string {
  return s.replace(/[\t\r\n ]+/g, " ");
}

/** Wrap inline text in `marker` (e.g. `**`), keeping surrounding spaces outside
 *  the markers so we never emit invalid `** bold **`. Empty content → "". */
function emphasize(inner: string, marker: string): string {
  const m = /^(\s*)([\s\S]*?)(\s*)$/.exec(inner);
  if (!m || !m[2]) return inner;
  return `${m[1]}${marker}${m[2]}${marker}${m[3]}`;
}

/** Emphasis an element's inline `style` asks for (Docs/Word use spans). */
function styleOf(el: Element): { bold: boolean; notBold: boolean; italic: boolean; strike: boolean } {
  const css = (el.getAttribute("style") ?? "").toLowerCase();
  const weight = /font-weight\s*:\s*([a-z0-9]+)/.exec(css)?.[1] ?? "";
  const numeric = Number(weight);
  return {
    bold: weight === "bold" || weight === "bolder" || numeric >= 600,
    notBold: weight === "normal" || (numeric > 0 && numeric < 600),
    italic: /font-style\s*:\s*(italic|oblique)/.test(css),
    strike: /text-decoration[a-z-]*\s*:[^;]*line-through/.test(css),
  };
}

/** A link/image address safe to keep: never `javascript:`/`vbscript:`, and
 *  never an inline `data:` blob (an image pasted that way would dump kilobytes
 *  of base64 into the note). Protocol-relative `//host/x` gets `https:`. */
function safeUrl(raw: string | null): string | null {
  const v = (raw ?? "").trim();
  if (!v || /^(javascript|vbscript|data):/i.test(v.replace(/[\s\u0000-\u001f]/g, ""))) return null;
  return v.startsWith("//") ? `https:${v}` : v;
}

/** Does any descendant start a block? An inline wrapper (Google Docs' outer
 *  `<b>`, a `<span>`) holding paragraphs must be walked as a container. */
function containsBlock(el: Element): boolean {
  for (const c of Array.from(el.children)) {
    if (BLOCK_TAGS.has(c.tagName) || containsBlock(c)) return true;
  }
  return false;
}

/** `**whole text**` → `whole text` (a heading or header cell is already bold). */
function unwrapWholeBold(text: string): string {
  const m = /^\*\*([^*]+)\*\*$/.exec(text);
  return m ? m[1] : text;
}

/** Marks currently open on the ancestors of the node being rendered. */
const openMarks = { bold: 0, italic: 0, strike: 0 };

type Marks = { bold: boolean; italic: boolean; strike: boolean };

/** The marks `el` opens that are not already open on an ancestor. */
function marksOpenedBy(el: Element, style = styleOf(el)): Marks {
  const tag = el.tagName;
  const isB = tag === "STRONG" || tag === "B";
  const isI = tag === "EM" || tag === "I";
  const isS = tag === "S" || tag === "DEL" || tag === "STRIKE";
  return {
    bold: (isB ? !style.notBold : style.bold) && openMarks.bold === 0,
    italic: (isI || style.italic) && openMarks.italic === 0,
    strike: (isS || style.strike) && openMarks.strike === 0,
  };
}

/** Marks opened by inline wrappers that hold whole paragraphs
 *  (`<b><p>a</p><p>b</p></b>`); each paragraph inside gets them. */
const blockMarks: Marks[] = [];

function applyBlockMarks(text: string): string {
  let out = text;
  for (const m of blockMarks) {
    if (m.strike) out = emphasize(out, "~~");
    if (m.italic) out = emphasize(out, "*");
    if (m.bold) out = emphasize(out, "**");
  }
  return out;
}

/** Render the inline (character-level) content of a node to Markdown. */
function inline(node: Node): string {
  if (isText(node)) return collapse(node.data);
  if (!isElement(node)) return "";

  const tag = node.tagName;
  const style = styleOf(node);
  // Which marks this element opens. A mark already open on an ancestor is not
  // opened again (`<b><span style="font-weight:700">x</span></b>` → `**x**`),
  // which is tracked as depth rather than by inspecting the rendered text, so
  // a literal `**kwargs` inside bold is never touched.
  const { bold, italic, strike } = marksOpenedBy(node, style);
  if (bold) openMarks.bold++;
  if (italic) openMarks.italic++;
  if (strike) openMarks.strike++;
  let kids: string;
  try {
    kids = childrenInline(node);
  } finally {
    if (bold) openMarks.bold--;
    if (italic) openMarks.italic--;
    if (strike) openMarks.strike--;
  }
  const marked = (text: string) => wrapMarks(text, { bold, italic, strike });

  switch (tag) {
    case "STRONG":
    case "B":
    case "EM":
    case "I":
    case "S":
    case "DEL":
    case "STRIKE":
      return marked(kids);
    case "CODE":
    case "KBD":
    case "SAMP":
      // Inline code: raw text, never re-processed (so `**` inside stays literal).
      return `\`${(node.textContent ?? "").replace(/\s+/g, " ").trim()}\``;
    case "BR":
      return "  \n";
    case "A": {
      const href = safeUrl(node.getAttribute("href"));
      const text = kids.trim() || href || "";
      return marked(href ? `[${text}](${href})` : kids);
    }
    case "IMG": {
      const src = safeUrl(node.getAttribute("src"));
      const alt = (node.getAttribute("alt") ?? "").trim();
      return src ? `![${alt}](${src})` : "";
    }
    default:
      // Rich editors (Google Docs, Word) carry emphasis as inline styles on
      // plain spans rather than as <b>/<i> tags.
      return marked(kids);
  }
}

/** `text` wrapped in the given marks (strike innermost, bold outermost). */
function wrapMarks(text: string, m: Marks): string {
  let out = text;
  if (m.strike) out = emphasize(out, "~~");
  if (m.italic) out = emphasize(out, "*");
  if (m.bold) out = emphasize(out, "**");
  return out;
}

/** Plain inline wrappers whose only effect is the marks they open. */
const MARK_ONLY_TAGS = new Set(["B", "STRONG", "EM", "I", "S", "DEL", "STRIKE", "SPAN", "FONT", "U"]);

/** Which marks a mark-only wrapper opens here, as a key; null for anything else. */
function markGroupKey(n: Node): string | null {
  if (!isElement(n) || !MARK_ONLY_TAGS.has(n.tagName)) return null;
  const m = marksOpenedBy(n);
  return m.bold || m.italic || m.strike ? `${+m.bold}${+m.italic}${+m.strike}` : null;
}

/**
 * Render a run of sibling inline nodes. Neighbouring wrappers that open the
 * same marks (`<b>wo</b><b>rd</b>`, which Google Docs makes when a colour
 * changes mid-word) are rendered as ONE run (`**word**`) from their combined
 * children, so the merge happens on the HTML, never by cutting markers out of
 * rendered text: literal `*`/`~` and nested marks are untouched. Glued,
 * `**wo****rd**` parses as one bold run with a literal `****` inside.
 * Different neighbours are joined as they are, so a word whose formatting
 * changes mid-word (`**Hel***lo*`) stays whole.
 */
function inlineNodes(input: Node[]): string {
  // A wrapper that opens nothing here (a colour span, a `<b>` inside bold)
  // renders as just its children, so it is unwrapped first: that lets the
  // runs on either side of `<span><i>a</i></span><span><i>b</i></span>` meet.
  const nodes: Node[] = [];
  const unwrap = (n: Node) => {
    if (isElement(n) && MARK_ONLY_TAGS.has(n.tagName) && markGroupKey(n) === null) n.childNodes.forEach(unwrap);
    else nodes.push(n);
  };
  input.forEach(unwrap);
  let out = "";
  for (let i = 0; i < nodes.length; ) {
    const key = markGroupKey(nodes[i]);
    let j = i + 1;
    if (key) while (j < nodes.length && markGroupKey(nodes[j]) === key) j++;
    if (j - i > 1) {
      const group = nodes.slice(i, j) as Element[];
      const m = marksOpenedBy(group[0]);
      if (m.bold) openMarks.bold++;
      if (m.italic) openMarks.italic++;
      if (m.strike) openMarks.strike++;
      let kids: string;
      try {
        kids = inlineNodes(group.flatMap((e) => Array.from(e.childNodes)));
      } finally {
        if (m.bold) openMarks.bold--;
        if (m.italic) openMarks.italic--;
        if (m.strike) openMarks.strike--;
      }
      out += wrapMarks(kids, m);
    } else {
      out += inline(nodes[i]);
    }
    i = j;
  }
  return out;
}

/** Concatenate the inline rendering of a node's children. */
function childrenInline(el: Element): string {
  return inlineNodes(Array.from(el.childNodes));
}

/** Prefix every line of `text` with `prefix` (first line included). */
function prefixLines(text: string, prefix: string): string {
  return text
    .split("\n")
    .map((l) => prefix + l)
    .join("\n");
}

/** Render a `<ul>`/`<ol>` (recursing for nested lists) into Markdown list lines. */
function renderList(list: Element, depth: number): string {
  const ordered = list.tagName === "OL";
  const indent = "  ".repeat(depth);
  const items: string[] = [];
  let n = Number(list.getAttribute("start") ?? "1") || 1;

  Array.from(list.children).forEach((li) => {
    if (li.tagName !== "LI") return;
    const marker = ordered ? `${n++}. ` : "- ";

    // An <li> mixes its own inline text with nested lists / block children.
    // Pull nested lists out so they indent under the item; the rest is the
    // item's own content.
    const nested: string[] = [];
    const ownParts: string[] = [];
    // The item's loose inline text, which gets the marks of a wrapper around
    // the whole list (`<b><ul><li>…</li></ul></b>`); its block children
    // (an `<li><p>`) get them through their own renderer.
    let runNodes: Node[] = [];
    const flushRun = () => {
      const run = inlineNodes(runNodes);
      runNodes = [];
      const t = run.trim();
      // A function replacer: `$$`, `$&` in the item are text, not patterns.
      if (t) ownParts.push(run.replace(t, () => applyBlockMarks(t)));
      else if (run) ownParts.push(run);
    };
    Array.from(li.childNodes).forEach((c) => {
      if (isElement(c) && (c.tagName === "UL" || c.tagName === "OL")) {
        flushRun();
        nested.push(renderList(c, depth + 1));
      } else if (isElement(c) && BLOCK_TAGS.has(c.tagName)) {
        flushRun();
        // Each block child on its own line, so neighbouring blocks never glue
        // (`**one****two**`); the item keeps one paragraph of lines.
        ownParts.push(...renderBlock(c, depth).map((b) => `\n${b}\n`));
      } else {
        runNodes.push(c);
      }
    });
    flushRun();

    const own = ownParts.join("").replace(/\n{2,}/g, "\n").trim();
    // Continuation lines sit under the item's text (3 spaces after `1. `),
    // or a quote, table or fence inside the item would leave the list.
    const pad = indent + " ".repeat(marker.length);
    // First line carries the marker; wrapped continuation lines align under it.
    const body = own
      .split("\n")
      .map((l, i) => (i === 0 ? `${indent}${marker}${l}` : `${pad}${l}`))
      .join("\n");
    items.push(body + (nested.length ? "\n" + nested.join("\n") : ""));
  });

  return items.join("\n");
}

/** A cell's inline runs, with a space around each block child (a cell's paragraphs). */
function cellInline(cell: Element): string {
  let out = "";
  let run: Node[] = [];
  for (const n of Array.from(cell.childNodes)) {
    if (isElement(n) && BLOCK_TAGS.has(n.tagName)) {
      out += inlineNodes(run) + ` ${inline(n)} `;
      run = [];
    } else run.push(n);
  }
  return out + inlineNodes(run);
}

/** Render a `<table>` as a GFM pipe table (best-effort; falls back to rows). */
function renderTable(table: Element): string {
  const rows = Array.from(table.querySelectorAll("tr"));
  if (!rows.length) return "";
  const cellsOf = (tr: Element) =>
    Array.from(tr.querySelectorAll("th,td")).map((c) =>
      // Inline runs keep their adjacency (`<span>12</span><span>34</span>` is
      // 1234); only block children (a cell's paragraphs) get a space between.
      cellInline(c)
        .trim()
        // A wrapper around the whole table marks every cell.
        .replace(/^.+$/s, (t) => applyBlockMarks(t))
        .replace(/\|/g, "\\|")
        .replace(/\s*\n\s*/g, " ")
        .replace(/ {2,}/g, " ")
        .trim()
    );

  const grid = rows.map(cellsOf).filter((r) => r.length);
  if (!grid.length) return "";
  const width = Math.max(...grid.map((r) => r.length));
  const pad = (r: string[]) => r.concat(Array(width - r.length).fill(""));

  const header = pad(grid[0]).map(unwrapWholeBold);
  const bodyRows = grid.slice(1).map(pad);
  const lines = [
    `| ${header.join(" | ")} |`,
    `| ${header.map(() => "---").join(" | ")} |`,
    ...bodyRows.map((r) => `| ${r.join(" | ")} |`),
  ];
  return lines.join("\n");
}

/** Render one block-level element to zero or more Markdown blocks. */
function renderBlock(el: Element, depth: number): string[] {
  const tag = el.tagName;

  switch (tag) {
    case "H1":
    case "H2":
    case "H3":
    case "H4":
    case "H5":
    case "H6": {
      const level = Number(tag[1]);
      const raw = childrenInline(el).trim();
      const text = raw ? unwrapWholeBold(applyBlockMarks(raw)) : "";
      return text ? [`${"#".repeat(level)} ${text}`] : [];
    }
    case "HR":
      return ["---"];
    case "PRE": {
      // Preserve code verbatim inside a fence; keep the language if tagged.
      const code = el.querySelector("code");
      const lang = code
        ? (code.className.match(/language-([\w-]+)/)?.[1] ?? "")
        : "";
      const text = (el.textContent ?? "").replace(/\n$/, "");
      return ["```" + lang + "\n" + text + "\n```"];
    }
    case "BLOCKQUOTE": {
      const inner = renderChildren(el, depth).join("\n\n");
      return inner ? [prefixLines(inner, "> ")] : [];
    }
    case "UL":
    case "OL": {
      const list = renderList(el, depth);
      return list ? [list] : [];
    }
    case "TABLE": {
      const t = renderTable(el);
      return t ? [t] : [];
    }
    case "P":
    case "FIGCAPTION": {
      const text = childrenInline(el).trim();
      return text ? [applyBlockMarks(text)] : [];
    }
    case "FIGURE":
    case "DIV":
    case "SECTION":
    case "ARTICLE":
    case "HEADER":
    case "FOOTER":
    case "MAIN":
    case "ASIDE":
    case "NAV":
    case "DETAILS":
    case "DL":
    case "DD":
    case "DT":
    case "ADDRESS":
    case "FIELDSET":
    case "FORM":
      // Structural wrapper: flatten to whatever its children render to.
      return renderChildren(el, depth);
    default:
      return renderChildren(el, depth);
  }
}

/** Walk a container's children, grouping runs of inline nodes into paragraphs
 *  and rendering block children on their own. Returns a list of Markdown blocks. */
function renderChildren(parent: Element, depth: number): string[] {
  const out: string[] = [];
  let buf: Node[] = [];
  const flush = () => {
    const s = inlineNodes(buf).trim();
    if (s) out.push(applyBlockMarks(s));
    buf = [];
  };
  parent.childNodes.forEach((c) => {
    if (isElement(c) && BLOCK_TAGS.has(c.tagName)) {
      flush();
      out.push(...renderBlock(c, depth));
    } else if (isElement(c) && containsBlock(c)) {
      flush();
      // An inline wrapper around paragraphs (`<b><p>…</p></b>`): its marks
      // apply to each paragraph inside, opened once.
      const marks = marksOpenedBy(c);
      if (marks.bold) openMarks.bold++;
      if (marks.italic) openMarks.italic++;
      if (marks.strike) openMarks.strike++;
      blockMarks.push(marks);
      try {
        out.push(...renderChildren(c, depth));
      } finally {
        blockMarks.pop();
        if (marks.bold) openMarks.bold--;
        if (marks.italic) openMarks.italic--;
        if (marks.strike) openMarks.strike--;
      }
    } else {
      buf.push(c);
    }
  });
  flush();
  return out;
}

/**
 * Convert a parsed HTML body (or any container element) to Markdown. Exposed for
 * unit tests; the paste path uses {@link htmlClipboardToMarkdown}.
 */
export function htmlElementToMarkdown(root: Element): string {
  const blocks = containsBlock(root)
    ? renderChildren(root, 0)
    : [childrenInline(root).trim()].filter(Boolean);
  return blocks.join("\n\n").replace(/\n{3,}/g, "\n\n").trim();
}

/** Word's list level for a paragraph (`mso-list:l0 level2 lfo1` → 2), or 0
 *  when the paragraph is not one of Word's fake list items. */
function wordListLevel(p: Element): number {
  const css = p.getAttribute("style") ?? "";
  const m = /mso-list:\s*l\d+\s+level(\d+)/i.exec(css);
  // A MsoListParagraph class alone is continuation text under an item.
  return m ? Number(m[1]) : 0;
}

/** Which Word list a paragraph belongs to (`mso-list:l3 …` → "l3"). */
function wordListId(p: Element): string {
  // The definition (lN) AND the instance (lfoN): two lists can share a
  // definition yet number separately.
  const m = /mso-list:\s*(l\d+)(?:\s+level\d+)?(?:\s+(lfo\d+))?/i.exec(p.getAttribute("style") ?? "");
  return m ? `${m[1]}:${m[2] ?? ""}` : "";
}

/**
 * Word does not copy lists as `<ul>`/`<ol>`. Each item is a `<p>` styled
 * `mso-list:…` whose bullet ("·", "o", "1.") is typed text inside a
 * `mso-list:Ignore` span. Rebuild real lists from runs of those paragraphs and
 * drop the typed bullets, plus Word's empty `<o:p>` tags.
 */
function normalizeWordLists(doc: Document): void {
  doc.querySelectorAll("o\\:p").forEach((n) => n.remove());
  const paras = Array.from(doc.querySelectorAll("p")).filter((p) => wordListLevel(p) > 0);
  if (!paras.length) return;
  // Every list rooted at depth 0 of the current run, deepest last.
  let stack: Element[] = [];
  let lastPara: Element | null = null;
  let lastId = "";
  for (const p of paras) {
    const id = wordListId(p);
    const ignore = Array.from(p.querySelectorAll("span")).find((s) =>
      /mso-list:\s*ignore/i.test(s.getAttribute("style") ?? ""),
    );
    const marker = (ignore?.textContent ?? "").replace(/\u00a0/g, " ").trim();
    ignore?.remove();
    const ordered = /^(\d+|[a-z]|[ivxlc]+)[.)]$/i.test(marker);
    // A paragraph that does not directly follow the previous list item starts
    // a fresh list.
    if (!lastPara || p.previousElementSibling !== lastPara || id !== lastId) stack = [];
    lastId = id;
    // A run that opens below level 1 starts at the top, not under an empty item.
    const level = Math.min(wordListLevel(p), stack.length + 1);
    while (stack.length > level) stack.pop();
    while (stack.length < level) {
      const list = doc.createElement(ordered ? "ol" : "ul");
      const start = /^(\d+)/.exec(marker)?.[1];
      if (ordered && start && start !== "1") list.setAttribute("start", start);
      const parentList = stack[stack.length - 1];
      if (parentList) {
        const host = parentList.lastElementChild ?? parentList.appendChild(doc.createElement("li"));
        host.appendChild(list);
      } else {
        p.before(list);
      }
      stack.push(list);
    }
    const li = doc.createElement("li");
    while (p.firstChild) li.appendChild(p.firstChild);
    stack[stack.length - 1].appendChild(li);
    // Keep the emptied <p> as the run's anchor until the next item is checked.
    lastPara?.remove();
    lastPara = p;
  }
  lastPara?.remove();
}

/**
 * Convert an HTML clipboard string to Markdown. Returns "" when the input has no
 * usable content (caller then falls back to plain-text paste). Never returns raw
 * HTML. Uses DOMParser, so it runs in the webview (and jsdom under test).
 */
export function htmlClipboardToMarkdown(html: string): string {
  let doc: Document;
  try {
    doc = new DOMParser().parseFromString(html, "text/html");
  } catch {
    return "";
  }
  // Drop anything that could carry script/style noise before walking.
  doc.querySelectorAll("script,style,noscript,head").forEach((n) => n.remove());
  normalizeWordLists(doc);
  return htmlElementToMarkdown(doc.body);
}
