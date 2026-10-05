import { describe, expect, it } from "vitest";
import { PANEL_TYPES } from "../../layout/types";
import { MOBILE_PANEL_HOMES, panelsAt } from "../mobilePanels";

/**
 * John's rule for the redesign holds on the phone too: every desktop panel
 * stays reachable. These pin that each one has exactly one home per width and
 * that every home the shell draws has something in it.
 */
describe("MOBILE_PANEL_HOMES", () => {
  it("gives every dock panel a home", () => {
    expect(Object.keys(MOBILE_PANEL_HOMES).sort()).toEqual([...PANEL_TYPES].sort());
  });

  it("puts each panel in exactly one compact home and one regular home", () => {
    const compact = (["drawer", "ask-sheet", "note-info", "more"] as const).flatMap((h) =>
      panelsAt(h, "compact"),
    );
    const regular = (["sidebar", "right", "center"] as const).flatMap((h) => panelsAt(h, "regular"));
    expect(compact.sort()).toEqual([...PANEL_TYPES].sort());
    expect(regular.sort()).toEqual([...PANEL_TYPES].sort());
  });

  it("puts Files and Search in the side panel, Files first", () => {
    expect(panelsAt("drawer", "compact")).toEqual(["files", "search"]);
  });

  it("opens the Ask sheet on Ask, with Review beside it", () => {
    expect(panelsAt("ask-sheet", "compact")[0]).toBe("ask");
    expect(panelsAt("ask-sheet", "compact")).toContain("review");
  });

  it("leaves no home the shell draws empty", () => {
    for (const home of ["note-info", "more"] as const) {
      expect(panelsAt(home, "compact").length).toBeGreaterThan(0);
    }
    for (const home of ["sidebar", "right", "center"] as const) {
      expect(panelsAt(home, "regular").length).toBeGreaterThan(0);
    }
  });
});
