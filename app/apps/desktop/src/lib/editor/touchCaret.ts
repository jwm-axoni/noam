import { EditorSelection, type Extension } from "@codemirror/state";
import { EditorView, ViewPlugin, type ViewUpdate } from "@codemirror/view";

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
export const touchCaret: Extension = ViewPlugin.fromClass(
  class {
    pending: number | null = null;
    constructor(readonly view: EditorView) {}
    update(u: ViewUpdate) {
      if (this.pending == null || !u.focusChanged || !u.view.hasFocus) return;
      const pos = Math.min(this.pending, u.state.doc.length);
      this.pending = null;
      // After WebKit's selectionchange for the tap has reached CodeMirror,
      // which would otherwise overwrite this with the (wrong) DOM selection.
      setTimeout(() => {
        if (!this.view.hasFocus) return;
        this.view.dispatch({ selection: EditorSelection.cursor(pos), userEvent: "select.pointer" });
      }, 30);
    }
  },
  {
    eventHandlers: {
      pointerdown(e: PointerEvent, view: EditorView) {
        if (e.pointerType !== "touch" || view.hasFocus) return false;
        this.pending = view.posAtCoords({ x: e.clientX, y: e.clientY });
        return false;
      },
    },
  },
);
