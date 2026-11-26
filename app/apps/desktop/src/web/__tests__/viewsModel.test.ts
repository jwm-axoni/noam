import { describe, expect, it } from "vitest";
import {
  chooseGroupKey,
  cellText,
  commonFolder,
  defaultColumns,
  displayValue,
  dueOf,
  filterItems,
  groupKeys,
  keyLabel,
  lanesFor,
  laneStep,
  moveErrorText,
  newPageProps,
  nextSort,
  ownerOf,
  parseViewPrefs,
  planMove,
  propertyKeys,
  seedFrontmatter,
  shownColumns,
  sortItems,
  subtitle,
  verifiedCell,
  viewPrefsKey,
  keptLanes,
  valuesOf,
  withKeptLane,
  withMoved,
  DEFAULT_PREFS,
  DEFAULT_SORT,
  MAX_LANES,
  type ViewItem,
} from "../viewsModel";

const NOW = Date.UTC(2026, 10, 26);

function item(name: string, properties: Record<string, string[]> | null, extra: Partial<ViewItem> = {}): ViewItem {
  return {
    docId: `id-${name}`,
    relPath: `Projects/${name}.md`,
    excerpt: null,
    approval: "none",
    freshness: null,
    team: null,
    updatedAt: "2026-11-01T00:00:00.000Z",
    ownerName: null,
    properties,
    canEdit: true,
    ...extra,
  };
}

const rows = [
  item("Website redesign", { type: ["project"], status: ["In progress"], owner: ["Priya Nair"], due: ["2026-12-12"] }),
  item("Mobile app beta", { type: ["project"], status: ["Blocked"], owner: ["Sam Lee"], priority: ["High"] }),
  item("Help center", { type: ["project"], status: ["Done"], tags: ["docs", "support"] }),
  item("Wiki migration", { type: ["project"], status: ["Planned"], owner: ["Ana Ruiz"], due: ["2027-01-15"] }),
  item("Unsynced", null),
];

describe("columns", () => {
  it("puts the familiar keys first, hides plumbing, then the rest by frequency", () => {
    const keys = propertyKeys([
      ...rows,
      item("x", { budget: ["1"], color: ["red"], source_url: ["https://x"] }),
      item("y", { color: ["blue"] }),
    ]);
    expect(keys).toEqual(["status", "owner", "due", "priority", "tags", "color", "budget"]);
    expect(defaultColumns(rows)).toEqual(["status", "owner", "due", "priority"]);
  });

  it("joins list values and shows null for a missing cell", () => {
    expect(cellText(rows[2]!, "tags")).toBe("docs, support");
    expect(cellText(rows[2]!, "owner")).toBeNull();
    expect(cellText(rows[4]!, "status")).toBeNull();
  });

  it("keeps a person's picked columns only while the rows still carry them", () => {
    expect(shownColumns(rows, null)).toEqual(defaultColumns(rows));
    expect(shownColumns(rows, ["owner", "gone", "status"])).toEqual(["owner", "status"]);
  });

  it("labels keys as headers", () => {
    expect(keyLabel("due")).toBe("Due");
    expect(keyLabel("review_date")).toBe("Review date");
  });
});

describe("dates", () => {
  it("shows an ISO day short, with the year only when it is far off", () => {
    expect(displayValue("2026-12-12", NOW)).toBe("Dec 12");
    expect(displayValue("2027-01-15", NOW)).toBe("Jan 15");
    expect(displayValue("2028-03-01", NOW)).toBe("Mar 1, 2028");
    expect(displayValue("2025-06-01", NOW)).toBe("Jun 1, 2025");
    expect(displayValue("2026-13-01", NOW)).toBe("2026-13-01");
    expect(displayValue("Next week", NOW)).toBe("Next week");
    expect(dueOf(rows[0]!, NOW)).toBe("Dec 12");
    expect(dueOf(rows[1]!, NOW)).toBeNull();
  });
});

describe("sorting", () => {
  it("sorts by name by default and flips on a second click", () => {
    expect(sortItems(rows, DEFAULT_SORT).map((r) => r.docId)[0]).toBe("id-Help center");
    const desc = nextSort(DEFAULT_SORT, { kind: "name" });
    expect(desc.dir).toBe("desc");
    expect(sortItems(rows, desc)[0]!.docId).toBe("id-Wiki migration");
  });

  it("puts empty cells last in both directions", () => {
    const asc = sortItems(rows, { column: { kind: "property", key: "owner" }, dir: "asc" });
    expect(asc.map((r) => cellText(r, "owner"))).toEqual(["Ana Ruiz", "Priya Nair", "Sam Lee", null, null]);
    const desc = sortItems(rows, { column: { kind: "property", key: "owner" }, dir: "desc" });
    expect(desc.map((r) => cellText(r, "owner"))).toEqual(["Sam Lee", "Priya Nair", "Ana Ruiz", null, null]);
  });

  it("starts Updated newest first and a new property ascending", () => {
    expect(nextSort(DEFAULT_SORT, { kind: "updated" }).dir).toBe("desc");
    expect(nextSort({ column: { kind: "property", key: "owner" }, dir: "desc" }, { kind: "property", key: "status" }).dir).toBe("asc");
  });
});

describe("grouping and lanes", () => {
  it("offers single-valued, non-date keys carried by two or more pages", () => {
    expect(groupKeys(rows)).toEqual(["status", "owner"]);
    expect(chooseGroupKey(rows, "owner")).toBe("owner");
    expect(chooseGroupKey(rows, "tags")).toBe("status");
    expect(chooseGroupKey([rows[4]!], null)).toBeNull();
  });

  it("never offers a key the property write would refuse", () => {
    const odd = [item("a", { "État": ["x"], "noam_kind": ["y"] }), item("b", { "État": ["z"], "noam_kind": ["y"] })];
    expect(groupKeys(odd)).toEqual([]);
    expect(newPageProps({ type: "project", groupKey: "État", lane: "x" })).toEqual({ type: "project" });
  });

  it("keeps the board's key while one page still carries it, and skips cut-off values", () => {
    const two = [item("a", { status: ["Planned"] }), item("b", { status: ["Done"] }), item("c", {})];
    expect(chooseGroupKey(two, null)).toBe("status");
    const moved = withMoved(two, "id-a", "status", null);
    expect(groupKeys(moved)).toEqual([]);
    expect(chooseGroupKey(moved, "status")).toBe("status");
    expect(chooseGroupKey(withMoved(moved, "id-b", "status", null), "status")).toBeNull();
    const long = [item("a", { note: ["x".repeat(200)] }), item("b", { note: ["y"] })];
    expect(groupKeys(long)).toEqual([]);
  });

  it("refuses a key with too many values for a board", () => {
    const many = Array.from({ length: MAX_LANES + 1 }, (_, i) => item(`p${i}`, { code: [`v${i}`] }));
    expect(groupKeys(many)).toEqual([]);
  });

  it("orders lanes like a workflow, merges case, and ends with a No lane", () => {
    const lanes = lanesFor([...rows, item("Lower", { status: ["done"] })], "status");
    expect(lanes.map((l) => l.label)).toEqual(["Planned", "In progress", "Blocked", "Done", "No status"]);
    expect(lanes[3]!.items.map((i) => i.docId)).toEqual(["id-Help center", "id-Lower"]);
    expect(lanes[4]!.value).toBeNull();
  });

  it("steps a lane left or right and stops at the ends", () => {
    const lanes = lanesFor(rows, "status");
    expect(laneStep(lanes, 0, -1)).toBeNull();
    expect(laneStep(lanes, 0, 1)).toBe(1);
    expect(laneStep(lanes, lanes.length - 1, 1)).toBeNull();
  });
});

describe("moving a card", () => {
  it("writes the new value, or null for the No lane", () => {
    expect(planMove(rows[0]!, "status", "Done")).toEqual({ ok: true, docId: "id-Website redesign", key: "status", value: "Done" });
    expect(planMove(rows[0]!, "status", null)).toEqual({ ok: true, docId: "id-Website redesign", key: "status", value: null });
  });

  it("refuses a read-only page, an unsynced page and a list value, and ignores a same-lane drop", () => {
    expect(planMove({ ...rows[0]!, canEdit: false }, "status", "Done")).toMatchObject({ ok: false });
    expect(planMove(rows[4]!, "status", "Done")).toMatchObject({ ok: false });
    expect(planMove(rows[2]!, "tags", "x")).toMatchObject({ ok: false, reason: "This page has more than one tags." });
    expect(planMove(rows[0]!, "status", "in progress")).toEqual({ ok: false, reason: "" });
  });

  it("paints the move ahead of the write", () => {
    const moved = withMoved(rows, "id-Website redesign", "status", "Done");
    expect(moved[0]!.properties!.status).toEqual(["Done"]);
    expect(rows[0]!.properties!.status).toEqual(["In progress"]);
    const cleared = withMoved(rows, "id-Website redesign", "status", null);
    expect(cleared[0]!.properties).not.toHaveProperty("status");
  });

  it("puts a refused write in plain words", () => {
    expect(moveErrorText("no_write_access")).toMatch(/can read/);
    expect(moveErrorText("unsupported_value")).toMatch(/Open the page/);
    expect(moveErrorText(undefined)).toBe("Couldn't move the card. Try again.");
  });
});

describe("cells and toolbar", () => {
  it("shows the verified badge's words", () => {
    expect(verifiedCell({ ...rows[0]!, approval: "approved", approvedAt: "2026-11-20T10:00:00.000Z" }, NOW)).toEqual({
      text: "Verified · Nov 20",
      tone: "verified",
    });
    expect(verifiedCell({ ...rows[0]!, approval: "approved", freshness: "overdue" }, NOW).tone).toBe("overdue");
    expect(verifiedCell(rows[0]!, NOW)).toEqual({ text: "—", tone: "none" });
  });

  it("names the owner property, else the creator", () => {
    expect(ownerOf(rows[0]!)).toBe("Priya Nair");
    expect(ownerOf({ ...rows[2]!, ownerName: "Jo" })).toBe("Jo");
  });

  it("filters on the name and every value", () => {
    expect(filterItems(rows, "").length).toBe(5);
    expect(filterItems(rows, "priya").map((r) => r.docId)).toEqual(["id-Website redesign"]);
    expect(filterItems(rows, "help docs").map((r) => r.docId)).toEqual(["id-Help center"]);
  });

  it("writes the subtitle", () => {
    expect(subtitle(9, "table", { type: "project" })).toBe("9 pages · type: project");
    expect(subtitle(1, "board", { type: "project", groupKey: "status" })).toBe("1 page · grouped by Status");
  });
});

describe("new pages", () => {
  it("starts with the list's type and the lane it was made in", () => {
    expect(newPageProps({ type: "project", groupKey: "status", lane: "Planned" })).toEqual({ type: "project", status: "Planned" });
    expect(newPageProps({ type: null, groupKey: "status", lane: null })).toEqual({});
  });

  it("seeds frontmatter, quoting only what YAML would misread", () => {
    expect(seedFrontmatter({})).toBe("");
    expect(seedFrontmatter({ type: "project", status: "In progress" })).toBe("---\ntype: project\nstatus: In progress\n---\n");
    expect(seedFrontmatter({ a: "yes", b: "12", c: "x: y", d: "#tag" })).toBe('---\na: "yes"\nb: "12"\nc: "x: y"\nd: "#tag"\n---\n');
    expect(seedFrontmatter({ a: "0x10", b: "0o7", c: ".inf", d: "Won't fix", e: "2026-12-12", f: "2026-13-45" })).toBe(
      '---\na: "0x10"\nb: "0o7"\nc: ".inf"\nd: "Won\'t fix"\ne: 2026-12-12\nf: "2026-13-45"\n---\n',
    );
  });

  it("puts a new page where most of the list lives", () => {
    expect(commonFolder(rows)).toBe("Projects");
    expect(commonFolder([item("a", {}, { relPath: "a.md" })])).toBe("");
    expect(commonFolder([])).toBe("");
  });
});

describe("prefs", () => {
  it("reads stored prefs defensively", () => {
    expect(viewPrefsKey("v1", "type:project")).toBe("noam.web.view.v1.type:project");
    expect(parseViewPrefs(null)).toEqual(DEFAULT_PREFS);
    expect(parseViewPrefs({ mode: "board", columns: ["status"], groupKey: "owner" })).toEqual({
      mode: "board",
      columns: ["status"],
      groupKey: "owner",
    });
    expect(parseViewPrefs({ mode: "grid", columns: [1], groupKey: "" })).toEqual(DEFAULT_PREFS);
  });
});

describe("kept lanes", () => {
  it("keeps an emptied or added lane in workflow order", () => {
    const moved = withMoved(rows, "id-Wiki migration", "status", "Done");
    expect(lanesFor(moved, "status").map((l) => l.label)).toEqual(["In progress", "Blocked", "Done", "No status"]);
    const kept = lanesFor(moved, "status", ["Planned", "QA", "done"]);
    expect(kept.map((l) => [l.label, l.items.length])).toEqual([
      ["Planned", 0],
      ["In progress", 1],
      ["Blocked", 1],
      ["Done", 2],
      ["QA", 0],
      ["No status", 1],
    ]);
  });
});

describe("property names that are Object members", () => {
  // One page has `constructor`, the other doesn't: the other must read as "no value".
  const pages = [item("A", { constructor: ["Planned"], status: ["Done"] }), item("B", { status: ["Planned"] })];

  it("reads only a page's own keys", () => {
    expect(valuesOf(pages[1]!, "constructor")).toBeUndefined();
    expect(valuesOf(pages[1]!, "toString")).toBeUndefined();
    expect(valuesOf(pages[0]!, "constructor")).toEqual(["Planned"]);
    expect(cellText(pages[1]!, "constructor")).toBeNull();
  });

  it("groups, lanes and moves without throwing", () => {
    expect(() => groupKeys(pages)).not.toThrow();
    expect(() => chooseGroupKey(pages, "constructor")).not.toThrow();
    const lanes = lanesFor(pages, "constructor");
    expect(lanes.map((l) => [l.label, l.items.length])).toEqual([
      ["Planned", 1],
      ["No constructor", 1],
    ]);
    expect(planMove(pages[1]!, "constructor", "Planned")).toEqual({ ok: true, docId: pages[1]!.docId, key: "constructor", value: "Planned" });
  });

  it("keeps lanes under an Object-member key without reading the prototype", () => {
    for (const key of ["constructor", "toString", "__proto__"]) {
      expect(keptLanes({}, key)).toEqual([]);
      const kept = withKeptLane({}, key, "Planned");
      expect(keptLanes(kept, key)).toEqual(["Planned"]);
      expect(withKeptLane(kept, key, "planned")).toBe(kept);
      expect(() => lanesFor(pages, key, keptLanes({}, key))).not.toThrow();
    }
  });

  it("keeps a moved __proto__ key as an own key", () => {
    const moved = withMoved([item("C", {})], item("C", {}).docId, "__proto__", "x");
    expect(valuesOf(moved[0]!, "__proto__")).toEqual(["x"]);
  });
});
