// Ask on a selection, in the editor (web, picked option B2): the box under
// the selected text and the tracked changes an answer proposes.
//
// Everything here is DECORATION ONLY, never text: the selection being asked
// about is drawn as a mark, a proposed change as a struck-through mark over
// what it removes plus an inline widget of what it adds, and the box itself is
// a block widget after the line, hosting whatever the page renders into its
// `host` element (React, through a portal). Nothing can reach the Markdown,
// the Y.Text or a teammate until Keep dispatches an ordinary transaction
// through the note's edit handle.
//
// While a change is pending every range follows edits by mapping. An edit
// that touches a tracked range drops the drawing (`touched`): mapped spans
// over changed text would be wrong, so the box says so instead. Any edit at
// all sets `changed`, which is why Keep then refuses (the revision moved).

import { StateEffect, StateField, type EditorState, type Extension, type Range } from "@codemirror/state";
import { Decoration, EditorView, WidgetType, type DecorationSet } from "@codemirror/view";

export interface AskTrackedRange {
  from: number;
  to: number;
  insert: string;
}

export interface AskBoxState {
  id: number;
  /** The selection asked about (mapped through edits). */
  from: number;
  to: number;
  /** The element the page renders the box into. */
  host: HTMLElement;
  /** Proposed changes drawn in the page, or null. */
  tracked: readonly AskTrackedRange[] | null;
  /** An edit touched a tracked range since it was drawn: the drawing is dropped. */
  touched: boolean;
  /** The doc changed since the box opened (or since the last draw). */
  changed: boolean;
  decorations: DecorationSet;
}

export const openAskBox = StateEffect.define<{ id: number; from: number; to: number; host: HTMLElement }>();
export const setAskTracked = StateEffect.define<{ id: number; tracked: readonly AskTrackedRange[] | null }>();
export const closeAskBox = StateEffect.define<{ id: number }>();

class AskInsertWidget extends WidgetType {
  constructor(readonly text: string) {
    super();
  }
  eq(other: AskInsertWidget): boolean {
    return other.text === this.text;
  }
  toDOM(): HTMLElement {
    const el = document.createElement("ins");
    el.className = "cm-ask-ins";
    el.textContent = this.text;
    return el;
  }
}

/** The box: the same host element every time, so what the page rendered into it survives a redraw. */
class AskBoxWidget extends WidgetType {
  constructor(readonly host: HTMLElement) {
    super();
  }
  eq(other: AskBoxWidget): boolean {
    return other.host === this.host;
  }
  toDOM(): HTMLElement {
    return this.host;
  }
  // The box's own controls (chips, the input, Keep…) are not the editor's events.
  ignoreEvent(): boolean {
    return true;
  }
  get estimatedHeight(): number {
    return this.host.offsetHeight || 96;
  }
  // The host is reused across redraws: never let CodeMirror tear down its content.
  destroy(): void {}
}

function build(s: Omit<AskBoxState, "decorations">, state: EditorState): DecorationSet {
  const len = state.doc.length;
  const clamp = (n: number) => Math.max(0, Math.min(n, len));
  const out: Range<Decoration>[] = [];
  let end = clamp(s.to);
  if (s.tracked && !s.touched) {
    for (const r of s.tracked) {
      const from = clamp(r.from);
      const to = clamp(r.to);
      if (to > from) out.push(Decoration.mark({ class: "cm-ask-del", attributes: { "aria-label": "Suggested removal" } }).range(from, to));
      if (r.insert) out.push(Decoration.widget({ widget: new AskInsertWidget(r.insert), side: 1 }).range(to));
      end = Math.max(end, to);
    }
  } else {
    const from = clamp(s.from);
    if (end > from) out.push(Decoration.mark({ class: "cm-ask-sel" }).range(from, end));
  }
  const line = state.doc.lineAt(end);
  out.push(Decoration.widget({ widget: new AskBoxWidget(s.host), block: true, side: 1 }).range(line.to));
  return Decoration.set(out, true);
}

export const askBoxField = StateField.define<AskBoxState | null>({
  create: () => null,
  update(value, tr) {
    let next = value;
    if (next && tr.docChanged) {
      const changes = tr.changes;
      const touched =
        next.touched || (!!next.tracked && next.tracked.some((r) => changes.touchesRange(r.from, r.to) !== false));
      const from = changes.mapPos(next.from, 1);
      const to = Math.max(from, changes.mapPos(next.to, -1));
      const tracked = next.tracked
        ? next.tracked.map((r) => {
            const f = changes.mapPos(r.from, 1);
            return { from: f, to: Math.max(f, changes.mapPos(r.to, -1)), insert: r.insert };
          })
        : null;
      const base = { ...next, from, to, tracked, touched, changed: true };
      next = { ...base, decorations: build(base, tr.state) };
    }
    for (const e of tr.effects) {
      if (e.is(openAskBox)) {
        const base = { ...e.value, tracked: null, touched: false, changed: false };
        next = { ...base, decorations: build(base, tr.state) };
      } else if (e.is(setAskTracked) && next && next.id === e.value.id) {
        const base = { ...next, tracked: e.value.tracked, touched: false, changed: false };
        next = { ...base, decorations: build(base, tr.state) };
      } else if (e.is(closeAskBox) && next && next.id === e.value.id) {
        next = null;
      }
    }
    return next;
  },
  provide: (f) => EditorView.decorations.from(f, (v) => v?.decorations ?? Decoration.none),
});

/** The box's state in this view, or null. */
export function askBox(state: EditorState): AskBoxState | null {
  return state.field(askBoxField, false) ?? null;
}

export function selectionAskExtension(): Extension {
  return askBoxField;
}
