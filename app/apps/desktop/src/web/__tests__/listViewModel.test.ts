import { describe, expect, it } from "vitest";
import type { NoteListItem } from "../../lib/sidebarTypes";
import {
  dateBucket,
  DEFAULT_LIST_VIEW,
  filterRows,
  groupRows,
  listViewKey,
  pagesLine,
  parseListView,
  sortShort,
} from "../listViewModel";

const NOW = new Date(2026, 10, 26, 15, 0, 0).getTime();
const at = (daysAgo: number, hour = 9) => new Date(2026, 10, 26 - daysAgo, hour).toISOString();

function item(name: string, over: Partial<NoteListItem> = {}): NoteListItem {
  return {
    docId: name,
    relPath: `HR/${name}.md`,
    excerpt: null,
    approval: "none",
    freshness: null,
    team: null,
    updatedAt: at(0),
    ownerName: null,
    tags: [],
    icon: null,
    ...over,
  };
}

describe("parseListView", () => {
  it("falls back to the default for anything it does not know", () => {
    expect(parseListView(null)).toEqual(DEFAULT_LIST_VIEW);
    expect(parseListView("x")).toEqual(DEFAULT_LIST_VIEW);
    expect(parseListView({ group: "kanban", sort: "random", show: { tags: "yes", owner: false } })).toEqual({
      ...DEFAULT_LIST_VIEW,
      show: { ...DEFAULT_LIST_VIEW.show, owner: false },
    });
  });

  it("keeps a valid choice", () => {
    const v = { group: "tag", sort: "title", show: { tags: false, status: true, preview: false, owner: true } };
    expect(parseListView(v)).toEqual(v);
  });

  it("names its storage key per workspace and list, and its sort", () => {
    expect(listViewKey("v1", "type:Policy")).toBe("noam.web.listView.v1.type:Policy");
    expect(sortShort("updated")).toBe("Updated");
    expect(sortShort("title")).toBe("Title");
    expect(sortShort("created")).toBe("Created");
  });
});

describe("filterRows", () => {
  const rows = [
    item("Remote work", { excerpt: "Core hours and home office", tags: ["HR"] }),
    item("Travel", { excerpt: "Per diems", tags: ["finance"] }),
  ];
  it("matches the title, the preview text and tags, every word, any case", () => {
    expect(filterRows(rows, "")).toBe(rows);
    expect(filterRows(rows, "  ").length).toBe(2);
    expect(filterRows(rows, "remote").map((r) => r.docId)).toEqual(["Remote work"]);
    expect(filterRows(rows, "DIEMS").map((r) => r.docId)).toEqual(["Travel"]);
    expect(filterRows(rows, "finance travel").map((r) => r.docId)).toEqual(["Travel"]);
    expect(filterRows(rows, "hr travel")).toEqual([]);
  });
});

describe("dateBucket", () => {
  it("cuts by local calendar days", () => {
    expect(dateBucket(at(0, 1), NOW)).toBe("Today");
    expect(dateBucket(at(1, 23), NOW)).toBe("Yesterday");
    expect(dateBucket(at(6), NOW)).toBe("This week");
    expect(dateBucket(at(7), NOW)).toBe("This month");
    expect(dateBucket(at(29), NOW)).toBe("This month");
    expect(dateBucket(at(30), NOW)).toBe("Earlier");
    expect(dateBucket(null, NOW)).toBe("Earlier");
    expect(dateBucket("not a date", NOW)).toBe("Earlier");
    expect(dateBucket(at(-1), NOW)).toBe("Today"); // a clock a little ahead
  });
});

describe("groupRows", () => {
  it("is one unnamed group when nothing groups", () => {
    const rows = [item("a"), item("b")];
    expect(groupRows(rows, "none", NOW)).toEqual([{ key: "", label: null, items: rows }]);
  });

  it("groups by date in calendar order, keeping the rows' order", () => {
    const rows = [item("a", { updatedAt: at(40) }), item("b", { updatedAt: at(0) }), item("c", { updatedAt: at(1) }), item("d", { updatedAt: at(0) })];
    const g = groupRows(rows, "date", NOW);
    expect(g.map((x) => [x.label, x.items.map((i) => i.docId)])).toEqual([
      ["Today", ["b", "d"]],
      ["Yesterday", ["c"]],
      ["Earlier", ["a"]],
    ]);
  });

  it("puts a page under each of its tags, biggest group first, untagged last", () => {
    const rows = [
      item("a", { tags: ["HR", "finance"] }),
      item("b", { tags: ["hr"] }),
      item("c"),
      item("d", { tags: ["AI"] }),
      item("e", { tags: ["Finance"] }),
      item("f", { tags: ["HR"] }),
    ];
    const g = groupRows(rows, "tag", NOW);
    expect(g.map((x) => [x.label, x.hash ?? false, x.items.map((i) => i.docId)])).toEqual([
      ["HR", true, ["a", "b", "f"]],
      ["finance", true, ["a", "e"]],
      ["AI", true, ["d"]],
      ["No tag", false, ["c"]],
    ]);
  });

  it("groups by status in the order that needs attention first", () => {
    const rows = [
      item("ok", { approval: "approved" }),
      item("plain"),
      item("draft", { approval: "draft" }),
      item("due", { freshness: "overdue", approval: "approved" }),
      item("old", { freshness: "stale" }),
    ];
    expect(groupRows(rows, "status", NOW).map((x) => x.label)).toEqual(["Stale", "Needs review", "Draft", "Approved", "No status"]);
  });

  it("groups by owner, biggest first then by name, no owner last", () => {
    const rows = [item("a", { ownerName: "Zed" }), item("b"), item("c", { ownerName: "Amy" }), item("d", { ownerName: "zed" })];
    expect(groupRows(rows, "owner", NOW).map((x) => [x.label, x.items.length])).toEqual([
      ["Zed", 2],
      ["Amy", 1],
      ["No owner", 1],
    ]);
  });
});

describe("pagesLine", () => {
  it("counts pages, and says when only some are loaded", () => {
    expect(pagesLine(7, 7)).toBe("7 pages");
    expect(pagesLine(1, 1)).toBe("1 page");
    expect(pagesLine(0, 0)).toBe("0 pages");
    expect(pagesLine(50, 120)).toBe("50 of 120 pages");
  });
});
