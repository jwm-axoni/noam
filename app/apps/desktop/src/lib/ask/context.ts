// Production context gathering for an Ask turn: the open note straight from
// the live editor (so unsaved typing counts), its selection, and a few related
// notes (backlinks first, then full-text hits for the question) read from disk.

import type { EditorView } from "@codemirror/view";
import { getActiveNote } from "../editor/activeView";
import * as ipc from "../ipc";
import { useStore } from "../../store";
import { AskVaultChangedError } from "./backend";
import { MAX_RELATED_NOTES, type AskContext, type ContextNote } from "./prompt";

/**
 * Which related notes to read, in priority order, without duplicates and
 * never the open note itself. Backlinks are the strongest signal of "notes
 * around this one"; search hits for the question fill the rest.
 */
export function pickRelated(
  openPath: string | null,
  backlinks: readonly { path: string }[],
  hits: readonly { path: string }[],
  max = MAX_RELATED_NOTES,
): string[] {
  const out: string[] = [];
  for (const { path } of [...backlinks, ...hits]) {
    if (out.length >= max) break;
    if (path === openPath || out.includes(path) || !/\.md$/i.test(path)) continue;
    out.push(path);
  }
  return out;
}

/**
 * The index's search ANDs every term, so a whole question rarely matches.
 * Instead the longest few words are searched one at a time and notes hit by
 * more of them rank first (`rankHits`).
 */
export function searchTermsFor(question: string, max = 3): string[] {
  const words = question
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]+/gu, " ")
    .split(/\s+/)
    .filter((w) => w.length > 4);
  return [...new Set(words)].sort((a, b) => b.length - a.length).slice(0, max);
}

/** Merge per-term hit lists: more terms matched first, then first-seen order. */
export function rankHits(lists: readonly (readonly { path: string }[])[]): { path: string }[] {
  const score = new Map<string, number>();
  for (const list of lists) for (const { path } of list) score.set(path, (score.get(path) ?? 0) + 1);
  return [...score.entries()].sort((a, b) => b[1] - a[1]).map(([path]) => ({ path }));
}

export function liveEditorNote(): { docId: string; path: string; text: string; selection: string; caret: number } | null {
  const active = getActiveNote();
  const docId = useStore.getState().openNote?.id ?? null;
  const view = (active?.editorView as EditorView | null) ?? null;
  if (!active || !view || !docId || useStore.getState().openNote?.path !== active.path) return null;
  const range = view.state.selection.main;
  return {
    docId,
    path: active.path,
    text: view.state.doc.toString(),
    selection: range.empty ? "" : view.state.sliceDoc(range.from, range.to),
    caret: range.to,
  };
}

/**
 * Everything is pinned to the vault that was open when the question was
 * asked: reads carry its epoch (Rust refuses them once another vault is open)
 * and the epoch is re-checked after every await, so one vault's note can never
 * be sent alongside another vault's related notes.
 */
export async function gatherAskContext(question: string): Promise<AskContext> {
  const epoch = useStore.getState().vault?.epoch ?? null;
  const pinned = () => {
    if ((useStore.getState().vault?.epoch ?? null) !== epoch) throw new AskVaultChangedError();
  };
  const live = liveEditorNote();
  const backlinks = useStore.getState().backlinks;
  const terms = searchTermsFor(question);
  const hits = rankHits(await Promise.all(terms.map((t) => ipc.searchNotes(t).catch(() => []))));
  pinned();
  const paths = pickRelated(live?.path ?? null, backlinks, hits);
  const related: ContextNote[] = [];
  for (const path of paths) {
    const text = await ipc.readNote(path, epoch).catch(() => null);
    pinned();
    if (text) related.push({ path, text });
  }
  return {
    note: live ? { path: live.path, text: live.text } : undefined,
    selection: live?.selection || undefined,
    related,
  };
}
