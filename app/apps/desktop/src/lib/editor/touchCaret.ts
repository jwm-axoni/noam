import { EditorSelection, type Extension } from "@codemirror/state";
import { EditorView, ViewPlugin, type ViewUpdate } from "@codemirror/view";

/** How long a tap may wait for the focus it caused. */
const PENDING_TTL_MS = 1000;

/**
 * The first tap into a blurred note puts the caret where the finger landed.
 *
 * Live preview draws a blurred note fully rendered and unfolds markers the
 * moment it gains focus, so on iOS the DOM caret WebKit placed for the tap is
 * inside nodes that are replaced a frame later, and CodeMirror fell back to
 * the start of the note: typing went to position 0. The doc position under
 * the finger is read before focus (from the layout the user actually saw)
 * and applied once focus has landed. Taps on an already-focused editor are
 * CodeMirror's own business.
 */
const touchCaretPlugin = ViewPlugin.fromClass(
  class {
    pending: number | null = null;
    pendingAt = 0;
    /** A caret set by script (see `holdCaret`) and how long to defend it. */
    held: number | null = null;
    heldUntil = 0;
    constructor(readonly view: EditorView) {}
    update(u: ViewUpdate) {
      this.defendHeld(u);
      if (this.pending == null) return;
      // An edit between the tap and the focus moves the text under it.
      if (u.docChanged) this.pending = u.changes.mapPos(this.pending, 1);
      if (!u.focusChanged || !u.view.hasFocus) return;
      const stale = Date.now() - this.pendingAt > PENDING_TTL_MS;
      const pos = Math.min(this.pending, u.state.doc.length);
      this.pending = null;
      // Focus that arrives long after the tap came from somewhere else (a
      // Tab out of the Properties panel, a programmatic focus), not the tap.
      if (stale) return;
      // After WebKit's selectionchange for the tap has reached CodeMirror,
      // which would otherwise overwrite this with the (wrong) DOM selection.
      setTimeout(() => {
        if (!this.view.hasFocus) return;
        this.view.dispatch({ selection: EditorSelection.cursor(pos), userEvent: "select.pointer" });
      }, 30);
    }
    defendHeld(u: ViewUpdate) {
      if (this.held == null) return;
      if (Date.now() > this.heldUntil) {
        this.held = null;
        return;
      }
      if (u.docChanged) {
        // Typing moves the caret on, and the defended position with it.
        this.held = u.state.selection.main.head;
        return;
      }
      if (!u.selectionSet || u.state.selection.main.head === this.held) return;
      // A selection read back from the DOM ("select", not a tap or a key):
      // WebKit's late answer to the focus, pointing at a stale position.
      if (!u.transactions.some((tr) => tr.isUserEvent("select") && !tr.isUserEvent("select.pointer"))) return;
      const pos = Math.min(this.held, u.state.doc.length);
      queueMicrotask(() => this.view.dispatch({ selection: EditorSelection.cursor(pos) }));
    }
  },
  {
    eventHandlers: {
      pointerdown(e: PointerEvent, view: EditorView) {
        if (e.pointerType !== "touch" || view.hasFocus) return false;
        // Only a tap on the text itself. The note header (title, Properties,
        // "Add property") and other widgets are React controls inside the
        // editor's DOM: a tap there is not a caret placement, and replaying
        // it later dropped the caret INSIDE a just-added frontmatter block,
        // which flipped the Properties panel to raw YAML mid-edit.
        const target = e.target as Element | null;
        if (
          !target?.closest?.(".cm-content") ||
          target.closest("input, textarea, button, select, [contenteditable='false']")
        ) {
          this.pending = null;
          return false;
        }
        this.pending = view.posAtCoords({ x: e.clientX, y: e.clientY });
        this.pendingAt = Date.now();
        return false;
      },
    },
  },
);

export const touchCaret: Extension = touchCaretPlugin;

/**
 * Put the caret at `pos`, focus, and keep WebKit from moving it back for a
 * moment. On iOS a script focus is answered by a selection read back from the
 * DOM a little later, which put the caret back at a stale spot after the
 * first typed letter ("Appended" came out "ppended.A").
 */
export function holdCaret(view: EditorView, pos: number, ms = 800): void {
  view.dispatch({ selection: EditorSelection.cursor(pos), scrollIntoView: true });
  view.focus();
  const plugin = view.plugin(touchCaretPlugin);
  if (!plugin) return;
  plugin.held = pos;
  plugin.heldUntil = Date.now() + ms;
}
