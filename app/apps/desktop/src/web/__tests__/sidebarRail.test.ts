import { describe, expect, it } from "vitest";
import {
  isRailShortcut,
  parseRail,
  railApplies,
  railButtonLabel,
  railMenuLabel,
  railShortcutLabel,
  railTip,
  railTipPosition,
} from "../sidebarRail";

const key = (over: Partial<Parameters<typeof isRailShortcut>[0]> = {}) => ({
  key: "\\",
  code: "Backslash",
  metaKey: false,
  ctrlKey: true,
  altKey: false,
  shiftKey: false,
  ...over,
});

describe("the collapsed sidebar", () => {
  it("reads only a stored 1 as collapsed", () => {
    expect(parseRail("1")).toBe(true);
    for (const raw of [null, undefined, "", "0", "true", "yes"]) expect(parseRail(raw)).toBe(false);
  });

  it("draws the slim bar only when collapsed, wider than a phone, off an Automation's page", () => {
    expect(railApplies({ collapsed: true, phone: false, factory: false })).toBe(true);
    expect(railApplies({ collapsed: false, phone: false, factory: false })).toBe(false);
    expect(railApplies({ collapsed: true, phone: true, factory: false })).toBe(false);
    expect(railApplies({ collapsed: true, phone: false, factory: true })).toBe(false);
  });

  it("takes Ctrl or ⌘ with \\ and no other modifier", () => {
    expect(isRailShortcut(key())).toBe(true);
    expect(isRailShortcut(key({ ctrlKey: false, metaKey: true }))).toBe(true);
    // A layout whose \ sits behind another key still has the physical key.
    expect(isRailShortcut(key({ key: "#" }))).toBe(true);
    expect(isRailShortcut(key({ ctrlKey: false }))).toBe(false);
    expect(isRailShortcut(key({ shiftKey: true }))).toBe(false);
    expect(isRailShortcut(key({ altKey: true }))).toBe(false);
    expect(isRailShortcut(key({ key: "k", code: "KeyK" }))).toBe(false);
  });

  it("names the shortcut for the platform", () => {
    expect(railShortcutLabel("MacIntel")).toBe("⌘\\");
    expect(railShortcutLabel("iPad")).toBe("⌘\\");
    expect(railShortcutLabel("Win32")).toBe("Ctrl \\");
    expect(railShortcutLabel("Linux x86_64")).toBe("Ctrl \\");
    expect(railShortcutLabel("")).toBe("Ctrl \\");
  });

  it("names the button by what a click does", () => {
    expect(railButtonLabel(false)).toBe("Collapse sidebar");
    expect(railButtonLabel(true)).toBe("Expand sidebar");
  });

  it("names an icon with its count when it has one", () => {
    expect(railTip("Meetings", "41")).toBe("Meetings · 41");
    expect(railTip("All notes", 6080)).toBe("All notes · 6080");
    expect(railTip("Home")).toBe("Home");
    expect(railTip("Inbox", null)).toBe("Inbox");
    expect(railTip("My notes", "")).toBe("My notes");
  });

  it("names the one menu after its first group", () => {
    expect(railMenuLabel(["Types", "Starred", "Automations"])).toBe("Types and more");
    expect(railMenuLabel(["Types"])).toBe("Types");
    expect(railMenuLabel(["Starred", "Agents"])).toBe("Starred and more");
    expect(railMenuLabel([])).toBe("");
  });

  it("puts a name beside its icon, level with it", () => {
    const anchor = { left: 10, right: 46, top: 100, bottom: 136 };
    expect(railTipPosition(anchor, "right", { width: 120, height: 26 }, { width: 1280, height: 800 })).toEqual({ left: 54, top: 105 });
  });

  it("puts a name under a button", () => {
    const anchor = { left: 200, right: 226, top: 12, bottom: 38 };
    expect(railTipPosition(anchor, "below", { width: 150, height: 26 }, { width: 1280, height: 800 })).toEqual({ left: 200, top: 44 });
  });

  it("keeps a name inside the window", () => {
    const view = { width: 300, height: 200 };
    // The last icon: the name would run past the bottom.
    expect(railTipPosition({ left: 10, right: 46, top: 180, bottom: 216 }, "right", { width: 100, height: 26 }, view).top).toBe(166);
    // A button near the right edge: the name is pulled back in.
    expect(railTipPosition({ left: 260, right: 286, top: 10, bottom: 36 }, "below", { width: 150, height: 26 }, view).left).toBe(142);
    // And never past the top or left.
    expect(railTipPosition({ left: -40, right: -4, top: -30, bottom: 0 }, "right", { width: 100, height: 26 }, view)).toEqual({ left: 8, top: 8 });
  });
});
