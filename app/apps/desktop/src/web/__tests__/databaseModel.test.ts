import { describe, expect, it } from "vitest";
import type { PageType } from "../../lib/sidebarTypes";
import { textOf, type CoverOp, type CoverPlan } from "../coverModel";
import {
  DEFAULT_LOOK,
  databaseColumns,
  databaseSeed,
  databaseTypeProblem,
  folderOf,
  lookChanges,
  lookPrefsJson,
  lookPrefsKey,
  mergeLook,
  offeredColumns,
  parseColumns,
  parseLookPrefs,
  parseSort,
  planSetLook,
  planSetType,
  readDatabase,
  rowSeedKeys,
  sortChoices,
  sortLabel,
  sortText,
  typeChoices,
  typeLabel,
  type DatabaseLook,
} from "../databaseModel";
import type { ViewItem } from "../viewsModel";

function apply(text: string, plan: CoverPlan): string {
  if (!plan.ok) throw new Error(plan.reason);
  return plan.ops.reduce((t: string, op: CoverOp) => t.slice(0, op.index) + op.insert + t.slice(op.index + op.deleteLength), text);
}

function item(name: string, properties: Record<string, string[]> | null): ViewItem {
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
  } as ViewItem;
}

const PROJECT: PageType = {
  key: "project",
  name: "Project",
  properties: [
    { key: "status", kind: "text", required: true },
    { key: "owner", kind: "people", required: false },
    { key: "due", kind: "date", required: false },
  ],
};

const PAGE = [
  "---",
  "noam_kind: database",
  "noam_presentation_version: 1",
  "noam_icon: lucide:table",
  "noam_database_type: Project",
  "noam_database_view: board",
  'noam_database_columns: "status, owner, due"',
  "noam_database_group: status",
  'noam_database_sort: "-due"',
  "---",
  "Everything that is running.",
  "",
].join("\n");

describe("reading a database page", () => {
  it("reads the settings the server and agents write", () => {
    expect(readDatabase(textOf(PAGE))).toEqual({
      type: "Project",
      view: "board",
      columns: ["status", "owner", "due"],
      group: "status",
      sort: { column: { kind: "property", key: "due" }, dir: "desc" },
    });
  });

  it("is not a database without the kind, and opens as a table with nothing else said", () => {
    expect(readDatabase(textOf("---\ntype: project\n---\nText"))).toBeNull();
    expect(readDatabase(textOf("Just text"))).toBeNull();
    expect(readDatabase(textOf("---\nnoam_kind: board\n---\n"))).toBeNull();
    expect(readDatabase(textOf("---\nnoam_kind: database\n---\n"))).toEqual({ type: null, ...DEFAULT_LOOK });
  });

  it("falls back on settings it does not know instead of failing", () => {
    const db = readDatabase(
      textOf("---\nnoam_kind: database\nnoam_database_view: calendar\nnoam_database_group: noam_icon\nnoam_database_sort: -noam_cover\nnoam_database_columns: [status, Status, type, noam_kind, due]\n---\n"),
    );
    expect(db).toEqual({ type: null, view: "table", columns: ["status", "due"], group: null, sort: DEFAULT_LOOK.sort });
  });

  it("reads columns and sorts a person could type by hand", () => {
    expect(parseColumns(" status ,owner,, due ")).toEqual(["status", "owner", "due"]);
    expect(parseColumns(null)).toBeNull();
    expect(parseColumns(Array.from({ length: 20 }, (_, i) => `c${i}`).join(","))).toHaveLength(12);
    expect(parseSort("Name")).toEqual({ column: { kind: "name" }, dir: "asc" });
    expect(parseSort("-updated")).toEqual({ column: { kind: "updated" }, dir: "desc" });
    expect(parseSort("-")).toEqual(DEFAULT_LOOK.sort);
    expect(sortText({ column: { kind: "property", key: "due" }, dir: "desc" })).toBe("-due");
    expect(sortText(DEFAULT_LOOK.sort)).toBe("name");
  });
});

describe("saving a look into the page", () => {
  it("writes only what changed, as one plan, and keeps the description", () => {
    const next = apply(PAGE, planSetLook(textOf(PAGE), { view: "table", sort: { column: { kind: "property", key: "status" }, dir: "asc" } }));
    expect(readDatabase(textOf(next))).toMatchObject({ view: "table", group: "status", columns: ["status", "owner", "due"] });
    expect(readDatabase(textOf(next))?.sort).toEqual({ column: { kind: "property", key: "status" }, dir: "asc" });
    expect(next.endsWith("---\nEverything that is running.\n")).toBe(true);
    expect(next).toContain("noam_database_type: Project\n");
  });

  it("drops the sort line when the sort is the default again", () => {
    const next = apply(PAGE, planSetLook(textOf(PAGE), { sort: DEFAULT_LOOK.sort }));
    expect(next).not.toContain("noam_database_sort");
  });

  it("points a database at a type", () => {
    const seed = databaseSeed(null);
    expect(readDatabase(textOf(seed))).toEqual({ type: null, ...DEFAULT_LOOK });
    const next = apply(seed, planSetType(textOf(seed), " Meeting "));
    expect(readDatabase(textOf(next))?.type).toBe("Meeting");
  });

  it("a new database's text says what it is, with the icon readers expect", () => {
    const seed = databaseSeed("Project");
    expect(seed.startsWith("---\nnoam_kind: database\nnoam_presentation_version: 1\nnoam_icon: lucide:table\n")).toBe(true);
    expect(seed.endsWith("---\n")).toBe(true);
    expect(readDatabase(textOf(seed))).toEqual({ type: "Project", ...DEFAULT_LOOK });
    // A type a YAML reader would take for something else is still read back as its name.
    expect(readDatabase(textOf(databaseSeed("2026")))?.type).toBe("2026");
  });
});

describe("what one person clicked", () => {
  const page: DatabaseLook = { view: "table", columns: ["status", "due"], group: "status", sort: DEFAULT_LOOK.sort };

  it("is kept per database and read back carefully", () => {
    expect(lookPrefsKey("abc")).toBe("noam.web.database.abc");
    expect(parseLookPrefs(null)).toEqual({});
    expect(parseLookPrefs({ view: "calendar", columns: "status", group: 3, sort: 9 })).toEqual({});
    const mine = parseLookPrefs(JSON.parse(lookPrefsJson({ view: "board", columns: ["owner"], group: "owner", sort: { column: { kind: "updated" }, dir: "desc" } })));
    expect(mine).toEqual({ view: "board", columns: ["owner"], group: "owner", sort: { column: { kind: "updated" }, dir: "desc" } });
  });

  it("sits over the page's own look", () => {
    expect(mergeLook(page, {})).toEqual(page);
    expect(mergeLook(page, { view: "board" })).toEqual({ ...page, view: "board" });
  });

  it("offers Save for everyone only for what differs from the page", () => {
    expect(lookChanges(page, {})).toEqual({});
    expect(lookChanges(page, { view: "table", columns: ["status", "due"], group: "status", sort: DEFAULT_LOOK.sort })).toEqual({});
    expect(lookChanges(page, { view: "board", columns: ["due", "status"] })).toEqual({ view: "board", columns: ["due", "status"] });
  });
});

describe("columns, sort and a new row", () => {
  const rows = [item("a", { status: ["Planned"], owner: ["Ana"], budget: ["10"] }), item("b", { status: ["Done"], due: ["2026-12-01"] })];

  it("shows the picked properties, else the type's own, else what the rows carry", () => {
    expect(databaseColumns(["due"], PROJECT, rows)).toEqual(["due"]);
    expect(databaseColumns([], PROJECT, rows)).toEqual([]);
    expect(databaseColumns(null, PROJECT, rows)).toEqual(["status", "owner", "due"]);
    expect(databaseColumns(null, null, rows)).toContain("status");
  });

  it("offers the shown ones first, then the type's, then the rows', each once and never the type", () => {
    expect(offeredColumns(["due"], PROJECT, [...rows, item("c", { type: ["project"], Status: ["x"] })])).toEqual(["due", "status", "owner", "budget"]);
  });

  it("names the sort and lists what can be sorted by", () => {
    expect(sortLabel(DEFAULT_LOOK.sort)).toBe("Name");
    expect(sortLabel({ column: { kind: "property", key: "due" }, dir: "asc" })).toBe("Due");
    const labels = sortChoices(["status"], { column: { kind: "property", key: "due" }, dir: "asc" }).map((c) => c.label);
    expect(labels).toEqual(["Name", "Status", "Due", "Updated"]);
  });

  it("starts a new row with the type's properties, minus what the row is given", () => {
    expect(rowSeedKeys(PROJECT, ["budget"], ["status"])).toEqual(["owner", "due"]);
    expect(rowSeedKeys(null, ["status", "type", "budget"], ["Status"])).toEqual(["budget"]);
    expect(folderOf("Engineering/Projects tracker.md")).toBe("Engineering");
    expect(folderOf("Tracker.md")).toBe("");
  });

  it("checks a typed type and lists the ones to pick from", () => {
    expect(databaseTypeProblem("  ")).toMatch(/which pages/);
    expect(databaseTypeProblem("x".repeat(41))).toMatch(/40 characters/);
    expect(databaseTypeProblem("-bad")).toMatch(/starts with/);
    expect(databaseTypeProblem("Meeting notes")).toBeNull();
    // Any name a set-up type can have: letters of every script, not only A to Z.
    expect(databaseTypeProblem("Réunion")).toBeNull();
    expect(databaseTypeProblem("会議")).toBeNull();
    expect(typeChoices([PROJECT], ["project", "meeting", " "])).toEqual(["Project", "meeting"]);
    expect(typeChoices(null, [])).toEqual([]);
    expect(typeLabel("project")).toBe("Project");
    expect(typeLabel("Meeting notes")).toBe("Meeting notes");
    expect(typeLabel("")).toBe("");
  });
});
