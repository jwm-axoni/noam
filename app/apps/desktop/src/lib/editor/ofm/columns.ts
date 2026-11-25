// Columns — a `::: columns` fence, `+++` between columns, `:::` to close.
//
//     ::: columns
//     ## Before you travel
//     Book two weeks ahead.
//     +++
//     ## After you're back
//     Submit receipts within 30 days.
//     :::
//
// The file stays readable Markdown: any other reader shows the fence lines as
// short paragraphs around the content, in order, and an agent reads the
// columns top to bottom. Nothing in the markdown PARSER knows about it — like
// callouts, it is a look, so this is a decoration layer over a line scan.
//
// Live preview draws an unedited fence as ONE block widget, the columns side
// by side (stacked below 700 px). The reveal rule is LINE scope, the same as
// every other block widget: a selection on any line of the fence shows the raw
// text, so you edit columns as the Markdown they are. Inside a column the
// widget renders headings, list items, tasks, quotes and paragraphs, with the
// inline Markdown drawn by the table cell renderer (DOM-built, never
// `innerHTML`). Anything richer (a table, a fence, an embed inside a column)
// shows as its text until you click in.
//
// Block decorations have to come from a StateField (CodeMirror refuses block
// replaces from a view plugin), and livePreview's own block widgets skip
// anything inside a rendered fence (`columnsRangesFor`), so two block replaces
// never overlap.

import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import { type EditorState, type Range, StateField } from "@codemirror/state";
import { Decoration, type DecorationSet, EditorView, WidgetType } from "@codemirror/view";
import { frontmatterField } from "../frontmatter";
import { activeLineChecker, lineSpanChecker, setFocused } from "../reveal";
import { renderCellInto } from "../table/render";
import { viewMode } from "../viewMode";

export const COLUMNS_OPEN_RE = /^:::[ \t]*columns[ \t]*$/;
export const COLUMNS_CLOSE_RE = /^:::[ \t]*$/;
export const COLUMNS_SEP_RE = /^\+\+\+[ \t]*$/;
const FENCE_RE = /^[ \t]{0,3}(`{3,}|~{3,})/;

export interface ColumnsBlock {
  /** Start of the `::: columns` line. */
  from: number;
  /** End of the closing `:::` line (before its newline). */
  to: number;
  /** Each column's raw Markdown, separators and fence lines excluded. */
  columns: string[];
}

/**
 * Every complete `::: columns` … `:::` fence in `text`, in order. An unclosed
 * fence is no block (it stays text). Fences inside a ``` code block are not
 * columns, and columns do not nest: a second `::: columns` inside one is text.
 * Offsets are into `text`; lines split on LF (CR is kept in the column text).
 */
export function parseColumnBlocks(text: string): ColumnsBlock[] {
  const out: ColumnsBlock[] = [];
  const lines = text.split("\n");
  let pos = 0;
  let code: string | null = null;
  let open: { from: number; columns: string[][] } | null = null;
  for (const raw of lines) {
    const lineFrom = pos;
    pos += raw.length + 1;
    const line = raw.replace(/\r$/, "");
    if (!open) {
      const fence = FENCE_RE.exec(line);
      if (code) {
        if (fence && fence[1][0] === code[0] && fence[1].length >= code.length && line.trim() === fence[1]) code = null;
        continue;
      }
      if (fence) {
        code = fence[1];
        continue;
      }
      if (COLUMNS_OPEN_RE.test(line)) open = { from: lineFrom, columns: [[]] };
      continue;
    }
    if (COLUMNS_CLOSE_RE.test(line)) {
      out.push({ from: open.from, to: lineFrom + raw.length, columns: open.columns.map((c) => c.join("\n")) });
      open = null;
    } else if (COLUMNS_SEP_RE.test(line)) {
      open.columns.push([]);
    } else {
      open.columns[open.columns.length - 1].push(raw);
    }
  }
  return out;
}

/** One rendered column's content: a small block renderer over plain lines. */
export function renderColumnInto(target: HTMLElement, markdown: string): void {
  target.textContent = "";
  let para: string[] = [];
  let list: HTMLElement | null = null;
  const flush = () => {
    if (para.length) {
      const p = document.createElement("p");
      renderCellInto(p, para.join(" "));
      target.appendChild(p);
      para = [];
    }
  };
  const endList = () => {
    list = null;
  };
  const listOf = (tag: "ul" | "ol"): HTMLElement => {
    if (!list || list.tagName.toLowerCase() !== tag) {
      list = document.createElement(tag);
      target.appendChild(list);
    }
    return list;
  };
  for (const raw of markdown.split("\n")) {
    const line = raw.replace(/\r$/, "");
    if (line.trim() === "") {
      flush();
      endList();
      continue;
    }
    const heading = /^(#{1,6})[ \t]+(.*?)[ \t#]*$/.exec(line);
    if (heading) {
      flush();
      endList();
      const h = document.createElement("div");
      h.className = `cm-columns-h cm-columns-h${heading[1].length}`;
      renderCellInto(h, heading[2]);
      target.appendChild(h);
      continue;
    }
    const task = /^[ \t]*[-*+][ \t]+\[([ xX])\][ \t]+(.*)$/.exec(line);
    const bullet = task ? null : /^[ \t]*[-*+][ \t]+(.*)$/.exec(line);
    const numbered = task || bullet ? null : /^[ \t]*\d{1,9}[.)][ \t]+(.*)$/.exec(line);
    if (task || bullet || numbered) {
      flush();
      const li = document.createElement("li");
      if (task) {
        li.className = `cm-columns-task${task[1] === " " ? "" : " is-done"}`;
        renderCellInto(li, task[2]);
      } else {
        renderCellInto(li, (bullet ?? numbered)![1]);
      }
      listOf(numbered ? "ol" : "ul").appendChild(li);
      continue;
    }
    const quote = /^>[ \t]?(.*)$/.exec(line);
    if (quote) {
      flush();
      endList();
      const q = document.createElement("blockquote");
      renderCellInto(q, quote[1]);
      target.appendChild(q);
      continue;
    }
    endList();
    para.push(line.trim());
  }
  flush();
}

class ColumnsWidget extends WidgetType {
  constructor(readonly columns: readonly string[]) {
    super();
  }
  eq(other: ColumnsWidget) {
    return other.columns.length === this.columns.length && other.columns.every((c, i) => c === this.columns[i]);
  }
  toDOM() {
    const wrap = document.createElement("div");
    // `cm-block-inset`: block widgets are `.cm-content` children and miss the
    // `.cm-line` inset (see livePreview.ts BLOCK_INSET_CLASS).
    wrap.className = "cm-columns cm-block-inset";
    wrap.style.setProperty("--cm-columns", String(this.columns.length));
    for (const md of this.columns) {
      const col = document.createElement("div");
      col.className = "cm-columns-col";
      renderColumnInto(col, md);
      wrap.appendChild(col);
    }
    return wrap;
  }
  ignoreEvent() {
    // Let a click through: CodeMirror puts the caret on the fence's first or
    // last line, which reveals the source.
    return false;
  }
}

/** The fences in a state's document, frontmatter excluded. */
function blocksIn(state: EditorState): ColumnsBlock[] {
  const fm = state.field(frontmatterField, false) ?? null;
  const all = parseColumnBlocks(state.doc.toString());
  return fm ? all.filter((b) => b.from >= fm.to) : all;
}

interface ColumnsValue {
  deco: DecorationSet;
  blocks: ColumnsBlock[];
  /** The blocks drawn as widgets (not being edited). */
  rendered: Array<[number, number]>;
}

/** The block nodes livePreview draws as widgets of their own. */
const WIDGET_NODES = new Set(["Table", "HTMLBlock", "FencedCode"]);

/**
 * Whether a widget-drawn block node crosses the fence's first or last line:
 * a GFM table or an HTML block runs to the next blank line, so it can swallow
 * the closing `:::` (or start above `::: columns` and swallow it). Drawing the
 * fence then would overlap that node's own widget, so the fence stays text.
 */
function crossedByBlock(state: EditorState, b: ColumnsBlock): boolean {
  const tree = ensureSyntaxTree(state, b.to, 100) ?? syntaxTree(state);
  let crossed = false;
  tree.iterate({
    from: b.from,
    to: b.to,
    enter: (n) => {
      if (crossed) return false;
      if (!WIDGET_NODES.has(n.name)) return;
      if ((n.from < b.from && n.to > b.from) || (n.from < b.to && n.to > b.to)) crossed = true;
      return false;
    },
  });
  return crossed;
}

function build(state: EditorState, blocks: ColumnsBlock[]): ColumnsValue {
  const isActive = activeLineChecker(state);
  const decos: Range<Decoration>[] = [];
  const rendered: Array<[number, number]> = [];
  for (const b of blocks) {
    if (isActive(b.from, b.to)) continue;
    if (crossedByBlock(state, b)) continue;
    rendered.push([b.from, b.to]);
    decos.push(Decoration.replace({ widget: new ColumnsWidget(b.columns), block: true }).range(b.from, b.to));
  }
  return { deco: Decoration.set(decos, true), blocks, rendered };
}

function touched(blocks: ColumnsBlock[], state: EditorState): boolean {
  if (!blocks.length) return false;
  const onLine = lineSpanChecker(state);
  return blocks.some((b) => onLine(b.from, b.to));
}

export const columnsField = StateField.define<ColumnsValue>({
  create: (state) => build(state, blocksIn(state)),
  update(value, tr) {
    if (tr.docChanged) return build(tr.state, blocksIn(tr.state));
    const modeMoved = tr.startState.facet(viewMode) !== tr.state.facet(viewMode);
    const focusMoved = tr.effects.some((e) => e.is(setFocused));
    const selMoved = !tr.startState.selection.eq(tr.state.selection);
    if (!modeMoved && !focusMoved && !selMoved) return value;
    if (!modeMoved && !focusMoved && !touched(value.blocks, tr.startState) && !touched(value.blocks, tr.state)) return value;
    return build(tr.state, value.blocks);
  },
  provide: (f) => EditorView.decorations.from(f, (v) => v.deco),
});

/**
 * The ranges drawn as a columns widget right now, for the other block-widget
 * sources to stay out of. Empty when the field is not installed.
 */
export function columnsRangesFor(state: EditorState): Array<[number, number]> {
  return state.field(columnsField, false)?.rendered ?? [];
}

/** Every fence's span, drawn or being edited. */
export function columnsSpansFor(state: EditorState): Array<[number, number]> {
  return (state.field(columnsField, false)?.blocks ?? []).map((b) => [b.from, b.to] as [number, number]);
}

/** The columns extension (Live and Reading; Source shows the fence as text). */
export const columns = [columnsField];
