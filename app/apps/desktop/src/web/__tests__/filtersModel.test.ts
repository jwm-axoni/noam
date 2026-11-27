import { describe, expect, it } from "vitest";
import type { FilterOptions, SavedFilter } from "../../lib/sidebarTypes";
import {
  addRule,
  canSaveFilter,
  draftOf,
  fieldHasValues,
  filterError,
  filterNameProblem,
  matchLine,
  opOptions,
  ruleLine,
  valueOptions,
  wireRules,
  withField,
} from "../filtersModel";
import { isCollapsed, listKey, listQuery, listTitle, parseSelection, rememberedSelection, restoreSelection } from "../sidebarModel";
import { listInSpace, scopedListQuery, type Space } from "../spacesModel";

const options: FilterOptions = {
  types: ["Policy", "Meeting"],
  tags: ["hr"],
  teams: [{ id: "g-hr", name: "HR" }],
  owners: [{ id: "u-priya", name: "Priya Nair" }],
};
const none: FilterOptions = { types: [], tags: [], teams: [], owners: [] };

describe("the New filter window", () => {
  it("starts with one rule and adds the next field nobody used", () => {
    const draft = draftOf(null, options);
    expect(draft).toEqual({ id: null, name: "", rules: [{ key: 1, field: "type", op: "is", value: "Policy" }] });
    const three = addRule(addRule(draft.rules, options), options);
    expect(three.map((r) => [r.field, r.op, r.value])).toEqual([
      ["type", "is", "Policy"],
      ["team", "is", "g-hr"],
      ["tag", "is", "hr"],
    ]);
    expect(new Set(three.map((r) => r.key)).size).toBe(3);
    // Eight rules at most.
    let rules = draft.rules;
    for (let i = 0; i < 12; i++) rules = addRule(rules, options);
    expect(rules).toHaveLength(8);
  });

  it("skips a field with nothing to pick, and falls back to Status", () => {
    expect(fieldHasValues("team", none)).toBe(false);
    expect(fieldHasValues("status", none)).toBe(true);
    // Owner always offers "Me".
    expect(draftOf(null, none).rules).toEqual([{ key: 1, field: "status", op: "is", value: "needs_review" }]);
    expect(addRule(draftOf(null, none).rules, none)[1].field).toBe("owner");
  });

  it("starts a rule over when its field changes", () => {
    const rule = { key: 4, field: "type" as const, op: "is_not" as const, value: "Meeting" };
    expect(withField(rule, "type", options)).toBe(rule);
    expect(withField(rule, "updated", options)).toEqual({ key: 4, field: "updated", op: "within", value: "7d" });
    expect(withField(rule, "team", none)).toEqual({ key: 4, field: "team", op: "is", value: "" });
    expect(opOptions("updated").map((o) => o.label)).toEqual(["in the last"]);
    expect(opOptions("tag").map((o) => o.label)).toEqual(["is", "is not"]);
  });

  it("always lists a stored rule's own value", () => {
    expect(valueOptions({ field: "owner", value: "me" }, options).map((o) => o.label)).toEqual(["Me", "Priya Nair"]);
    // A team that is gone, with and without the name it came with.
    expect(valueOptions({ field: "team", value: "g-old", label: "Sales" }, options).slice(-1)[0]).toEqual({ value: "g-old", label: "Sales" });
    expect(valueOptions({ field: "team", value: "g-old", label: null }, options).slice(-1)[0]?.label).toBe("A team that is gone");
    expect(valueOptions({ field: "type", value: "Memo" }, options).map((o) => o.value)).toEqual(["Policy", "Meeting", "Memo"]);
    expect(valueOptions({ field: "team", value: "" }, none)).toEqual([]);
  });

  it("opens a stored filter as it is and sends back only what is picked", () => {
    const stored: SavedFilter = {
      id: "f1",
      name: "HR policies to review",
      rules: [
        { field: "type", op: "is", value: "Policy", label: null },
        { field: "team", op: "is", value: "g-hr", label: "HR" },
      ],
    };
    const draft = draftOf(stored, options);
    expect(draft.id).toBe("f1");
    expect(draft.rules.map((r) => r.key)).toEqual([1, 2]);
    expect(wireRules([...draft.rules, { key: 3, field: "tag", op: "is", value: "" }])).toEqual([
      { field: "type", op: "is", value: "Policy" },
      { field: "team", op: "is", value: "g-hr" },
    ]);
    expect(canSaveFilter(draft)).toBe(true);
    expect(canSaveFilter({ ...draft, name: "  " })).toBe(false);
    expect(canSaveFilter({ ...draft, rules: [] })).toBe(false);
    expect(canSaveFilter({ ...draft, rules: [{ key: 1, field: "tag", op: "is", value: "" }] })).toBe(false);
  });

  it("checks the name before anything is sent", () => {
    const taken = ["My drafts", "HR policies"];
    expect(filterNameProblem("  ", taken)).toBe("Give the filter a name.");
    expect(filterNameProblem("x".repeat(61), taken)).toBe("A name can be 60 characters at most.");
    expect(filterNameProblem("my DRAFTS ", taken)).toBe("You already have a filter with that name.");
    // Its own name is not taken.
    expect(filterNameProblem("My drafts", taken, "My drafts")).toBeNull();
    expect(filterNameProblem("Meetings this month", taken)).toBeNull();
  });

  it("says how many pages match", () => {
    expect(matchLine(null)).toBe("");
    expect(matchLine(0)).toBe("No pages match");
    expect(matchLine(1)).toBe("1 page matches");
    expect(matchLine(3)).toBe("3 pages match");
    expect(matchLine(1284)).toBe("1,284 pages match");
  });

  it("puts a refusal in plain words by its code", () => {
    expect(filterError("save", { status: 409, body: { code: "name_taken" } })).toBe("You already have a filter with that name.");
    expect(filterError("save", { status: 400, body: { code: "unknown_team" } })).toContain("teams");
    expect(filterError("save", { status: 400, body: { code: "too_many_filters" } })).toContain("Delete one first");
    expect(filterError("delete", { status: 404, body: { code: "filter_not_found" } })).toBe("This filter is no longer there.");
    expect(filterError("save", new Error("boom"))).toBe("Couldn't save the filter. Try again.");
    expect(filterError("delete", null)).toBe("Couldn't delete the filter. Try again.");
    expect(filterError("load", null)).toBe("Couldn't load what you can filter by. Try again.");
  });
});

describe("a filter in the View menu and the sidebar", () => {
  it("reads a rule out as a quiet lead and the value", () => {
    expect(ruleLine({ field: "type", op: "is", value: "Policy" })).toEqual({ lead: "Type is", value: "Policy" });
    expect(ruleLine({ field: "team", op: "is", value: "g-hr", label: "HR" })).toEqual({ lead: "Team is", value: "HR" });
    expect(ruleLine({ field: "status", op: "is", value: "needs_review" })).toEqual({ lead: "Status is", value: "Needs review" });
    expect(ruleLine({ field: "tag", op: "is_not", value: "hr" })).toEqual({ lead: "Tag is not", value: "hr" });
    // A type reads capitalised; the value sent to the server is untouched.
    expect(ruleLine({ field: "type", op: "is", value: "policy" })).toEqual({ lead: "Type is", value: "Policy" });
    expect(valueOptions({ field: "type", value: "" }, { ...options, types: ["policy"] })).toEqual([{ value: "policy", label: "Policy" }]);
    expect(ruleLine({ field: "owner", op: "is", value: "me" })).toEqual({ lead: "Owner is", value: "me" });
    expect(ruleLine({ field: "owner", op: "is", value: "u1", label: null })).toEqual({ lead: "Owner is", value: "someone who left" });
    expect(ruleLine({ field: "team", op: "is", value: "g1", label: null })).toEqual({ lead: "Team is", value: "a team that is gone" });
    expect(ruleLine({ field: "updated", op: "within", value: "30d" })).toEqual({ lead: "Updated in the last", value: "30 days" });
  });

  it("starts the Filters group open", () => {
    expect(isCollapsed({}, "filters")).toBe(false);
    expect(isCollapsed({ filters: true }, "filters")).toBe(true);
    expect(isCollapsed({}, "starred")).toBe(true);
  });

  it("is a list like any other, and stays inside a space", () => {
    const list = { kind: "filter" as const, id: "f1", name: "HR policies to review" };
    expect(listKey(list)).toBe("filter:f1");
    expect(listTitle(list)).toBe("HR policies to review");
    expect(listQuery(list)).toEqual({ filterId: "f1" });
    expect(parseSelection(JSON.parse(JSON.stringify(list)))).toEqual(list);
    expect(parseSelection({ kind: "filter", id: "", name: "x" })).toBeNull();
    // Remembered with whose it is: another account on this browser never sees its name.
    const kept = JSON.parse(JSON.stringify(rememberedSelection(list, "u-priya")));
    expect(kept).toEqual({ ...list, by: "u-priya" });
    expect(restoreSelection(kept, "u-priya")).toEqual(list);
    expect(restoreSelection(kept, "u-omar")).toEqual({ kind: "all" });
    expect(restoreSelection(list, "u-priya")).toEqual({ kind: "all" });
    // Every other list is the same for whoever signs in.
    expect(rememberedSelection({ kind: "type", value: "Policy" }, "u-priya")).toEqual({ kind: "type", value: "Policy" });
    expect(restoreSelection({ kind: "type", value: "Policy" }, "u-omar")).toEqual({ kind: "type", value: "Policy" });
    expect(restoreSelection(null, "u-omar")).toBeNull();
    const team = { kind: "team", key: "team:g1", name: "HR", groupId: "g1", roots: [] } as unknown as Space;
    expect(scopedListQuery(team, list)).toEqual({ filterId: "f1", teamGroupId: "g1" });
    expect(listInSpace(team, list)).toEqual(list);
  });
});
