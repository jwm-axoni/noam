// The browser build's note drawer (W5b, Option B): one right-side drawer,
// opened from the icons beside the note title, with three tabs. Pure state so
// the open/close rules are testable without a DOM.

export type DrawerTab = "history" | "access" | "people";

export const DRAWER_TABS: readonly DrawerTab[] = ["history", "access", "people"];

export const DRAWER_TAB_LABEL: Record<DrawerTab, string> = {
  history: "History",
  access: "Access",
  people: "People",
};

/** At most one drawer, on one tab. `null` = closed. */
export type DrawerState = DrawerTab | null;

export type DrawerAction =
  /** A header icon: opens the drawer on that tab, or closes it if that tab is already showing. */
  | { type: "toggle"; tab: DrawerTab }
  /** A tab inside the open drawer. */
  | { type: "select"; tab: DrawerTab }
  /** The close button, Esc, or a note/vault change that leaves no note to describe. */
  | { type: "close" };

export function drawerReducer(state: DrawerState, action: DrawerAction): DrawerState {
  switch (action.type) {
    case "toggle":
      return state === action.tab ? null : action.tab;
    case "select":
      return state === null ? null : action.tab;
    case "close":
      return null;
  }
}

/** History describes one note; Access and People (and the footer) work without one. */
export function drawerTabNeedsNote(tab: DrawerTab): boolean {
  return tab === "history";
}

/** The tabs that can be chosen: all of them with a note open, else those that don't need one. */
export function enabledDrawerTabs(hasNote: boolean): readonly DrawerTab[] {
  return hasNote ? DRAWER_TABS : DRAWER_TABS.filter((t) => !drawerTabNeedsNote(t));
}

/**
 * Arrow keys / Home / End across a row of `count` items (the WAI-ARIA tabs and
 * toolbar patterns), wrapping at both ends. `null` for any other key.
 */
export function nextRovingIndex(current: number, count: number, key: string): number | null {
  if (count <= 0) return null;
  switch (key) {
    case "ArrowRight":
      return (current + 1) % count;
    case "ArrowLeft":
      return (current - 1 + count) % count;
    case "Home":
      return 0;
    case "End":
      return count - 1;
    default:
      return null;
  }
}

/**
 * The drawer's tab strip: arrow keys / Home / End over the enabled tabs only
 * (a disabled tab is skipped, as it can't take focus). `null` for any other key.
 */
export function nextDrawerTab(
  current: DrawerTab,
  key: string,
  enabled: readonly DrawerTab[] = DRAWER_TABS,
): DrawerTab | null {
  const i = enabled.indexOf(current);
  const next = nextRovingIndex(i < 0 ? 0 : i, enabled.length, key);
  return next === null ? null : enabled[next];
}

/**
 * A focus trap for the full-screen (phone-width) drawer: where Tab should go
 * instead of leaving it. `focused` is the index of the focused element among
 * the drawer's `count` focusable ones (-1 when focus is outside it). `null`
 * means let the browser move focus as usual.
 */
export function trapTabTarget(focused: number, count: number, shift: boolean): number | null {
  if (count === 0) return null;
  if (focused < 0) return shift ? count - 1 : 0;
  if (shift && focused === 0) return count - 1;

  if (!shift && focused === count - 1) return 0;
  return null;
}

/**
 * Should this Esc close the drawer? Not when something inside it already
 * handled the key (a menu, a confirm dialog), and not from inside the editor,
 * where Esc means something to CodeMirror.
 */
export function escClosesDrawer(input: {
  key: string;
  defaultPrevented: boolean;
  inEditor: boolean;
  drawerOpen: boolean;
}): boolean {
  return input.key === "Escape" && input.drawerOpen && !input.defaultPrevented && !input.inEditor;
}

/** Owners and admins manage access and invitations; members see their own reach. */
export function canManageVault(role: string | null | undefined): boolean {
  return role === "owner" || role === "admin";
}
