// The browser build's note drawer: an icon rail on the right edge (History,
// Access, People, Ask, Properties, Page info, Activity, Comments) and one slim panel beside it for the tool that is open.
// Pure state so the open/close rules are testable without a DOM.

export type DrawerTab = "history" | "access" | "people" | "ask" | "properties" | "info" | "activity" | "comments";

export const DRAWER_TABS: readonly DrawerTab[] = ["history", "access", "people", "ask", "properties", "info", "activity", "comments"];

export const DRAWER_TAB_LABEL: Record<DrawerTab, string> = {
  history: "History",
  access: "Access",
  people: "People",
  ask: "Ask",
  properties: "Properties",
  info: "Page info",
  activity: "Activity",
  comments: "Comments",
};

/** At most one drawer, on one tab. `null` = closed. */
export type DrawerState = DrawerTab | null;

export type DrawerAction =
  /** A rail icon (or the phone's ⋯ menu): opens that tool, or closes it if it is already showing. */
  | { type: "toggle"; tab: DrawerTab }
  /** Switch the open panel to another tool; never opens a closed one. */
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

/** History, Properties, Page info, Activity and Comments describe one note; Access, People and Ask (and the footer) work without one. */
export function drawerTabNeedsNote(tab: DrawerTab): boolean {
  return tab === "history" || tab === "properties" || tab === "info" || tab === "activity" || tab === "comments";
}

/** The tabs that can be chosen: all of them with a note open, else those that don't need one. */
export function enabledDrawerTabs(hasNote: boolean): readonly DrawerTab[] {
  return hasNote ? DRAWER_TABS : DRAWER_TABS.filter((t) => !drawerTabNeedsNote(t));
}

/**
 * Arrow keys / Home / End across a row or column of `count` items (the WAI-ARIA
 * toolbar pattern; the rail is vertical, so Up/Down move too), wrapping at both
 * ends. `null` for any other key.
 */
export function nextRovingIndex(current: number, count: number, key: string): number | null {
  if (count <= 0) return null;
  switch (key) {
    case "ArrowRight":
    case "ArrowDown":
      return (current + 1) % count;
    case "ArrowLeft":
    case "ArrowUp":
      return (current - 1 + count) % count;
    case "Home":
      return 0;
    case "End":
      return count - 1;
    default:
      return null;
  }
}

const FOCUSABLE =
  'button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])';

/**
 * The elements Tab stops at inside `root`, in order: focusable, not taken out of the order (`tabindex="-1"`, inside an
 * `inert`, `hidden` or `aria-hidden` subtree), and drawn (not `display: none` or `visibility: hidden`, not of no size).
 * An inert button the browser will not focus must not count: a written Inbox row keeps its words, inert, and counting
 * them made a trap take its last stop for a later one, so Tab left the sheet (review round 4 of the phone Inbox).
 */
export function tabStops(root: HTMLElement): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((el) => {
    if (el.tabIndex < 0 || el.closest('[inert], [hidden], [aria-hidden="true"]')) return false;
    const box = el.getBoundingClientRect();
    return el.getClientRects().length > 0 && (box.width > 0 || box.height > 0) && getComputedStyle(el).visibility !== "hidden";
  });
}

/**
 * Where Tab goes inside a trap that moves focus itself on every Tab, not only at its ends: the next stop, or the
 * previous with Shift, round from the last to the first. `focused` -1 (focus outside): the first, or the last with
 * Shift. `null` with no stop at all.
 */
export function cycleTabTarget(focused: number, count: number, shift: boolean): number | null {
  if (count === 0) return null;
  if (focused < 0) return shift ? count - 1 : 0;
  return (focused + (shift ? count - 1 : 1)) % count;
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
