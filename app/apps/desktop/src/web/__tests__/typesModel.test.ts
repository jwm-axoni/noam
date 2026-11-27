import { describe, expect, it } from "vitest";
import type { PageType } from "../../lib/sidebarTypes";
import { typeRows } from "../sidebarModel";
import {
  addRow,
  canSaveType,
  changeRow,
  draftOfType,
  previewLines,
  propertiesProblem,
  removeRow,
  TYPE_PROPERTIES_MAX,
  typeDefOf,
  typeError,
  typeIntro,
  typeKeyOf,
  typeNameProblem,
  typeSeedKeys,
  typeSummary,
  wireProperties,
  withArticle,
  withEmptyTypes,
} from "../typesModel";
import { seedFrontmatter } from "../viewsModel";

const MEETING: PageType = {
  key: "meeting",
  name: "Meeting",
  properties: [
    { key: "date", kind: "date", required: true },
    { key: "participants", kind: "people", required: true },
    { key: "Related to", kind: "pages", required: false },
  ],
};

describe("the type window's draft", () => {
  it("opens on a set-up type's properties, and on one empty row otherwise", () => {
    const d = draftOfType(MEETING);
    expect(d.name).toBe("Meeting");
    expect(d.rows.map((r) => [r.key, r.kind, r.required])).toEqual([
      ["date", "date", true],
      ["participants", "people", true],
      ["Related to", "pages", false],
    ]);
    expect(draftOfType(null).rows).toEqual([{ id: 1, key: "", kind: "text", required: false }]);
    expect(draftOfType(null, "Policy").name).toBe("Policy");
  });

  it("adds, changes and removes rows by id, up to the cap", () => {
    let d = addRow(draftOfType(MEETING));
    expect(d.rows).toHaveLength(4);
    expect(d.rows[3]).toEqual({ id: 4, key: "", kind: "text", required: false });
    d = changeRow(d, 4, { key: " Tags ", kind: "tags" });
    d = removeRow(d, 2);
    expect(wireProperties(d.rows)).toEqual([
      { key: "date", kind: "date", required: true },
      { key: "Related to", kind: "pages", required: false },
      { key: "Tags", kind: "tags", required: false },
    ]);
    // A row nobody named is not sent, and a new row never reuses an id.
    expect(addRow(d).rows.slice(-1)[0]?.id).toBe(5);
    expect(wireProperties(addRow(d).rows)).toHaveLength(3);
    let full = draftOfType(null);
    for (let i = 0; i < 40; i++) full = addRow(full);
    expect(full.rows).toHaveLength(TYPE_PROPERTIES_MAX);
  });

  it("checks a new type's name, and leaves an edited type's name alone", () => {
    expect(typeNameProblem("  ", [], false)).toMatch(/Give the type a name/);
    expect(typeNameProblem("x".repeat(41), [], false)).toMatch(/40 characters/);
    // Lowercasing can make the stored key longer than the name.
    expect(typeNameProblem("İ".repeat(21), [], false)).toMatch(/40 characters/);
    expect(typeNameProblem("İ".repeat(20), [], false)).toBeNull();
    expect(typeNameProblem("a: b", [], false)).toMatch(/starts with a letter or number/);
    expect(typeNameProblem("meeting ", ["Meeting"], false)).toMatch(/already a type/);
    expect(typeNameProblem("Meeting notes", ["Meeting"], false)).toBeNull();
    expect(typeNameProblem("Meeting", ["Meeting"], true)).toBeNull();
    expect(typeKeyOf("  Meeting Notes ")).toBe("meeting notes");
    expect(canSaveType(draftOfType(null))).toBe(false);
    expect(canSaveType(draftOfType(null, "Idea"))).toBe(true);
  });

  it("refuses property names the server would", () => {
    const rows = (keys: string[]) => keys.map((key, i) => ({ id: i + 1, key, kind: "text" as const, required: false }));
    expect(propertiesProblem(rows(["date", "Related to", ""]))).toBeNull();
    expect(propertiesProblem(rows(["type"]))).toMatch(/keeps for itself/);
    expect(propertiesProblem(rows(["noam_icon"]))).toMatch(/keeps for itself/);
    expect(propertiesProblem(rows(["date", "Date"]))).toMatch(/listed twice/);
    expect(propertiesProblem(rows(["a:b"]))).toMatch(/can't be a property's name/);
    expect(propertiesProblem(rows(["9lives"]))).toMatch(/can't be a property's name/);
  });
});

describe("the words in the window", () => {
  it("the line under the title names the type and what a page says", () => {
    expect(typeIntro("Meeting")).toEqual({
      lead: "A page becomes a Meeting when it says",
      code: "type: meeting",
      rest: ", or when it has the required properties below. Agents set the type when they create a page.",
    });
    expect(typeIntro(" Idea ").lead).toBe("A page becomes an Idea when it says");
    expect(typeIntro("").lead).toBe("A page becomes this type when it says");
    expect(withArticle("Onboarding")).toBe("an Onboarding");
  });

  it("the two dashed lines follow how many properties are required", () => {
    const d = draftOfType(MEETING);
    expect(previewLines("Meeting", d.rows, { filed: 38, partial: 3 })).toEqual({
      lines: [
        { mark: "yes", text: "Has both required properties → filed as Meeting", count: "38 pages" },
        { mark: "maybe", text: "Has only some of them → not filed; new ones wait in the Inbox", count: "3 pages" },
      ],
    });
    // Still counting: the words are there, the numbers are not.
    expect(previewLines("Meeting", d.rows, null)).toEqual({
      lines: [
        { mark: "yes", text: "Has both required properties → filed as Meeting", count: "" },
        { mark: "maybe", text: "Has only some of them → not filed; new ones wait in the Inbox", count: "" },
      ],
    });
    const one = changeRow(d, 2, { required: false });
    expect(previewLines("Meeting", one.rows, { filed: 1, partial: 0 })).toEqual({
      lines: [{ mark: "yes", text: "Has the required property → filed as Meeting", count: "1 page" }],
    });
    // With one required property a page can only miss out by fitting another type as well.
    expect(previewLines("Meeting", one.rows, { filed: 0, partial: 2 })).toEqual({
      lines: [
        { mark: "yes", text: "Has the required property → filed as Meeting", count: "No pages" },
        { mark: "maybe", text: "Fits another type just as well → not filed", count: "2 pages" },
      ],
    });
    const three = changeRow(d, 3, { required: true });
    expect((previewLines("Meeting", three.rows, null) as { lines: { text: string }[] }).lines[0].text).toBe(
      "Has all 3 required properties → filed as Meeting",
    );
    const none = changeRow(one, 1, { required: false });
    expect(previewLines("Meeting", none.rows, null)).toEqual({
      hint: "Mark a property as required, and a page that has it is filed here without anyone setting its type.",
    });
  });

  it("puts a refusal in plain words by its code", () => {
    expect(typeError("save", { status: 403, body: { code: "not_admin" } })).toMatch(/owner or admin/);
    expect(typeError("save", { status: 400, body: { code: "too_many_types" } })).toMatch(/as many types/);
    expect(typeError("save", { status: 400, body: { code: "duplicate_property" } })).toMatch(/twice/);
    expect(typeError("delete", { status: 404, body: { code: "type_not_found" } })).toMatch(/no longer there/);
    expect(typeError("save", new Error("offline"))).toBe("Couldn't save the type. Try again.");
    expect(typeError("delete", null)).toBe("Couldn't delete the type. Try again.");
  });
});

describe("types in the sidebar and the list", () => {
  it("lists a set-up type no page has yet, after the ones pages have", () => {
    const counts = [
      { value: "Policy", count: 7 },
      { value: "meeting", count: 2 },
    ];
    const idea: PageType = { key: "idea", name: "Idea", properties: [] };
    expect(withEmptyTypes(counts, [MEETING, idea])).toEqual([...counts, { value: "Idea", count: 0 }]);
    expect(withEmptyTypes(counts, null)).toEqual(counts);
    expect(typeRows(counts, [MEETING, idea]).map((r) => r.label)).toEqual(["Policies", "Meetings", "Ideas"]);
    // Without the set-up types a row needs a page, as before.
    expect(typeRows([...counts, { value: "Idea", count: 0 }]).map((r) => r.label)).toEqual(["Policies", "Meetings"]);
  });

  it("finds a list's set-up type whatever its case, and says what files a page under it", () => {
    expect(typeDefOf("meeting", [MEETING])).toBe(MEETING);
    expect(typeDefOf(" MEETING ", [MEETING])).toBe(MEETING);
    expect(typeDefOf("Policy", [MEETING])).toBeNull();
    expect(typeDefOf("Meeting", null)).toBeNull();
    expect(typeSummary(MEETING)).toEqual({ lead: "Filed by", value: "date, participants" });
    expect(typeSummary({ ...MEETING, properties: [{ key: "summary", kind: "text", required: false }] })).toEqual({ lead: "1 property", value: "" });
    expect(typeSummary({ ...MEETING, properties: [] })).toEqual({ lead: "No properties yet", value: "" });
    expect(typeSummary(null)).toBeNull();
  });

  it("a new page of a type starts with the type's properties as empty fields", () => {
    expect(typeSeedKeys(MEETING, ["type"])).toEqual(["date", "participants", "Related to"]);
    expect(typeSeedKeys(MEETING, ["type", "Date"])).toEqual(["participants", "Related to"]);
    expect(typeSeedKeys(null)).toEqual([]);
    expect(seedFrontmatter({ type: "Meeting" }, typeSeedKeys(MEETING, ["type"]))).toBe(
      "---\ntype: Meeting\ndate:\nparticipants:\nRelated to:\n---\n",
    );
    expect(seedFrontmatter({}, [])).toBe("");
    expect(seedFrontmatter({ type: "Meeting" })).toBe("---\ntype: Meeting\n---\n");
  });
});
