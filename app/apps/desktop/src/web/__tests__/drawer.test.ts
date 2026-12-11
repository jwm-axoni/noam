import { describe, expect, it } from "vitest";
import {
  canManageVault,
  cycleTabTarget,
  drawerReducer,
  drawerTabNeedsNote,
  enabledDrawerTabs,
  escClosesDrawer,
  nextRovingIndex,
  trapTabTarget,
  type DrawerState,
} from "../drawer";

// The note drawer's open/close rules (W5b, Option B): one drawer, on one tab.

describe("drawerReducer", () => {
  it("an icon opens the drawer on its tab", () => {
    expect(drawerReducer(null, { type: "toggle", tab: "access" })).toBe("access");
  });

  it("the same icon again closes it", () => {
    expect(drawerReducer("access", { type: "toggle", tab: "access" })).toBeNull();
  });

  it("another icon switches the one drawer to its tab instead of opening a second", () => {
    const state: DrawerState = drawerReducer("access", { type: "toggle", tab: "history" });
    expect(state).toBe("history");
  });

  it("a tab inside the drawer switches it, but never opens a closed drawer", () => {
    expect(drawerReducer("history", { type: "select", tab: "people" })).toBe("people");
    expect(drawerReducer(null, { type: "select", tab: "people" })).toBeNull();
  });

  it("close (button, Esc, no note) closes from any tab, and is a no-op when closed", () => {
    for (const tab of ["history", "access", "people", "ask", "info", "comments"] as const) {
      expect(drawerReducer(tab, { type: "close" })).toBeNull();
    }
    expect(drawerReducer(null, { type: "close" })).toBeNull();
  });
});

describe("tabs without a note (empty vault, note not available)", () => {
  it("only History, Properties, Page info and Comments need a note; People, Access and Ask stay usable", () => {
    expect(drawerTabNeedsNote("history")).toBe(true);
    expect(drawerTabNeedsNote("properties")).toBe(true);
    expect(drawerTabNeedsNote("info")).toBe(true);
    expect(drawerTabNeedsNote("comments")).toBe(true);
    expect(drawerTabNeedsNote("access")).toBe(false);
    expect(drawerTabNeedsNote("people")).toBe(false);
    expect(enabledDrawerTabs(true)).toEqual(["history", "access", "people", "ask", "properties", "info", "activity", "comments"]);
    expect(enabledDrawerTabs(false)).toEqual(["access", "people", "ask"]);
  });

});

describe("nextRovingIndex (the note-tools rail)", () => {
  it("moves and wraps with the arrows, jumps with Home/End, ignores other keys", () => {
    expect(nextRovingIndex(0, 3, "ArrowRight")).toBe(1);
    expect(nextRovingIndex(2, 3, "ArrowRight")).toBe(0);
    expect(nextRovingIndex(0, 3, "ArrowLeft")).toBe(2);
    expect(nextRovingIndex(1, 3, "Home")).toBe(0);
    expect(nextRovingIndex(1, 3, "End")).toBe(2);
    expect(nextRovingIndex(1, 3, "Tab")).toBeNull();
    expect(nextRovingIndex(0, 0, "ArrowRight")).toBeNull();
  });

  it("the vertical rail moves with Up / Down the same way", () => {
    expect(nextRovingIndex(0, 3, "ArrowDown")).toBe(1);
    expect(nextRovingIndex(2, 3, "ArrowDown")).toBe(0);
    expect(nextRovingIndex(0, 3, "ArrowUp")).toBe(2);
  });
});

describe("trapTabTarget (phone-width drawer focus trap)", () => {
  it("wraps Tab at the last element and Shift+Tab at the first", () => {
    expect(trapTabTarget(4, 5, false)).toBe(0);
    expect(trapTabTarget(0, 5, true)).toBe(4);
  });
  it("leaves the browser alone in between", () => {
    expect(trapTabTarget(1, 5, false)).toBeNull();
    expect(trapTabTarget(3, 5, true)).toBeNull();
  });
  it("pulls focus that escaped back in", () => {
    expect(trapTabTarget(-1, 5, false)).toBe(0);
    expect(trapTabTarget(-1, 5, true)).toBe(4);
  });
  it("does nothing with nothing focusable", () => {
    expect(trapTabTarget(-1, 0, false)).toBeNull();
  });
});

describe("cycleTabTarget (a trap that moves focus on every Tab: the Inbox sheet and its toasts)", () => {
  it("goes to the next stop, the previous with Shift, round from the last to the first", () => {
    expect(cycleTabTarget(1, 5, false)).toBe(2);
    expect(cycleTabTarget(4, 5, false)).toBe(0);
    expect(cycleTabTarget(3, 5, true)).toBe(2);
    expect(cycleTabTarget(0, 5, true)).toBe(4);
  });
  it("pulls focus that is outside (a toast's Dismiss just pressed) back in", () => {
    expect(cycleTabTarget(-1, 5, false)).toBe(0);
    expect(cycleTabTarget(-1, 5, true)).toBe(4);
  });
  it("does nothing with nothing focusable", () => {
    expect(cycleTabTarget(-1, 0, false)).toBeNull();
  });
});

describe("escClosesDrawer", () => {
  const base = { key: "Escape", defaultPrevented: false, inEditor: false, drawerOpen: true };

  it("closes an open drawer", () => {
    expect(escClosesDrawer(base)).toBe(true);
  });

  it("not when it was already handled (a menu, a dialog) or came from the editor", () => {
    expect(escClosesDrawer({ ...base, defaultPrevented: true })).toBe(false);
    expect(escClosesDrawer({ ...base, inEditor: true })).toBe(false);
  });

  it("not for other keys, nor with the drawer closed", () => {
    expect(escClosesDrawer({ ...base, key: "Enter" })).toBe(false);
    expect(escClosesDrawer({ ...base, drawerOpen: false })).toBe(false);
  });
});

describe("canManageVault", () => {
  it("owners and admins manage; members and unknown roles do not", () => {
    expect(canManageVault("owner")).toBe(true);
    expect(canManageVault("admin")).toBe(true);
    expect(canManageVault("member")).toBe(false);
    expect(canManageVault(null)).toBe(false);
    expect(canManageVault(undefined)).toBe(false);
  });
});
