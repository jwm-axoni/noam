// Indentation guides — the faint vertical rules that show which level of a
// nested list a line belongs to.
//
// **Why this is hand-written.** The stage plan budgeted one dependency,
// `@replit/codemirror-indentation-markers`, gated on a spike. It failed the
// spike on three counts, two of them unfixable from outside the package:
//
//   1. Its gradients step in `ch` units. `ch` is the advance of "0", and our
//      editor is set in a PROPORTIONAL font (`--font-body`), where a space is
//      roughly half that — so every guide landed about twice as far right as
//      the indent it was meant to mark, i.e. inside the text. The step is baked
//      into JS-generated `background-position`/`background-size`, so no
//      stylesheet of ours could move it.
//   2. Its pseudo-element is pinned at `left: 2px` from the line's padding box,
//      which is blind to our `--editor-pad-x` prose inset (64 px and up).
//      Overridable, but only by rewriting its whole rule.
//   3. It draws at `z-index: -1`, which puts guides *behind* any line that has
//      its own background — our code-fence well and callout tint — so they
//      vanish exactly where an indent is deepest.
//
// So: no dependency, and the step is MEASURED instead of assumed. A probe span
// of real spaces is laid out once per geometry change and its width published as
// `--indent-guide-step` on the scroller, which means the guides track the font
// the moment a webfont finishes loading and stay right at any zoom.
//
// The guide itself is a `::before` on the line, inset by `--editor-pad-x` and
// filled with a repeating gradient one step wide — so a line's guides cost one
// custom property, and a wrapped line's guides run the full height of every row
// it occupies (the pseudo-element stretches `top: 0; bottom: 0`).

import { indentUnit, syntaxTree } from "@codemirror/language";
import type { SyntaxNode } from "@lezer/common";
import type { Extension } from "@codemirror/state";
import {
  Decoration,
  type DecorationSet,
  EditorView,
  ViewPlugin,
  type ViewUpdate,
  WidgetType,
} from "@codemirror/view";
import { listNumberWidth } from "./livePreview";
import { activeLineChecker, focusMoved } from "./reveal";
import { TASK_RE } from "./tasks";

/** Deepest level we draw. Past this a line is not nested, it is broken. */
const MAX_DEPTH = 12;
/** How many spaces the probe lays out. More characters, less rounding error. */
const PROBE_SPACES = 20;

/** Indent depth of a line: how many whole indent units its leading run holds. */
export function indentDepth(text: string, unitWidth: number, tabSize: number): number {
  let columns = 0;
  for (const ch of text) {
    if (ch === " ") columns += 1;
    else if (ch === "\t") columns += tabSize - (columns % tabSize);
    else break;
  }
  return Math.min(MAX_DEPTH, Math.floor(columns / unitWidth));
}

/**
 * Measures one indent unit's rendered width and publishes it as
 * `--indent-guide-step` on the scroller.
 *
 * The probe lives in `.cm-scroller`, NOT in `.cm-content`: CodeMirror's
 * DOMObserver watches the content element's subtree and would treat a foreign
 * node there as an edit to the document.
 */
const indentStepProbe = ViewPlugin.fromClass(
  class {
    view: EditorView;
    probe: HTMLSpanElement;
    last: number;
    unit: string;

    constructor(view: EditorView) {
      this.view = view;
      this.last = 0;
      this.unit = "";
      const probe = document.createElement("span");
      probe.setAttribute("aria-hidden", "true");
      probe.style.cssText =
        "position:absolute;top:0;left:-9999px;white-space:pre;visibility:hidden;pointer-events:none";
      probe.textContent = " ".repeat(PROBE_SPACES);
      view.scrollDOM.appendChild(probe);
      this.probe = probe;
      this.measure();
      // A webfont finishing its load re-sets every space, but a line whose
      // height did not change reports no geometry change — so the step stayed
      // at the fallback font's width (a quarter too wide in Radio Canada Big).
      document.fonts?.addEventListener("loadingdone", this.onFonts);
    }

    onFonts = () => this.measure();

    update(u: ViewUpdate) {
      // Geometry changes cover a font swap, a zoom and a window resize; the
      // indent unit itself can only change with a reconfigure.
      if (u.geometryChanged || u.view.state.facet(indentUnit) !== this.unit) this.measure();
    }

    measure() {
      this.unit = this.view.state.facet(indentUnit);
      const unitWidth = Math.max(1, this.unit.length);
      this.view.requestMeasure({
        read: () => {
          const spaceWidth = this.probe.getBoundingClientRect().width / PROBE_SPACES;
          const fontSize = parseFloat(getComputedStyle(this.probe).fontSize);
          return { spaceWidth, spaceEm: fontSize > 0 ? spaceWidth / fontSize : 0 };
        },
        write: ({ spaceWidth, spaceEm }) => {
          // jsdom (and a detached editor) measures zero — leave the last good
          // value rather than collapsing every guide onto the same pixel.
          if (!(spaceWidth > 0)) return;
          const step = spaceWidth * unitWidth;
          if (Math.abs(step - this.last) < 0.01) return;
          this.last = step;
          this.view.scrollDOM.style.setProperty("--indent-guide-step", `${step}px`);
          // One space, for the list guides and hanging indent, which count
          // columns rather than indent units. In `em`, so it resolves against
          // the LINE's font size: the scroller the probe sits in can be set
          // smaller than the prose (it was, on the phone, and every hanging
          // row overshot its text by a space per four).
          if (spaceEm > 0) {
            this.view.scrollDOM.style.setProperty("--indent-space", `${spaceEm.toFixed(4)}em`);
          }
        },
      });
    }

    destroy() {
      document.fonts?.removeEventListener("loadingdone", this.onFonts);
      this.probe.remove();
    }
  },
);

/** Columns a leading run occupies, tabs expanded to the next stop. */
function columnsOf(text: string, tabSize: number): number {
  let columns = 0;
  for (const ch of text) {
    if (ch === " ") columns += 1;
    else if (ch === "\t") columns += tabSize - (columns % tabSize);
    else break;
  }
  return columns;
}

/**
 * Where an item's marker sits. Not `ListItem.from`: lezer starts a nested item
 * at its parent's content column, so `    - x` under `- a` begins two spaces
 * before its dash.
 */
function markerPos(item: SyntaxNode): number {
  return item.getChild("ListMark")?.from ?? item.from;
}

class TabWidget extends WidgetType {
  constructor(readonly columns: number) {
    super();
  }
  eq(other: TabWidget) {
    return other.columns === this.columns;
  }
  toDOM() {
    const s = document.createElement("span");
    s.className = "cm-list-tab";
    s.style.width = `calc(${spaces(this.columns)})`;
    return s;
  }
}

/** `n` columns of rendered space, in CSS. */
const spaces = (n: number) => `${n} * var(--indent-space, 0.27em)`;

const BULLET_LINE = /^[-*+]( *)/;
const ORDERED_LINE = /^(\d{1,9})[.)]( *)/;

/** Where the guide for a parent item drops from: the middle of its marker. */
function guideOffset(markerText: string): string {
  return TASK_RE.test(markerText) ? "0.5em" : "var(--list-guide-offset)";
}

/**
 * How far a list line's later rows hang: the rendered width of everything
 * before its text. Mirrors what livePreview and ./tasks draw for the marker —
 * the bullet box covers `- `, a task's dash folds away and its box is 0.9em plus
 * a 0.4em margin, an ordered marker stays text in a box of known width.
 */
function markerHang(rest: string, taskRendered: boolean): string | null {
  if (TASK_RE.test(rest)) {
    if (!taskRendered) return null;
    return "1.3em + var(--indent-space, 0.27em)";
  }
  const bullet = BULLET_LINE.exec(rest);
  if (bullet) {
    const extra = Math.max(0, bullet[1].length - 1);
    return `var(--list-marker-width) + ${spaces(extra)}`;
  }
  const ordered = ORDERED_LINE.exec(rest);
  if (ordered) return `${listNumberWidth(ordered[1].length)} + ${spaces(ordered[2].length)}`;
  return null;
}

const NON_PROSE = new Set(["FencedCode", "CodeBlock", "Blockquote", "HTMLBlock", "Table"]);

function buildGuides(view: EditorView): DecorationSet {
  const decos = [];
  const { state } = view;
  const tree = syntaxTree(state);
  const unitWidth = Math.max(1, state.facet(indentUnit).length);
  const tabSize = state.tabSize;
  const active = activeLineChecker(state);
  for (const { from, to } of view.visibleRanges) {
    let pos = from;
    while (pos <= to) {
      const line = state.doc.lineAt(pos);
      pos = line.to + 1;
      const lead = line.text.length - line.text.trimStart().length;
      if (lead === line.text.length) continue; // blank

      // The list items this line sits in, innermost first — unless it sits in
      // code, a quote or a table, where the old per-unit guides still apply.
      const items = [];
      let plain = false;
      for (let n: SyntaxNode | null = tree.resolveInner(line.from + lead, 1); n; n = n.parent) {
        if (NON_PROSE.has(n.name)) plain = true;
        else if (n.name === "ListItem") items.push(n);
      }

      if (items.length === 0 || plain) {
        const depth = indentDepth(line.text, unitWidth, tabSize);
        if (depth > 0) {
          decos.push(
            Decoration.line({
              class: "cm-indent-guides",
              attributes: { style: `--indent-depth:${depth}` },
            }).range(line.from),
          );
        }
        continue;
      }

      const cols = columnsOf(line.text, tabSize);
      const own = markerPos(items[0]) === line.from + lead ? items[0] : null;
      const positions: string[] = [];
      for (const item of items) {
        const at = markerPos(item);
        if (item === own || at >= line.from) continue;
        const markerLine = state.doc.lineAt(at);
        const col = columnsOf(markerLine.text.slice(0, at - markerLine.from), tabSize);
        // A lazy continuation line starts left of its parent's marker; a guide
        // there would run through its text.
        if (col >= cols) continue;
        positions.push(
          `calc(${spaces(col)} + ${guideOffset(state.doc.sliceString(at, markerLine.to))}) 0`,
        );
      }

      const hangMarker = own
        ? markerHang(line.text.slice(lead), !active(line.from, line.to))
        : "0px";
      const style: string[] = [];
      const classes: string[] = [];
      if (positions.length) {
        classes.push("cm-list-guides");
        style.push(
          `--guide-img:${positions.map(() => "linear-gradient(var(--indent-guide), var(--indent-guide))").join(",")}`,
          `--guide-pos:${positions.join(",")}`,
        );
      }
      if (hangMarker !== null && (own || cols > 0)) {
        classes.push("cm-hang");
        style.push(`--hang:calc(${spaces(cols)} + ${hangMarker})`);
        // A tab's width depends on where the tab stops fall, and a negative
        // text-indent moves them; a box of the tab's own columns does not move.
        let col = 0;
        for (let i = 0; i < lead; i++) {
          const ch = line.text[i];
          const width = ch === "\t" ? tabSize - (col % tabSize) : 1;
          if (ch === "\t") {
            decos.push(
              Decoration.replace({ widget: new TabWidget(width) }).range(line.from + i, line.from + i + 1),
            );
          }
          col += width;
        }
      }
      if (classes.length) {
        decos.push(
          Decoration.line({
            class: classes.join(" "),
            attributes: { style: style.join(";") },
          }).range(line.from),
        );
      }
    }
  }
  return Decoration.set(decos, true);
}

const indentGuidePlugin = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    constructor(view: EditorView) {
      this.decorations = buildGuides(view);
    }
    update(u: ViewUpdate) {
      // Selection and focus too: a task line on the active line shows its raw
      // `- [ ]`, so its hanging indent comes off while it is being edited.
      if (u.docChanged || u.viewportChanged || u.selectionSet || focusMoved(u)) {
        this.decorations = buildGuides(u.view);
      }
    }
  },
  { decorations: (v) => v.decorations },
);

export const indentGuides: Extension[] = [indentStepProbe, indentGuidePlugin];
