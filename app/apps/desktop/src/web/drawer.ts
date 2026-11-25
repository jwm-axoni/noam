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

/**
 * Arrow keys / Home / End across the tab strip (the WAI-ARIA tabs pattern),
 * wrapping at both ends. `null` for any other key.
 */
export function nextDrawerTab(current: DrawerTab, key: string): DrawerTab | null {
  const i = DRAWER_TABS.indexOf(current);
  const n = DRAWER_TABS.length;
  switch (key) {
    case "ArrowRight":
      return DRAWER_TABS[(i + 1) % n];
    case "ArrowLeft":
      return DRAWER_TABS[(i - 1 + n) % n];
    case "Home":
      return DRAWER_TABS[0];
    case "End":
      return DRAWER_TABS[n - 1];
    default:
      return null;
  }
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
