import type { PanelType } from "../layout/types";

/**
 * Where every dock panel lives in the phone shell. Nothing gets cut: the
 * `Record<PanelType, …>` type makes a new panel a compile error here until it
 * is given a home, and `mobilePanels.test.ts` pins that every home is reachable.
 *
 * Compact (iPhone, folded Duo), laid out like Obsidian's phone app:
 * - `drawer`     — a view of the slide-out side panel (top-left button).
 * - `ask-sheet`  — a segment of the sheet the Ask button opens.
 * - `note-info`  — a segment of the Note info sheet (from the ⋯ menu).
 * - `more`       — a row in the ⋯ menu; opens full screen.
 *
 * Regular (unfolded Duo):
 * - `sidebar`    — a segment of the left sidebar.
 * - `right`      — a tab of the right-hand column beside the note.
 * - `center`     — replaces the note area, like a desktop center tab.
 */
export type CompactHome = "drawer" | "ask-sheet" | "note-info" | "more";
export type RegularHome = "sidebar" | "right" | "center";

export const MOBILE_PANEL_HOMES: Record<PanelType, { compact: CompactHome; regular: RegularHome }> = {
  files: { compact: "drawer", regular: "sidebar" },
  search: { compact: "drawer", regular: "sidebar" },
  ask: { compact: "ask-sheet", regular: "right" },
  review: { compact: "ask-sheet", regular: "right" },
  properties: { compact: "note-info", regular: "right" },
  outline: { compact: "note-info", regular: "right" },
  backlinks: { compact: "note-info", regular: "right" },
  presence: { compact: "note-info", regular: "right" },
  history: { compact: "note-info", regular: "right" },
  tasks: { compact: "more", regular: "center" },
  calendar: { compact: "more", regular: "center" },
  workflows: { compact: "more", regular: "center" },
  graph: { compact: "more", regular: "center" },
};

/** The panels at one home, in a stable order (the map's declaration order). */
export function panelsAt(home: CompactHome | RegularHome, width: "compact" | "regular"): PanelType[] {
  return (Object.keys(MOBILE_PANEL_HOMES) as PanelType[]).filter(
    (type) => MOBILE_PANEL_HOMES[type][width] === home,
  );
}

/**
 * Ask the phone shell to show a panel at its home. Code outside the shell
 * (Home's "Search notes", for one) has no dock to open a panel in, so it fires
 * this instead and `MobileShell` routes it through `MOBILE_PANEL_HOMES`.
 */
export const MOBILE_OPEN_PANEL_EVENT = "noam:mobile-open-panel";

export function requestMobilePanel(type: PanelType): void {
  window.dispatchEvent(new CustomEvent<PanelType>(MOBILE_OPEN_PANEL_EVENT, { detail: type }));
}
