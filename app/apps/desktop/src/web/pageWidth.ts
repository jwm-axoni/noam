// The web note's page width (picked option A: one ↔ button in the top bar,
// plus "Page width" under Your settings › Appearance; mockups and the parity
// list in docs/design/page-width/). One personal, device-local setting that
// every page follows, like the theme. Normal is the 660 px reading column;
// Full lets the text use the pane (the editor caps it at 88% of the pane, so a
// margin always stays, see `--editor-pad-x` in styles/tokens.css).

import { useSyncExternalStore } from "react";

export type PageWidth = "normal" | "full";

export const PAGE_WIDTH_KEY = "noam.web.pageWidth";

/** The normal column, as `--editor-measure`. */
export const NORMAL_MEASURE = "660px";

/** What `--editor-measure` the note column gets for a width. */
export function pageWidthMeasure(width: PageWidth): string {
  return width === "full" ? "100%" : NORMAL_MEASURE;
}

/** A stored value read back: anything but "full" is the default, normal. */
export function parsePageWidth(raw: string | null | undefined): PageWidth {
  return raw === "full" ? "full" : "normal";
}

export function togglePageWidth(width: PageWidth): PageWidth {
  return width === "full" ? "normal" : "full";
}

/** The top bar button's label and tooltip: what a click will do. */
export function pageWidthButtonLabel(width: PageWidth): string {
  return width === "full" ? "Use normal width" : "Use full width";
}

export const PAGE_WIDTH_CHOICES: readonly { width: PageWidth; label: string; hint: string }[] = [
  { width: "normal", label: "Normal", hint: "A centred column that's easy to read" },
  { width: "full", label: "Full width", hint: "Text uses the whole page" },
];

// ---- The live setting --------------------------------------------------------

const listeners = new Set<() => void>();
let current: PageWidth | null = null;

function read(): PageWidth {
  try {
    return parsePageWidth(localStorage.getItem(PAGE_WIDTH_KEY));
  } catch {
    // Storage can be denied (a private window, blocked site data).
    return "normal";
  }
}

export function getPageWidth(): PageWidth {
  if (current === null) current = read();
  return current;
}

/** Set the width for every page on this device. The choice holds for this tab
 *  even when storage refuses it. */
export function setPageWidth(width: PageWidth): void {
  current = width;
  try {
    localStorage.setItem(PAGE_WIDTH_KEY, width);
  } catch {
    // Kept in memory for this tab only.
  }
  for (const l of listeners) l();
}

/** Another tab's change follows here too: one window listener for every
 *  subscriber, attached while there is at least one. */
function onStorage(e: StorageEvent): void {
  if (e.key !== null && e.key !== PAGE_WIDTH_KEY) return;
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

export function usePageWidth(): PageWidth {
  return useSyncExternalStore(subscribe, getPageWidth, getPageWidth);
}
