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
  typeLabel,
  typeRows,
  visibleSections,
} from "../sidebarModel";

describe("sections", () => {
  it("draw the picked sidebar's one order, drop what the person hid, and keep Inbox", () => {
    const enabled = ["factories_section"];
    expect(visibleSections(null, enabled)).toEqual(["inbox", "all_notes", "types", "factories"]);
    // A saved order is a snapshot of an older drawing: it is not followed. Hidden sections stay hidden.
    expect(
      visibleSections({ order: ["factories", "types", "inbox"], hidden: ["inbox", "types"], pinned: [], updatedAt: "2026-11-25T00:00:00Z" }, enabled),
    ).toEqual(["inbox", "all_notes", "factories"]);
  });
  it("no longer draw Teams or Folders (teams are spaces; folders left the web sidebar)", () => {
    const all = visibleSections(null, ["factories_section", "agents_section", "sources_section"]);
    expect(all).toEqual(["inbox", "all_notes", "types", "factories", "agents", "sources"]);
    expect(all).not.toContain("teams");
    expect(all).not.toContain("folders");
  });
  it("leave a feature-gated section out until features say it's on", () => {
    expect(visibleSections(null, null)).not.toContain("factories");
    expect(visibleSections(null, [])).not.toContain("factories");
  });
  it("Types starts open, every other group folded, and a click is remembered", () => {
    expect(isCollapsed({}, "types")).toBe(false);
    expect(isCollapsed({}, "starred")).toBe(true);
    expect(isCollapsed({}, "factories")).toBe(true);
    const closed = toggleCollapsed({}, "types");
    expect(isCollapsed(closed, "types")).toBe(true);
    expect(isCollapsed(toggleCollapsed(closed, "types"), "types")).toBe(false);
    expect(isCollapsed(toggleCollapsed({}, "starred"), "starred")).toBe(false);
  });
});

describe("rows", () => {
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
    expect(rows[0]).toMatchObject({ label: "Policies", icon: { id: "shield-check", color: "blue" }, count: 37 });
    // The People row is a group of faces; one person's page is a single face.
    expect(typeRows([{ value: "person", count: 2 }])[0].icon).toEqual({ id: "users", color: "teal" });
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
    // The knowledge base list: one per space, named in full (never "KB").
    expect([listTitle({ kind: "kb" }), listKey({ kind: "kb" })]).toEqual(["Knowledge base", "kb"]);
    expect(parseSelection({ kind: "kb" })).toEqual({ kind: "kb" });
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
