// Read tracking for the open note (server `POST /api/notes/:id/reads`), behind
// the Ask card's "What changed since I last read it" and its "N edits".
//
// A view is recorded once the note has stayed open for READ_DEBOUNCE_MS (so
// flicking through notes does not count as reading them) and again when the
// reader leaves it: another note, closing the tab, or the tab going to the
// background. Coming back to a background tab is a new open, which the server
// treats as a new visit only after its visit gap. Only the newest answer for
// the open note is kept. Failures are silent: the count is then unknown and
// not drawn.

import { useEffect, useState } from "react";
import type { ApiClient } from "../lib/api";
import type { NoteReadState } from "../lib/askTypes";

export const READ_DEBOUNCE_MS = 1500;

export function useNoteReads(api: ApiClient, docId: string | null): NoteReadState | null {
  const [state, setState] = useState<{ docId: string; read: NoteReadState } | null>(null);
  useEffect(() => {
    if (!docId) return;
    let opened = false;
    let alive = true;
    let timer: number | null = null;
    const open = () => {
      if (timer !== null) window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        timer = null;
        opened = true;
        api.recordNoteRead(docId, "open").then(
          (read) => alive && setState({ docId, read }),
          () => {},
        );
      }, READ_DEBOUNCE_MS);
    };
    const leave = () => {
      if (timer !== null) {
        window.clearTimeout(timer);
        timer = null;
      }
      if (!opened) return;
      opened = false;
      void api.recordNoteRead(docId, "leave", { keepalive: true }).catch(() => {});
    };
    const onVisibility = () => (document.visibilityState === "hidden" ? leave() : open());
    open();
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pagehide", leave);
    return () => {
      alive = false;
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pagehide", leave);
      leave();
    };
  }, [api, docId]);
  return state && state.docId === docId ? state.read : null;
}
