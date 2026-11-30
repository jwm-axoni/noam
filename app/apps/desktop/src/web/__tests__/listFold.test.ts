import { describe, expect, it } from "vitest";
import { isRailShortcut } from "../sidebarRail";
import { isListFoldShortcut, listFoldApplies, listFoldShortcutLabel, parseListFold, showListLabel } from "../listFold";

const key = (over: Partial<Parameters<typeof isListFoldShortcut>[0]> = {}) => ({
  key: "|",
  code: "Backslash",
  metaKey: false,
  ctrlKey: true,
  altKey: false,
  shiftKey: true,
  ...over,
});

describe("hiding the page list", () => {
  it("reads only a stored 1 as hidden", () => {
    expect(parseListFold("1")).toBe(true);
    for (const raw of [null, undefined, "", "0", "true"]) expect(parseListFold(raw)).toBe(false);
  });

  it("hides the list only beside an open page and wider than a phone", () => {
    const on = { folded: true, phone: false, list: true, note: true };
    expect(listFoldApplies(on)).toBe(true);
    expect(listFoldApplies({ ...on, folded: false })).toBe(false);
    expect(listFoldApplies({ ...on, phone: true })).toBe(false);
    expect(listFoldApplies({ ...on, list: false })).toBe(false);
    expect(listFoldApplies({ ...on, note: false })).toBe(false);
  });

  it("answers Ctrl/⌘ Shift \\ and never the sidebar's Ctrl/⌘ \\", () => {
    expect(isListFoldShortcut(key())).toBe(true);
    expect(isListFoldShortcut(key({ ctrlKey: false, metaKey: true }))).toBe(true);
    expect(isListFoldShortcut(key({ key: "\\", code: undefined }))).toBe(true);
    expect(isListFoldShortcut(key({ shiftKey: false, key: "\\" }))).toBe(false);
    expect(isListFoldShortcut(key({ altKey: true }))).toBe(false);
    expect(isListFoldShortcut(key({ ctrlKey: false }))).toBe(false);
    // The two shortcuts never both fire on one press.
    expect(isRailShortcut(key())).toBe(false);
    expect(isListFoldShortcut({ ...key(), shiftKey: false, key: "\\" })).toBe(false);
  });

  it("names the shortcut per platform and the chip by the list", () => {
    expect(listFoldShortcutLabel("MacIntel")).toBe("⌘⇧\\");
    expect(listFoldShortcutLabel("Win32")).toBe("Ctrl Shift \\");
    expect(showListLabel("Guides")).toBe("Show Guides");
  });
});
