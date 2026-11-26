// Read tracking for the open note (server `POST /api/notes/:id/reads`), behind
// the Ask card's "What changed since I last read it" and its "N edits".
//
// A view is recorded once the note has stayed open AND visible for
// READ_DEBOUNCE_MS (so flicking through notes, or a note loaded in a
// background tab, does not count as reading it) and again when the reader
// leaves it: another note, closing the tab, or the tab going to the
// background. Coming back to a background tab is a new open, which the server
// treats as a new visit only after its visit gap. Only the newest answer for
// the open note is kept. Failures are silent: the count is then unknown and
// not drawn.
//
// The server freezes "since I last read it" on the first open of a visit, so
// the changes action must not ask before that open has landed: `flush()`
// sends a pending open at once and resolves when it is answered (or failed),
// and the card awaits it before asking.
//
// The timing lives in the pure, clock-injected `createNoteReadTracker` so it
// runs under vitest in Node; `useNoteReads` only wires it to the DOM.

import { useEffect, useRef, useState } from "react";
import type { ApiClient } from "../lib/api";
import type { NoteReadState } from "../lib/askTypes";

export const READ_DEBOUNCE_MS = 1500;

export interface NoteReadTrackerDeps {
  record(phase: "open" | "leave"): Promise<NoteReadState>;
  onRead(read: NoteReadState): void;
  isHidden(): boolean;
  setTimer(fn: () => void, ms: number): unknown;
  clearTimer(handle: unknown): void;
}

export interface NoteReadTracker {
  /** The note is showing: schedule an open unless the tab is hidden. */
  start(): void;
  /** The tab's visibility changed. */
  visibility(hidden: boolean): void;
  /** The reader left (pagehide, another note): record a leave if an open was sent. */
  leave(): void;
  /** Send a pending open now; resolves once the newest open is answered or failed. */
  flush(): Promise<void>;
  dispose(): void;
}

export function createNoteReadTracker(deps: NoteReadTrackerDeps): NoteReadTracker {
  let timer: unknown = null;
  let opened = false;
  let alive = true;
  let inflight: Promise<void> = Promise.resolve();

  const sendOpen = () => {
    opened = true;
    inflight = deps.record("open").then(
      (read) => {
        if (alive) deps.onRead(read);
      },
      () => {},
    );
  };
  const cancelTimer = () => {
    if (timer !== null) {
      deps.clearTimer(timer);
      timer = null;
    }
  };
  const schedule = () => {
    if (!alive || deps.isHidden()) return;
    cancelTimer();
    timer = deps.setTimer(() => {
      timer = null;
      sendOpen();
    }, READ_DEBOUNCE_MS);
  };
  const leave = () => {
    cancelTimer();
    if (!opened) return;
    opened = false;
    void deps.record("leave").catch(() => {});
  };
  return {
    start: schedule,
    visibility: (hidden) => (hidden ? leave() : schedule()),
    leave,
    flush() {
      if (alive && timer !== null) {
        cancelTimer();
        sendOpen();
      }
      return inflight;
    },
    dispose() {
      alive = false;
      leave();
    },
  };
}

export interface NoteReads {
  /** The newest answer for the open note, or null while unknown. */
  read: NoteReadState | null;
  /** See {@link NoteReadTracker.flush}; resolves at once with no note open. */
  flush(): Promise<void>;
}

export function useNoteReads(api: ApiClient, docId: string | null): NoteReads {
  const [state, setState] = useState<{ docId: string; read: NoteReadState } | null>(null);
  const tracker = useRef<NoteReadTracker | null>(null);
  useEffect(() => {
    if (!docId) return;
    const t = createNoteReadTracker({
      record: (phase) => api.recordNoteRead(docId, phase, phase === "leave" ? { keepalive: true } : {}),
      onRead: (read) => setState({ docId, read }),
      isHidden: () => document.visibilityState === "hidden",
      setTimer: (fn, ms) => window.setTimeout(fn, ms),
      clearTimer: (h) => window.clearTimeout(h as number),
    });
    tracker.current = t;
    const onVisibility = () => t.visibility(document.visibilityState === "hidden");
    const onPageHide = () => t.leave();
    t.start();
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pagehide", onPageHide);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pagehide", onPageHide);
      if (tracker.current === t) tracker.current = null;
      t.dispose();
    };
  }, [api, docId]);
  const flush = useRef(() => tracker.current?.flush() ?? Promise.resolve()).current;
  return { read: state && state.docId === docId ? state.read : null, flush };
}
