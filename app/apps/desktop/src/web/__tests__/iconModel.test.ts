import { describe, expect, it } from "vitest";
import { iconNames } from "lucide-react/dynamic";
import { findIcons, ICON_COLORS, iconLabel, iconSaveError, PICKER_ICONS, pickerChoice, sameListIcon, settledIconEdits, shownIcon, typeDefaultIcon, typeRowIcon } from "../iconModel";
import { itemColorValue } from "../../lib/appearance";

describe("iconModel", () => {
  it("offers 24 icons and 7 colours, all of them real", () => {
    expect(PICKER_ICONS).toHaveLength(24);
    expect(new Set(PICKER_ICONS).size).toBe(24);
    const known = new Set<string>(iconNames);
    expect(PICKER_ICONS.filter((id) => !known.has(id))).toEqual([]);
    expect(ICON_COLORS.map((c) => c.label)).toEqual(["Blue", "Green", "Purple", "Amber", "Teal", "Pink", "Gray"]);
    expect(ICON_COLORS.filter((c) => !itemColorValue(c.id))).toEqual([]);
  });

  it("gives each type the mockup's icon and colour, singular or plural", () => {
    expect(typeDefaultIcon("policy")).toEqual({ id: "shield-check", color: "blue" });
    expect(typeDefaultIcon("Policies")).toEqual({ id: "shield-check", color: "blue" });
    expect(typeDefaultIcon("doc")).toEqual({ id: "file-text", color: "slate" });
    expect(typeDefaultIcon("Meeting")).toEqual({ id: "calendar-clock", color: "amber" });
    expect(typeDefaultIcon("project")).toEqual({ id: "folder-kanban", color: "violet" });
    expect(typeDefaultIcon("person")).toEqual({ id: "circle-user", color: "teal" });
    expect(typeRowIcon("person")).toEqual({ id: "users", color: "teal" });
    expect(typeRowIcon("policy")).toEqual({ id: "shield-check", color: "blue" });
    const known = new Set<string>(iconNames);
    for (const t of ["policy", "doc", "meeting", "project", "person", "decision", "runbook", ""]) {
      expect(known.has(typeDefaultIcon(t).id), t).toBe(true);
      expect(known.has(typeRowIcon(t || "x").id), t).toBe(true);
    }
  });

  it("an unknown type keeps one colour, never the plain page's gray; no type is the plain gray page", () => {
    const a = typeDefaultIcon("runbook");
    expect(a.id).toBe("file-text");
    expect(a.color).not.toBe("slate");
    expect(typeDefaultIcon("Runbooks")).toEqual(a);
    expect(typeDefaultIcon(null)).toEqual({ id: "file", color: "slate" });
    expect(typeDefaultIcon("  ")).toEqual({ id: "file", color: "slate" });
  });

  it("a page's own outline icon wins; an emoji never draws", () => {
    expect(shownIcon({ kind: "lucide", id: "plane", color: "teal" }, "policy")).toEqual({ id: "plane", color: "teal", own: true });
    // No colour of its own: the type's colour.
    expect(shownIcon({ kind: "lucide", id: "plane", color: null }, "policy")).toEqual({ id: "plane", color: "blue", own: true });
    // A desktop colour the picker does not offer still reads.
    expect(shownIcon({ kind: "lucide", id: "plane", color: "orange" }, null).color).toBe("amber");
    expect(shownIcon({ kind: "lucide", id: "plane", color: "chartreuse" }, "meeting").color).toBe("amber");
    expect(shownIcon({ kind: "emoji", value: "🌿" }, "policy")).toEqual({ id: "shield-check", color: "blue", own: false });
    expect(shownIcon({ kind: "lucide", id: "Bad Name", color: null }, null)).toEqual({ id: "file", color: "slate", own: false });
    expect(shownIcon(null, undefined)).toEqual({ id: "file", color: "slate", own: false });
  });

  it("finds icons by every typed word, the short set first, capped", () => {
    expect(findIcons("", iconNames)).toEqual([...PICKER_ICONS]);
    expect(findIcons("  ", iconNames)).toEqual([...PICKER_ICONS]);
    const cal = findIcons("calendar", iconNames);
    expect(cal[0]).toBe("calendar-clock");
    expect(cal).toContain("calendar");
    expect(cal.every((id) => id.includes("calendar"))).toBe(true);
    expect(cal.length).toBeLessThanOrEqual(48);
    expect(findIcons("check shield", iconNames)).toContain("shield-check");
    expect(findIcons("zzzz", iconNames)).toEqual([]);
  });

  it("names an icon in words, and keeps the other half of a choice", () => {
    expect(iconLabel("shield-check")).toBe("Shield check");
    const cur = { id: "shield-check", color: "blue" as const, own: false };
    expect(pickerChoice(cur, { color: "rose" })).toEqual({ icon: "shield-check", color: "rose" });
    expect(pickerChoice(cur, { id: "plane" })).toEqual({ icon: "plane", color: "blue" });
  });

  it("puts a refused save in plain words", () => {
    expect(iconSaveError({ status: 403 })).toMatch(/can't change this page/);
    expect(iconSaveError({ status: 400, body: { code: "no_write_access" } })).toMatch(/can't change this page/);
    expect(iconSaveError({ status: 404 })).toMatch(/gone/);
    expect(iconSaveError({ status: 409, body: { code: "content_not_on_server" } })).toMatch(/syncing/);
    expect(iconSaveError({ status: 409 })).toMatch(/YAML source/);
    expect(iconSaveError(new Error("offline"))).toMatch(/connection/);
    expect(iconSaveError(null)).toMatch(/connection/);
  });

  it("a picked icon stays on its row until a fresh read shows the same icon", () => {
    const flag = { kind: "lucide" as const, id: "flag", color: "blue" };
    const edits = { a: flag, b: null, c: flag };
    // a: the read caught up. b: cleared, and the read still shows the old icon. c: not in this read.
    const next = settledIconEdits(edits, [
      { docId: "a", icon: { kind: "lucide", id: "flag", color: "blue" } },
      { docId: "b", icon: { kind: "lucide", id: "book", color: null } },
    ]);
    expect(next).toEqual({ b: null, c: flag });
    // A read that is behind keeps every entry, and hands back the same object.
    const behind = [{ docId: "a", icon: { kind: "lucide" as const, id: "book", color: "blue" } }];
    expect(settledIconEdits(edits, behind)).toBe(edits);
    // A cleared icon settles on a read with no icon.
    expect(settledIconEdits({ b: null }, [{ docId: "b" }])).toEqual({});
    expect(sameListIcon(flag, { kind: "lucide", id: "flag", color: "green" })).toBe(false);
    expect(sameListIcon(null, undefined)).toBe(true);
  });
});
