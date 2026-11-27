import { describe, expect, it } from "vitest";
import type { NoteListItem } from "../../lib/sidebarTypes";
import {
  dateBucket,
  DEFAULT_LIST_VIEW,
  filterRows,
  groupRows,
  listViewKey,
  menuStep,
  newPageFolder,
  pagesLine,
  rowsFolderIn,
  serverSort,
  spacePending,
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

describe("newPageFolder", () => {
  it("puts a type's page where that type's pages live, else at the list's home", () => {
    expect(newPageFolder("type", "HR/Policies", "")).toBe("HR/Policies");
    expect(newPageFolder("type", null, "")).toBe("");
    expect(newPageFolder("type", null, "Engineering")).toBe("Engineering");
  });
  it("never guesses for All notes or My notes", () => {
    expect(newPageFolder("all", "Sales/Deals", "")).toBe("");
    expect(newPageFolder("all", "Sales/Deals", "Engineering")).toBe("Engineering");
    expect(newPageFolder("mine", "My notes - Ada/Drafts", "My notes - Ada")).toBe("My notes - Ada");
    expect(newPageFolder("mine", null, "My notes - Ada")).toBe("My notes - Ada");
  });
  it("has no place for an empty My notes whose folder is not known, or an empty team list", () => {
    expect(newPageFolder("mine", null, null)).toBeNull();
    expect(newPageFolder("type", "HR/Policies", null)).toBeNull();
    expect(newPageFolder("all", null, null)).toBeNull();
    expect(newPageFolder("team", null, "")).toBeNull();
    expect(newPageFolder("team", "Legal", "")).toBe("Legal");
  });
});

describe("pagesLine with big lists", () => {
  it("groups thousands", () => {
    expect(pagesLine(50, 6056)).toBe("50 of 6,056 pages");
    expect(pagesLine(6056, 6056)).toBe("6,056 pages");
  });
});

describe("menuStep", () => {
  it("maps the arrow keys and leaves the rest alone", () => {
    expect(menuStep("ArrowDown")).toBe(1);
    expect(menuStep("ArrowUp")).toBe(-1);
    expect(menuStep("Home")).toBe("first");
    expect(menuStep("End")).toBe("last");
    expect(menuStep("Enter")).toBeNull();
  });
});

describe("serverSort", () => {
  it("asks for the name a row shows when sorting A to Z", () => {
    expect(serverSort("title")).toBe("name");
    expect(serverSort("updated")).toBe("updated");
    expect(serverSort("created")).toBe("created");
  });
});

describe("rowsFolderIn", () => {
  const roots = [{ path: "Engineering" }, { path: "Platform/Docs" }];
  it("keeps a folder inside the space, any case", () => {
    expect(rowsFolderIn("Engineering/Specs", roots)).toBe("Engineering/Specs");
    expect(rowsFolderIn("engineering", roots)).toBe("engineering");
  });
  it("drops a folder outside it, the root included", () => {
    expect(rowsFolderIn("", roots)).toBeNull();
    expect(rowsFolderIn("EngineeringOps", roots)).toBeNull();
    expect(rowsFolderIn("Sales", roots)).toBeNull();
  });
  it("leaves the company's rows alone", () => {
    expect(rowsFolderIn("Sales", null)).toBe("Sales");
    expect(rowsFolderIn(null, roots)).toBeNull();
  });
});

describe("spacePending", () => {
  const none = { teams: false, personal: false };
  const all = { teams: true, personal: true };
  it("is false when the picked space is the one in effect, or none was picked", () => {
    expect(spacePending(null, "company", none)).toBe(false);
    expect(spacePending("personal", "personal", none)).toBe(false);
    expect(spacePending("company", "company", none)).toBe(false);
  });
  it("waits for a remembered team or My notes that has not loaded", () => {
    expect(spacePending("team:g1", "company", none)).toBe(true);
    expect(spacePending("personal", "company", { teams: true, personal: false })).toBe(true);
  });
  it("stops waiting once the source answered without it (a stale pick)", () => {
    expect(spacePending("team:g1", "company", all)).toBe(false);
    expect(spacePending("personal", "company", all)).toBe(false);
  });
});
