// Hiding the page list (picked option A "Edge tab", mockups + parity list in
// docs/design/list-collapse/): hovering the seam on the middle list's right edge shows a
// small round tab (ListEdge.tsx); a click, or Ctrl/⌘ + Shift + \, tucks the list away
// beside an open page so the page has the room, and the same seam's tab brings it back.
// The list stays chosen (its sidebar row stays marked); only the column goes.
// One personal, device-local choice, like the sidebar's slim bar and the page width.
// Below 700 px nothing changes: the list already takes the whole screen there.

import { useSyncExternalStore } from "react";

export const LIST_FOLD_KEY = "noam.web.list.folded";

/** A stored value read back: only "1" is hidden. */
export function parseListFold(raw: string | null | undefined): boolean {
  return raw === "1";
}

/**
 * Is the list hidden now? Only beside an open page (with nothing open there is nothing
 * to make room for) and never at phone width.
 */
export function listFoldApplies(at: { folded: boolean; phone: boolean; list: boolean; note: boolean }): boolean {
  return at.folded && at.list && at.note && !at.phone;
}

/** Ctrl/⌘ + Shift + \ with no Alt. `code` covers Shift turning the key into "|" and other layouts. */
export function isListFoldShortcut(e: {
  key: string;
  code?: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
}): boolean {
  return (e.key === "\\" || e.key === "|" || e.code === "Backslash") && (e.metaKey || e.ctrlKey) && e.shiftKey && !e.altKey;
}

/** The hint beside a name: ⌘⇧\ on Apple platforms, Ctrl Shift \ elsewhere. */
export function listFoldShortcutLabel(platform: string): string {
  return /mac|iphone|ipad/i.test(platform) ? "⌘⇧\\" : "Ctrl Shift \\";
}

/** The hide tab's name. */
export const HIDE_LIST_LABEL = "Hide list";

/** The show tab's name: what a click brings back ("Show Guides"). */
export function showListLabel(title: string): string {
  return `Show ${title}`;
}

// ---- The live setting --------------------------------------------------------

const listeners = new Set<() => void>();
let current: boolean | null = null;

function read(): boolean {
  try {
    return parseListFold(localStorage.getItem(LIST_FOLD_KEY));
  } catch {
    // Storage can be denied (a private window, blocked site data).
    return false;
  }
}

export function getListFold(): boolean {
  if (current === null) current = read();
  return current;
}

/** Hide or show the list on this device. The choice holds for this tab even when storage refuses it. */
export function setListFold(folded: boolean): void {
  if (folded === getListFold()) return;
  current = folded;
  try {
    if (folded) localStorage.setItem(LIST_FOLD_KEY, "1");
    else localStorage.removeItem(LIST_FOLD_KEY);
  } catch {
    // Kept in memory for this tab only.
  }
  for (const l of listeners) l();
}

/** Another tab's change follows here too. */
function onStorage(e: StorageEvent): void {
  if (e.key !== null && e.key !== LIST_FOLD_KEY) return;
  const next = read();
  if (next === current) return;
  current = next;
  for (const l of listeners) l();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (listeners.size === 1 && typeof window !== "undefined") window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && typeof window !== "undefined") window.removeEventListener("storage", onStorage);
  };
}

export function useListFold(): boolean {
  return useSyncExternalStore(subscribe, getListFold, getListFold);
}
