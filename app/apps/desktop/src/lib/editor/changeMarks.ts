// What changed since a knowledge base page was published, drawn over its
// draft (picked mockup `docs/design/kb-page/`, option A): added text is
// highlighted green, removed text is drawn struck through red where it was,
// and a small avatar closes each change with the initials of who made it.
//
// Decorations only, never text: nothing here reaches the Markdown, the Y.Text
// or a teammate. Where the marks go is decided outside (the pure
// `web/kbModel.ts changeMarks`) and pushed in with `setChangeMarks`; between
// pushes they follow edits by mapping.

import { StateEffect, StateField, type Range } from "@codemirror/state";
import { Decoration, EditorView, WidgetType, type DecorationSet } from "@codemirror/view";

export type ChangeMarkSpec =
  | { kind: "added"; from: number; to: number }
  | { kind: "removed"; at: number; text: string }
  | { kind: "who"; at: number; name: string; initials: string; color: string };

export const setChangeMarks = StateEffect.define<readonly ChangeMarkSpec[]>();

class RemovedWidget extends WidgetType {
  constructor(readonly text: string) {
    super();
  }
  eq(other: RemovedWidget) {
    return other.text === this.text;
  }
  toDOM() {
    const el = document.createElement("del");
    el.className = "cm-kb-removed";
    // Removed line breaks read as a space, so the struck text stays on its line.
    el.textContent = this.text.replace(/\s*\n\s*/g, " ");
    return el;
  }
  ignoreEvent() {
    return false;
  }
}

class WhoWidget extends WidgetType {
  constructor(
    readonly name: string,
    readonly initials: string,
    readonly color: string,
  ) {
    super();
  }
  eq(other: WhoWidget) {
    return other.name === this.name && other.initials === this.initials && other.color === this.color;
  }
  toDOM() {
    const el = document.createElement("span");
    el.className = "cm-kb-who";
    el.textContent = this.initials;
    el.title = `Changed by ${this.name}`;
    el.setAttribute("aria-label", `changed by ${this.name}`);
    el.style.background = this.color;
    return el;
  }
  ignoreEvent() {
    return false;
  }
}

const ADDED = Decoration.mark({ class: "cm-kb-added" });

function build(marks: readonly ChangeMarkSpec[], docLength: number): DecorationSet {
  const out: Range<Decoration>[] = [];
  const clamp = (n: number) => Math.max(0, Math.min(n, docLength));
  for (const m of marks) {
    if (m.kind === "added") {
      const from = clamp(m.from);
      const to = clamp(m.to);
      if (from < to) out.push(ADDED.range(from, to));
    } else if (m.kind === "removed") {
      out.push(Decoration.widget({ widget: new RemovedWidget(m.text), side: -1 }).range(clamp(m.at)));
    } else {
      out.push(Decoration.widget({ widget: new WhoWidget(m.name, m.initials, m.color), side: 1 }).range(clamp(m.at)));
    }
  }
  return Decoration.set(out, true);
}

export const changeMarksField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(value, tr) {
    let next = tr.docChanged ? value.map(tr.changes) : value;
    for (const e of tr.effects) if (e.is(setChangeMarks)) next = build(e.value, tr.state.doc.length);
    return next;
  },
  provide: (f) => EditorView.decorations.from(f),
});
