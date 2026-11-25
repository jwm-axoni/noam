import { describe, expect, it } from "vitest";
import {
  countLabel,
  countLine,
  factoryRows,
  isCollapsed,
  itemPill,
  itemTitle,
  listKey,
  listQuery,
  listTitle,
  parseSelection,
  teamRows,
  toggleCollapsed,
  typeIcon,
  typeLabel,
  typeRows,
  visibleSections,
} from "../sidebarModel";

describe("sections", () => {
  it("follow the person's order, drop what they hid, and keep Inbox", () => {
    const enabled = ["factories_section"];
    expect(visibleSections(null, enabled)).toEqual(["inbox", "all_notes", "teams", "factories", "types", "folders"]);
    expect(
      visibleSections({ order: ["types", "inbox", "sources"], hidden: ["inbox", "teams"], pinned: [], updatedAt: "2026-11-25T00:00:00Z" }, enabled),
    ).toEqual(["types", "inbox", "all_notes", "factories", "folders"]);
  });
  it("draw the mockup's order while the person has never saved one", () => {
    const serverDefault = { order: ["inbox", "all_notes", "teams", "types", "factories", "folders"], hidden: [], pinned: [], updatedAt: null };
    expect(visibleSections(serverDefault, ["factories_section"])).toEqual(["inbox", "all_notes", "teams", "factories", "types", "folders"]);
  });
  it("leave a feature-gated section out until features say it's on", () => {
    expect(visibleSections(null, null)).not.toContain("factories");
    expect(visibleSections(null, [])).not.toContain("factories");
  });
  it("start collapsed and remember a click", () => {
    expect(isCollapsed({}, "types")).toBe(true);
    const open = toggleCollapsed({}, "types");
    expect(isCollapsed(open, "types")).toBe(false);
    expect(isCollapsed(toggleCollapsed(open, "types"), "types")).toBe(true);
  });
});

describe("rows", () => {
  it("give singular and plural type values the same icon", () => {
    expect(["policy", "policies", "Meetings", "people", "adr", "box"].map(typeIcon)).toEqual(["policy", "policy", "meeting", "person", "decision", "doc"]);
  });
  it("name a type as its plural list, with a steady icon and colour", () => {
    expect(["policy", "Project", "meeting", "person", "people", "box", "Decisions", ""].map(typeLabel)).toEqual([
      "Policies",
      "Projects",
      "Meetings",
      "People",
      "People",
      "Boxes",
      "Decisions",
      "Untyped",
    ]);
    const rows = typeRows([
      { value: "policy", count: 37 },
      { value: "", count: 3 },
      { value: "decision", count: 0 },
    ]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ label: "Policies", icon: "policy", count: 37 });
    expect(typeRows([{ value: "policy", count: 1 }])[0].color).toBe(rows[0].color);
  });
  it("put my teams first and give each an initial", () => {
    const rows = teamRows([
      { groupId: "a", name: "sales", kind: "group", noteCount: 3, isMember: false },
      { groupId: "b", name: "HR", kind: "department", noteCount: 42, isMember: true, locked: true },
    ]);
    expect(rows.map((r) => [r.name, r.initial])).toEqual([
      ["HR", "H"],
      ["sales", "S"],
    ]);
    expect(factoryRows([{ id: "f", name: "Digest", status: "paused", vaultId: "v", canReview: false }])[0].note).toBe("paused");
  });
  it("count compactly", () => {
    expect([7, 1284, 12400, 250000].map(countLabel)).toEqual(["7", "1,284", "12.4k", "250k"]);
    expect(countLine(50, 120)).toBe("50 of 120");
    expect(countLine(3, 3)).toBe("3");
  });
});

describe("the list", () => {
  it("knows its title, query and key, and reads a stored choice defensively", () => {
    const t = { kind: "type", value: "policy" } as const;
    expect([listTitle(t), listKey(t)]).toEqual(["Policies", "type:policy"]);
    expect(listQuery(t)).toEqual({ type: "policy" });
    expect(listQuery({ kind: "team", groupId: "g", name: "HR" })).toEqual({ teamGroupId: "g" });
    expect(listQuery({ kind: "all" })).toEqual({});
    expect(parseSelection({ kind: "type", value: "policy" })).toEqual(t);
    expect(parseSelection({ kind: "type" })).toBeNull();
    expect(parseSelection("all")).toBeNull();
  });
  it("shows one pill per row, review before approval", () => {
    const base = { docId: "d", relPath: "HR/Travel.md", excerpt: null, team: null, updatedAt: null, ownerName: null };
    expect(itemPill({ ...base, approval: "approved", freshness: "stale" })).toEqual({ text: "Stale", tone: "stale" });
    expect(itemPill({ ...base, approval: "approved", freshness: "overdue" })?.text).toBe("Needs review");
    expect(itemPill({ ...base, approval: "approved", freshness: "fresh" })?.text).toBe("Approved");
    expect(itemPill({ ...base, approval: "draft", freshness: null })?.text).toBe("Draft");
    expect(itemPill({ ...base, approval: "none", freshness: null })).toBeNull();
    expect(itemTitle("HR/Travel.md")).toBe("Travel");
  });
});
