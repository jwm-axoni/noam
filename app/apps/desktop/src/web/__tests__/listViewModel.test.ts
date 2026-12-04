import { describe, expect, it } from "vitest";
import type { NoteListItem } from "../../lib/sidebarTypes";
import {
  arrangedBy,
  dateBucket,
  defaultListView,
  DEFAULT_LIST_VIEW,
  groupOptions,
  KB_LIST_VIEW,
  longTitle,
  rowPill,
  rowChips,
  rowPropertyKeys,
  rowProps,
  toggleRowProp,
  MENU_PROPS_MAX,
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
  QUIET_LIST_VIEW,
  quietList,
  rowMeta,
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
    const v = { group: "tag", sort: "title", show: { tags: false, status: true, preview: false, owner: true }, props: ["due", "status"] };
    expect(parseListView(v)).toEqual(v);
  });

  it("keeps the switched-on page properties: real names, once each, six at most, none in the knowledge base", () => {
    expect(parseListView({ props: ["due", "", 7, "due", "x".repeat(65), "status"] }).props).toEqual(["due", "status"]);
    expect(parseListView({ props: ["a", "b", "c", "d", "e", "f", "g"] }).props).toEqual(["a", "b", "c", "d", "e", "f"]);
    expect(parseListView({ props: "due" }).props).toEqual([]);
    expect(parseListView({ props: ["due"] }, "kb").props).toEqual([]);
  });

  it("starts a quiet list (Serenity) on name, preview and time, and keeps what the person chose", () => {
    expect(quietList("serenity", false)).toBe(true);
    // At the phone's width (700 px and under, a narrow desktop window too) the column is main's.
    expect(quietList("serenity", true)).toBe(false);
    for (const p of ["graphite", "noam", "paper-ink", null]) for (const phone of [false, true]) expect(quietList(p, phone)).toBe(false);
    expect(parseListView(null, "all", true)).toEqual(QUIET_LIST_VIEW);
    expect(QUIET_LIST_VIEW.show).toEqual({ tags: false, status: false, preview: true, owner: false });
    expect(defaultListView("type", false)).toEqual(DEFAULT_LIST_VIEW);
    // The knowledge base list was already calm, and keeps its sections.
    expect(defaultListView("kb", true)).toEqual(KB_LIST_VIEW);
    // A view the person changed keeps every switch they saved, whatever the theme.
    const saved = { group: "none", sort: "updated", show: { tags: true, status: true, preview: true, owner: true }, props: ["due"] };
    expect(parseListView(saved, "all", true)).toEqual(saved);
    // A switch the saved view never named takes the quiet default.
    expect(parseListView({ show: { tags: true } }, "all", true).show).toEqual({ tags: true, status: false, preview: true, owner: false });
  });

  it("puts the time beside the name in a quiet row, and keeps the owner under it", () => {
    expect(rowMeta("2h ago", "Priya Nair", true)).toEqual({ top: "2h ago", foot: "Priya Nair" });
    expect(rowMeta("2h ago", null, true)).toEqual({ top: "2h ago", foot: "" });
    expect(rowMeta("", null, true)).toEqual({ top: null, foot: "" });
    expect(rowMeta("2h ago", "Priya Nair", false)).toEqual({ top: null, foot: "2h ago · Priya Nair" });
    expect(rowMeta("2h ago", null, false)).toEqual({ top: null, foot: "2h ago" });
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

describe("the knowledge base list", () => {
  it("starts grouped by section, and only it offers Section", () => {
    expect(defaultListView("kb")).toEqual(KB_LIST_VIEW);
    expect(defaultListView("all")).toEqual(DEFAULT_LIST_VIEW);
    expect(groupOptions("kb").map((o) => o.label)).toEqual(["None", "Section", "Date updated", "Tag", "Status", "Owner"]);
    expect(groupOptions("type").map((o) => o.value)).not.toContain("section");
    expect(parseListView(null, "kb")).toEqual(KB_LIST_VIEW);
    // As drawn: name, preview and time. The rest is a click away in View, and a saved choice wins.
    expect(KB_LIST_VIEW.show).toEqual({ tags: false, status: false, preview: true, owner: false });
    expect(parseListView({ show: { tags: true } }, "kb").show).toEqual({ ...KB_LIST_VIEW.show, tags: true });
    expect(parseListView({ group: "section" }, "kb").group).toBe("section");
    expect(parseListView({ group: "section" }, "all").group).toBe(DEFAULT_LIST_VIEW.group);
    expect(parseListView({ group: "section" }).group).toBe(DEFAULT_LIST_VIEW.group);
  });

  it("spells out a row's status only when the shield cannot show it", () => {
    const base = { docId: "d", relPath: "A.md", excerpt: null, team: null, updatedAt: null, ownerName: null, tags: [] as string[], icon: null };
    expect(rowPill({ ...base, approval: "approved", freshness: null })).toBeNull();
    expect(rowPill({ ...base, approval: "approved", freshness: "stale" })).toEqual({ text: "Stale", tone: "stale" });
    expect(rowPill({ ...base, approval: "draft", freshness: null })).toEqual({ text: "Draft", tone: "draft" });
    expect(rowPill({ ...base, approval: "none", freshness: "due" })).toEqual({ text: "Needs review", tone: "review" });
  });

  it("gives a long list name the header's room", () => {
    expect(longTitle("Knowledge base")).toBe(true);
    expect(longTitle("Meeting notes")).toBe(true);
    expect(longTitle("All notes")).toBe(false);
    expect(longTitle("  Policies  ")).toBe(false);
    // Serenity's wider face: "All notes" takes the room too, "Policies" still fits beside its sort.
    expect(longTitle("All notes", true)).toBe(true);
    expect(longTitle("Policies", true)).toBe(false);
  });

  it("says how the list is arranged", () => {
    expect(arrangedBy({ group: "section", sort: "updated" })).toBe("Section");
    expect(arrangedBy({ group: "none", sort: "title" })).toBe("Title");
  });

  it("groups by section, biggest first, General last", () => {
    const rows = [
      item("a", { section: "Finance" }),
      item("b", { section: "HR" }),
      item("c", { section: "hr" }),
      item("d", { section: "General" }),
      item("e", { section: "General" }),
      item("f", { section: "General" }),
      item("g", { section: null }),
    ];
    const groups = groupRows(rows, "section", NOW);
    expect(groups.map((g) => [g.label, g.items.length])).toEqual([
      ["HR", 2],
      ["Finance", 1],
      ["General", 4],
    ]);
    expect(groups.map((g) => g.key)).toEqual(["s:hr", "s:finance", "none"]);
  });

  it("puts a new page in the knowledge base's folder", () => {
    expect(newPageFolder("kb", "Knowledge base/HR", "Knowledge base")).toBe("Knowledge base");
    expect(newPageFolder("kb", null, null)).toBeNull();
  });
});

describe("rowChips", () => {
  it("draws the team first, then tags, and folds the rest behind +N", () => {
    expect(rowChips("HR", ["policy", "leave", "2026"])).toEqual({
      shown: [
        { text: "HR", kind: "team", short: true },
        { text: "policy", kind: "tag", short: false },
      ],
      more: 2,
      rest: "leave, 2026",
    });
  });
  it("says a tag that repeats the team once, and skips blanks", () => {
    expect(rowChips("HR", ["hr", " ", "policy"])).toEqual({
      shown: [
        { text: "HR", kind: "team", short: true },
        { text: "policy", kind: "tag", short: false },
      ],
      more: 0,
      rest: "",
    });
    expect(rowChips(null, undefined)).toEqual({ shown: [], more: 0, rest: "" });
    expect(rowChips(null, ["a", "b", "c"], 1)).toEqual({ shown: [{ text: "a", kind: "tag", short: true }], more: 2, rest: "b, c" });
  });
});

describe("page properties on a row", () => {
  const rows = [
    item("a", { properties: { type: ["Project"], owner: ["Priya Nair"], status: ["In progress"], due: ["2026-12-08"], tags: ["q4"] } }),
    item("b", { properties: { type: ["Project"], owner: ["Lena Park"], status: ["Planned"], audience: ["Everyone", "New hires"] } }),
    item("c", { properties: null }),
    item("d"),
  ];

  it("offers what the list's pages carry, the usual ones first, never the type or the tags", () => {
    expect(rowPropertyKeys(rows, [])).toEqual(["status", "owner", "due", "audience"]);
    expect(rowPropertyKeys([], [])).toEqual([]);
    // A name too long to be remembered is not offered.
    expect(rowPropertyKeys([item("long", { properties: { ["k".repeat(65)]: ["1"], due: ["x"] } })], [])).toEqual(["due"]);
  });

  it("offers eight at most, and always the ones that are on", () => {
    const many = [item("m", { properties: Object.fromEntries("abcdefghijkl".split("").map((k) => [k, ["1"]])) })];
    expect(rowPropertyKeys(many, [])).toHaveLength(MENU_PROPS_MAX);
    expect(rowPropertyKeys(many, ["l", "gone"])).toEqual([..."abcdefgh".split(""), "l", "gone"]);
    expect(rowPropertyKeys(rows, ["status"])).toEqual(["status", "owner", "due", "audience"]);
  });

  it("a switch adds a property last or drops it, the oldest giving way past six", () => {
    expect(toggleRowProp([], "due")).toEqual(["due"]);
    expect(toggleRowProp(["due", "status"], "due")).toEqual(["status"]);
    expect(toggleRowProp(["a", "b", "c", "d", "e", "f"], "g")).toEqual(["b", "c", "d", "e", "f", "g"]);
  });

  it("reads a page's own values in the order switched on, skipping what the page lacks", () => {
    expect(rowProps(rows[0], ["due", "status", "audience"])).toEqual([
      { key: "due", value: "2026-12-08" },
      { key: "status", value: "In progress" },
    ]);
    expect(rowProps(rows[1], ["audience"])).toEqual([{ key: "audience", value: "Everyone, New hires" }]);
    expect(rowProps(rows[2], ["status"])).toEqual([]);
    expect(rowProps(rows[3], ["constructor", "status"])).toEqual([]);
    expect(rowProps(item("e", { properties: { status: [" ", ""] } }), ["status"])).toEqual([]);
    expect(rowProps(item("f", { properties: { status: [7 as unknown as string, "Done"] } }), ["status"])).toEqual([{ key: "status", value: "Done" }]);
  });

  it("draws them before the team and the tags, still two chips and the rest behind +N", () => {
    expect(rowChips("HR", ["policy"], undefined, rowProps(rows[0], ["due", "status"]))).toEqual({
      shown: [
        { text: "2026-12-08", kind: "prop", key: "due", short: false },
        { text: "In progress", kind: "prop", key: "status", short: false },
      ],
      more: 2,
      rest: "HR, policy",
    });
    expect(rowChips(null, [], 1, rowProps(rows[0], ["due", "status"]))).toEqual({
      shown: [{ text: "2026-12-08", kind: "prop", key: "due", short: false }],
      more: 1,
      rest: "status: In progress",
    });
  });
});
