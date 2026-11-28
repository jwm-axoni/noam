// The open note's editor, for the Properties side panel: the panel edits the
// page's properties as ordinary transactions on this view, exactly as the row
// under the title does. `LiveNote` publishes the view it mounts (bound or
// reading) and bumps the revision when the properties block or the view's
// editability changes, so the panel re-reads without re-rendering per keystroke.

import type { EditorView } from "@codemirror/view";

export interface PropertiesHandleSnapshot {
  view: EditorView | null;
  revision: number;
}

let snapshot: PropertiesHandleSnapshot = { view: null, revision: 0 };
const listeners = new Set<() => void>();

function emit(view: EditorView | null): void {
  snapshot = { view, revision: snapshot.revision + 1 };
  for (const listener of listeners) listener();
}

export function setPropertiesView(view: EditorView | null): void {
  emit(view);
}

/** Drop the published view, but only if it is still this one (an older view's cleanup must not clear a newer one). */
export function clearPropertiesView(view: EditorView): void {
  if (snapshot.view === view) emit(null);
}

export function notifyPropertiesChanged(view: EditorView): void {
  if (snapshot.view === view) emit(view);
}

export function subscribePropertiesHandle(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function getPropertiesHandleSnapshot(): PropertiesHandleSnapshot {
  return snapshot;
}
