import { describe, expect, it } from "vitest";
import {
  canManageVault,
  drawerReducer,
  drawerTabNeedsNote,
  enabledDrawerTabs,
  escClosesDrawer,
  nextDrawerTab,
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
    for (const tab of ["history", "access", "people"] as const) {
      expect(drawerReducer(tab, { type: "close" })).toBeNull();
    }
    expect(drawerReducer(null, { type: "close" })).toBeNull();
  });
});

describe("nextDrawerTab (tab strip keyboard)", () => {
  it("moves with the arrows and wraps at both ends", () => {
    expect(nextDrawerTab("history", "ArrowRight")).toBe("access");
    expect(nextDrawerTab("access", "ArrowRight")).toBe("people");
    expect(nextDrawerTab("people", "ArrowRight")).toBe("history");
    expect(nextDrawerTab("history", "ArrowLeft")).toBe("people");
  });

  it("Home / End jump to the ends; any other key does nothing", () => {
    expect(nextDrawerTab("people", "Home")).toBe("history");
    expect(nextDrawerTab("history", "End")).toBe("people");
    expect(nextDrawerTab("access", "Enter")).toBeNull();
    expect(nextDrawerTab("access", "a")).toBeNull();
  });
});

describe("tabs without a note (empty vault, note not available)", () => {
  it("only History needs a note; People and Access stay usable", () => {
    expect(drawerTabNeedsNote("history")).toBe(true);
    expect(drawerTabNeedsNote("access")).toBe(false);
    expect(drawerTabNeedsNote("people")).toBe(false);
    expect(enabledDrawerTabs(true)).toEqual(["history", "access", "people"]);
    expect(enabledDrawerTabs(false)).toEqual(["access", "people"]);
  });

  it("arrow keys skip the disabled History tab", () => {
    const enabled = enabledDrawerTabs(false);
    expect(nextDrawerTab("access", "ArrowRight", enabled)).toBe("people");
    expect(nextDrawerTab("people", "ArrowRight", enabled)).toBe("access");
    expect(nextDrawerTab("access", "ArrowLeft", enabled)).toBe("people");
    expect(nextDrawerTab("people", "Home", enabled)).toBe("access");
  });
});

describe("nextRovingIndex (the note-tools toolbar)", () => {
  it("moves and wraps with the arrows, jumps with Home/End, ignores other keys", () => {
    expect(nextRovingIndex(0, 3, "ArrowRight")).toBe(1);
    expect(nextRovingIndex(2, 3, "ArrowRight")).toBe(0);
    expect(nextRovingIndex(0, 3, "ArrowLeft")).toBe(2);
    expect(nextRovingIndex(1, 3, "Home")).toBe(0);
    expect(nextRovingIndex(1, 3, "End")).toBe(2);
    expect(nextRovingIndex(1, 3, "Tab")).toBeNull();
    expect(nextRovingIndex(0, 0, "ArrowRight")).toBeNull();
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
