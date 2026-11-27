import { describe, expect, it } from "vitest";
import { iconNames } from "lucide-react/dynamic";
import { findIcons, FIND_ICONS_MAX, ICON_COLORS, ICON_GROUPS, ICON_SHADES, iconLabel, iconTint, iconSaveError, PICKER_ICONS, pickerChoice, sameListIcon, settledIconEdits, shownIcon, typeDefaultIcon, typeRowIcon } from "../iconModel";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Glyph, hasBuiltInGlyph } from "../PageIcon";

// Every preset's page surface, light and dark (the list helperModel.test.ts pins the mascot against).
const SURFACES = {
  light: ["#fbf8f2", "#ffffff", "#ffffff", "#fbf5ec", "#f8faf3", "#ffffff", "#fafaf9", "#ffffff", "#f7f8f8"],
  dark: ["#242221", "#1d1d24", "#172023", "#241b16", "#1a221b", "#262626", "#1b1b1a", "#1e1d1b", "#0a0a0a"],
};
function luminance(hex: string): number {
  const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
}
const contrast = (a: string, b: string) => {
  const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p);
  return (x + 0.05) / (y + 0.05);
};

describe("iconModel", () => {
  it("offers 24 icons and 7 colours, all of them real", () => {
    expect(PICKER_ICONS).toHaveLength(24);
    expect(new Set(PICKER_ICONS).size).toBe(24);
    const known = new Set<string>(iconNames);
    expect(PICKER_ICONS.filter((id) => !known.has(id))).toEqual([]);
    expect(ICON_COLORS.map((c) => c.label)).toEqual(["Blue", "Green", "Purple", "Amber", "Teal", "Pink", "Gray"]);
    expect(ICON_COLORS.map((c) => c.id).sort()).toEqual(Object.keys(ICON_SHADES).sort());
  });

  it("lists the short set first, then more by subject: each icon once, real, and bundled", () => {
    expect(ICON_GROUPS[0]).toEqual({ label: "Common", icons: PICKER_ICONS });
    expect(ICON_GROUPS.map((g) => g.label)).toEqual(["Common", "Pages", "People", "Planning", "Money and rules", "Tech", "Data and ideas", "Places and things"]);
    const all = ICON_GROUPS.flatMap((g) => g.icons);
    expect(all.length).toBeGreaterThanOrEqual(140);
    expect(new Set(all).size).toBe(all.length);
    const known = new Set<string>(iconNames);
    expect(all.filter((id) => !known.has(id))).toEqual([]);
    // No fetch per icon when the picker opens.
    expect(all.filter((id) => !hasBuiltInGlyph(id))).toEqual([]);
    for (const g of ICON_GROUPS) expect(g.icons.length, g.label).toBeGreaterThanOrEqual(8);
  });

  it("every colour reads on every theme: a shade for light surfaces and one for dark", () => {
    for (const c of ICON_COLORS) {
      const { light, dark } = ICON_SHADES[c.id];
      for (const s of SURFACES.light) expect(contrast(light, s), `${c.id} on ${s}`).toBeGreaterThanOrEqual(3);
      for (const s of SURFACES.dark) expect(contrast(dark, s), `${c.id} on ${s}`).toBeGreaterThanOrEqual(4.5);
      // The dark shade is the lighter of the two, never the same colour reused.
      expect(luminance(dark), c.id).toBeGreaterThan(luminance(light));
      expect(iconTint(c.id)).toEqual({ "--icon-light": light, "--icon-dark": dark });
    }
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
    expect(cal.length).toBeLessThanOrEqual(FIND_ICONS_MAX);
    // Listed icons come first, in the picker's order; the rest of the library follows.
    expect(cal.slice(0, 3)).toEqual(["calendar-clock", "calendar", "calendar-check"]);
    expect(findIcons("a", iconNames)).toHaveLength(FIND_ICONS_MAX);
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

  it("a well-formed name that is no icon draws the plain page, never something inherited", () => {
    // "constructor" passes the name check; a plain object lookup would find Object's constructor.
    expect(shownIcon({ kind: "lucide", id: "constructor", color: null }, null).id).toBe("constructor");
    expect(hasBuiltInGlyph("constructor")).toBe(false);
    expect(hasBuiltInGlyph("star")).toBe(true);
    const plain = renderToStaticMarkup(createElement(Glyph, { id: "file" }));
    expect(plain).toContain("<svg");
    expect(renderToStaticMarkup(createElement(Glyph, { id: "constructor" }))).toBe(plain);
    expect(renderToStaticMarkup(createElement(Glyph, { id: "star" }))).not.toBe(plain);
  });
});
