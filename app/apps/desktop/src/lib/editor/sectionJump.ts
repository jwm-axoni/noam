// "Open this page at the section the answer used" (#204, picked option B).
// An Ask surface asks for a jump (`requestSectionJump`) and opens the page;
// every editor of that page (the live one, the reading view, a knowledge base
// page's Published side) carries `sectionJump(docId)`, which finds the
// section in ITS text (`./sectionTarget`), scrolls to it and lights the
// passage once. A page that is still loading is tried again as its text
// arrives, for `JUMP_WAIT_MS`; a section that is gone leaves the page at its
// top, with no error.
//
// Decorations and a scroll only: nothing here reaches the Markdown, the
// Y.Text, the selection or a teammate's view.

import { StateEffect, StateField, type Range } from "@codemirror/state";
import { Decoration, EditorView, ViewPlugin, type DecorationSet, type ViewUpdate } from "@codemirror/view";
import { locateSection, type SectionTarget } from "./sectionTarget";

/** How long after the click a page may still land on its section (its text loading, a view rebuilt). */
export const JUMP_WAIT_MS = 8000;
/** A view built this long after the jump first landed (the page opened again later) does not jump again. */
export const RELAND_MS = 1500;
/**
 * For this long after landing, the section is scrolled to again as the page
 * settles (images, tables and widgets taking their real height), until the
 * reader scrolls, types or touches the page themselves.
 */
export const SETTLE_MS = 1200;
/** How long the passage stays lit (the CSS fades it over the same time). */
export const JUMP_LIT_MS = 2200;

interface PendingJump {
  id: number;
  docId: string;
  target: SectionTarget;
  at: number;
  /** When a view of the page first landed it. */
  landedAt: number | null;
}

let pending: PendingJump | null = null;
let seq = 0;
const listeners = new Set<() => void>();

/** Ask the editor of `docId` (open now, or about to open) to show `target`. The newest request wins. */
export function requestSectionJump(docId: string, target: SectionTarget): void {
  pending = { id: ++seq, docId, target, at: Date.now(), landedAt: null };
  for (const l of listeners) l();
}

/** The reader moving the page themselves ends the settling. */
const SETTLE_STOPS = ["wheel", "touchmove", "keydown", "pointerdown"] as const;

const setLit = StateEffect.define<{ from: number; to: number } | null>();

const litField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(deco, tr) {
    let out = deco.map(tr.changes);
    for (const e of tr.effects) {
      if (!e.is(setLit)) continue;
      if (!e.value) {
        out = Decoration.none;
        continue;
      }
      const doc = tr.state.doc;
      const from = Math.max(0, Math.min(e.value.from, doc.length));
      const to = Math.max(from, Math.min(e.value.to, doc.length));
      const first = doc.lineAt(from).number;
      const last = doc.lineAt(to).number;
      const ranges: Range<Decoration>[] = [];
      for (let n = first; n <= last; n++) ranges.push(Decoration.line({ class: "cm-ask-jump" }).range(doc.line(n).from));
      out = Decoration.set(ranges);
    }
    return out;
  },
  provide: (f) => EditorView.decorations.from(f),
});

/** The jump for the editor of `docId`. */
export function sectionJump(docId: string) {
  const plugin = ViewPlugin.fromClass(
    class {
      /** The request this view already landed (each view lands each request once). */
      done = 0;
      tick: ReturnType<typeof setTimeout> | null = null;
      unlight: ReturnType<typeof setTimeout> | null = null;
      settle: ReturnType<typeof setInterval> | null = null;
      /** Where the section is, mapped through edits while the page settles. */
      at: number | null = null;
      stopSettle = () => {
        if (this.settle) clearInterval(this.settle);
        this.settle = null;
        this.at = null;
        for (const ev of SETTLE_STOPS) window.removeEventListener(ev, this.stopSettle, true);
      };
      unsubscribe: () => void;
      constructor(readonly view: EditorView) {
        const listener = () => this.later();
        listeners.add(listener);
        this.unsubscribe = () => listeners.delete(listener);
        this.later();
      }
      update(u: ViewUpdate) {
        if (u.docChanged && this.at !== null) this.at = u.changes.mapPos(this.at);
        if (u.docChanged) this.later();
      }
      /** Never from inside an update: on the next tick, while this view is alive. */
      later() {
        if (this.tick) return;
        this.tick = setTimeout(() => {
          this.tick = null;
          this.land();
        }, 0);
      }
      land() {
        const j = pending;
        const now = Date.now();
        if (!j || j.docId !== docId || j.id === this.done || now - j.at > JUMP_WAIT_MS) return;
        if (j.landedAt !== null && now - j.landedAt > RELAND_MS) return;
        const spot = locateSection(this.view.state.doc.toString(), j.target);
        if (!spot) return;
        this.done = j.id;
        j.landedAt ??= now;
        this.view.dispatch({
          effects: [EditorView.scrollIntoView(spot.scrollTo, { y: "start", yMargin: 24 }), setLit.of(spot.lit)],
        });
        if (this.unlight) clearTimeout(this.unlight);
        this.unlight = spot.lit ? setTimeout(() => this.view.dispatch({ effects: setLit.of(null) }), JUMP_LIT_MS) : null;
        this.stopSettle();
        this.at = spot.scrollTo;
        for (const ev of SETTLE_STOPS) window.addEventListener(ev, this.stopSettle, true);
        const until = now + SETTLE_MS;
        this.settle = setInterval(() => {
          if (this.at === null || Date.now() > until) return this.stopSettle();
          this.view.dispatch({ effects: EditorView.scrollIntoView(this.at, { y: "start", yMargin: 24 }) });
        }, 150);
      }
      destroy() {
        this.stopSettle();
        this.unsubscribe();
        if (this.tick) clearTimeout(this.tick);
        if (this.unlight) clearTimeout(this.unlight);
      }
    },
  );
  return [litField, plugin];
}
