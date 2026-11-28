import { Text } from "@codemirror/state";
import { describe, expect, it } from "vitest";
import { findFrontmatter } from "../../lib/editor/frontmatter";
import type { SpanChange } from "../../lib/frontmatter/edit";
import { parseFrontmatter, type PropEntry } from "../../lib/frontmatter/parse";
import {
  cardFolder,
  cardLabel,
  isRelationEntry,
  linkFor,
  linkTarget,
  pageTypeOf,
  pickerRows,
  planAddTarget,
  planRemoveTarget,
  relationCards,
  relationGroups,
  relationLabel,
  relationNameProblem,
  relationSlug,
  typeRelationKeys,
} from "../relationsModel";
import type { WebTreeNote } from "../tree";

const doc = (s: string) => Text.of(s.split("\n"));
const entriesOf = (s: string): PropEntry[] => {
  const d = doc(s);
  const fm = findFrontmatter(d);
  if (!fm) return [];
  const parsed = parseFrontmatter(d, fm);
  if (!parsed.ok) throw new Error(`fixture does not parse: ${parsed.reason}`);
  return parsed.entries;
};
const apply = (s: string, changes: SpanChange[]) =>
  [...changes].sort((a, b) => b.from - a.from).reduce((text, c) => text.slice(0, c.from) + c.insert + text.slice(c.to), s);
const note = (docId: string, path: string, hidden = false): WebTreeNote => ({
  kind: "note",
  docId,
  path,
  label: path.slice(path.lastIndexOf("/") + 1).replace(/\.md$/, ""),
  ...(hidden ? { hidden: true } : {}),
});

const NOTES = [
  note("exp", "HR/Expense reimbursement.md"),
  note("travel", "HR/Travel.md"),
  note("people", "HR/People & HR.md"),
  note("hr-budget", "HR/Budget.md"),
  note("fin-budget", "Finance/Budget.md"),
  note("index", "HR/_Index.md", true),
  note("odd", "HR/Q3 [draft].md"),
];

const PAGE = `---
type: Policy
owner: Priya
area: ["[[People & HR]]"]
related_to:
  - "[[Travel]]"
  - "[[Gone page]]"
---
# Expense reimbursement
`;

describe("links and names", () => {
  it("reads the page a link names, and nothing that is not one link", () => {
    expect(linkTarget("[[Travel]]")).toBe("Travel");
    expect(linkTarget(" [[HR/Travel.md#Flights|the travel page]] ")).toBe("HR/Travel");
    expect(linkTarget("Travel")).toBeNull();
    expect(linkTarget("[[Travel]] and more")).toBeNull();
    expect(linkTarget("[[]]")).toBeNull();
  });

  it("treats spellings of one name as one relationship", () => {
    expect(relationSlug(" Belongs to ")).toBe("belongs_to");
    expect(relationSlug("belongs-to")).toBe("belongs_to");
    expect(relationLabel("belongs_to")).toBe("Belongs to");
    expect(relationLabel("area")).toBe("Area");
  });

  it("reads the page's type", () => {
    expect(pageTypeOf(entriesOf(PAGE))).toBe("Policy");
    expect(pageTypeOf(entriesOf("---\ntype: [Runbook, Policy]\n---\n"))).toBe("Runbook");
    expect(pageTypeOf(entriesOf("---\ntype:\n---\n"))).toBeNull();
    expect(pageTypeOf([])).toBeNull();
  });
});

describe("which properties are relationships", () => {
  it("is one when it holds only links", () => {
    const [type, owner, area, related] = entriesOf(PAGE);
    expect(isRelationEntry(type!)).toBe(false);
    expect(isRelationEntry(owner!)).toBe(false);
    expect(isRelationEntry(area!)).toBe(true);
    expect(isRelationEntry(related!)).toBe(true);
    const [mixed, single, num] = entriesOf('---\nsee: ["[[Travel]]", later]\nparent: "[[Travel]]"\ncount: 3\n---\n');
    expect(isRelationEntry(mixed!)).toBe(false);
    expect(isRelationEntry(single!)).toBe(true);
    expect(isRelationEntry(num!)).toBe(false);
  });

  it("is one while empty only under a standard name or one the type says holds pages", () => {
    const [area, project, notes] = entriesOf("---\narea:\nproject:\nnotes:\n---\n");
    expect(isRelationEntry(area!)).toBe(true);
    expect(isRelationEntry(project!)).toBe(false);
    expect(isRelationEntry(project!, ["Project"])).toBe(true);
    expect(isRelationEntry(notes!, ["project"])).toBe(false);
  });

  it("never treats type, tags, title, aliases or a noam_ key as one", () => {
    for (const key of ["type", "tags", "title", "aliases", "noam_kind"]) {
      const [entry] = entriesOf(`---\n${key}: "[[Travel]]"\n---\n`);
      expect(isRelationEntry(entry!, [key])).toBe(false);
    }
  });

  it("finds what a type says holds pages", () => {
    const types = [{ name: "Meeting", properties: [{ key: "project", kind: "pages" }, { key: "date", kind: "date" }] }];
    expect(typeRelationKeys(types, "meeting")).toEqual(["project"]);
    expect(typeRelationKeys(types, "Policy")).toEqual([]);
    expect(typeRelationKeys(null, "Meeting")).toEqual([]);
    expect(typeRelationKeys(types, null)).toEqual([]);
  });
});

describe("relationGroups", () => {
  it("draws the standard three first, then the page's own, each with the pages it names", () => {
    const groups = relationGroups(entriesOf(PAGE.replace("owner: Priya", 'depends_on: "[[Budget]]"')));
    expect(groups.map((g) => [g.key, g.label, g.targets, g.entry !== null])).toEqual([
      ["area", "Area", ["People & HR"], true],
      ["belongs_to", "Belongs to", [], false],
      ["related_to", "Related to", ["Travel", "Gone page"], true],
      ["depends_on", "Depends on", ["Budget"], true],
    ]);
  });

  it("offers the standard three on a page with no properties", () => {
    expect(relationGroups([]).map((g) => g.key)).toEqual(["area", "belongs_to", "related_to"]);
  });

  it("keeps the page's own spelling of a standard name", () => {
    const groups = relationGroups(entriesOf('---\nBelongs To: "[[Travel]]"\n---\n'));
    expect(groups.map((g) => g.key)).toEqual(["area", "Belongs To", "related_to"]);
    expect(groups[1]!.targets).toEqual(["Travel"]);
  });

  it("leaves a standard name out when the page uses it for something else", () => {
    const groups = relationGroups(entriesOf("---\narea: North America\n---\n"));
    expect(groups.map((g) => g.key)).toEqual(["belongs_to", "related_to"]);
  });

  it("adds what the type offers and what was just named here, once each", () => {
    const groups = relationGroups(entriesOf("---\nproject:\n---\n"), ["project", "area"], ["depends_on", "Project", "tags"]);
    expect(groups.map((g) => [g.key, g.entry !== null])).toEqual([
      ["area", false],
      ["belongs_to", false],
      ["related_to", false],
      ["project", true],
      ["depends_on", false],
    ]);
  });
});

describe("naming a new relationship", () => {
  const entries = entriesOf(PAGE);
  const groups = relationGroups(entries);
  it("takes a plain name", () => {
    expect(relationNameProblem("Depends on", entries, groups)).toBeNull();
    expect(relationNameProblem("gehört zu", entries, groups)).toBeNull();
  });
  it("refuses an empty, long, odd, reserved or taken name in plain words", () => {
    expect(relationNameProblem("  ", entries, groups)).toBe("Give it a name.");
    expect(relationNameProblem("x".repeat(41), entries, groups)).toMatch(/40 characters/);
    expect(relationNameProblem("a/b", entries, groups)).toBe("Use letters, numbers and spaces.");
    expect(relationNameProblem("Tags", entries, groups)).toBe("That name is used for something else.");
    expect(relationNameProblem("noam kind", entries, groups)).toBe("That name is used for something else.");
    expect(relationNameProblem("Related To", entries, groups)).toBe("This page already has that one.");
    expect(relationNameProblem("Owner", entries, groups)).toBe("A property on this page already has that name.");
  });
});

describe("link text", () => {
  it("is the page's name, or its whole path when another page shares the name", () => {
    expect(linkFor(NOTES[1]!, NOTES)).toBe("[[Travel]]");
    expect(linkFor(NOTES[3]!, NOTES)).toBe("[[HR/Budget]]");
    expect(linkFor(NOTES[4]!, NOTES)).toBe("[[Finance/Budget]]");
  });
  it("is nothing for a name a link cannot hold", () => {
    expect(linkFor(NOTES[6]!, NOTES)).toBeNull();
  });
});

describe("adding and removing a page", () => {
  const plan = (text: string, key: string, target: WebTreeNote) => {
    const d = doc(text);
    const entries = entriesOf(text);
    const group = relationGroups(entries, [], [key]).find((g) => relationSlug(g.key) === relationSlug(key))!;
    return planAddTarget(d, findFrontmatter(d), entries, group, target, NOTES);
  };
  const added = (text: string, key: string, target: WebTreeNote) => {
    const p = plan(text, key, target);
    if (!p.ok) throw new Error(p.reason);
    return apply(text, p.changes);
  };

  it("writes a new property as a one-line list, with the properties block when there is none", () => {
    expect(added("# Hello\n", "area", NOTES[2]!)).toBe('---\narea: ["[[People & HR]]"]\n---\n# Hello\n');
    expect(added("---\ntype: Policy\n---\nBody\n", "belongs_to", NOTES[1]!)).toBe(
      '---\ntype: Policy\nbelongs_to: ["[[Travel]]"]\n---\nBody\n',
    );
  });

  it("adds to a list in the style it has, and changes nothing else", () => {
    expect(added(PAGE, "area", NOTES[1]!)).toBe(PAGE.replace('area: ["[[People & HR]]"]', 'area: ["[[People & HR]]", "[[Travel]]"]'));
    expect(added(PAGE, "related_to", NOTES[4]!)).toBe(
      PAGE.replace('  - "[[Gone page]]"\n', '  - "[[Gone page]]"\n  - "[[Finance/Budget]]"\n'),
    );
  });

  it("turns a single link into a list, and fills an empty property", () => {
    expect(added('---\nparent: "[[Travel]]"\n---\n', "parent", NOTES[2]!)).toBe('---\nparent: ["[[Travel]]", "[[People & HR]]"]\n---\n');
    expect(added("---\narea:\nowner: Sam\n---\n", "area", NOTES[2]!)).toBe('---\narea: ["[[People & HR]]"]\nowner: Sam\n---\n');
  });

  it("adds a page once, however the link to it is spelled", () => {
    expect(plan(PAGE, "related_to", NOTES[1]!)).toEqual({ ok: true, changes: [] });
    const byPath = '---\nrelated_to: ["[[HR/Travel]]"]\n---\n';
    expect(plan(byPath, "related_to", NOTES[1]!)).toEqual({ ok: true, changes: [] });
  });

  it("refuses a page whose name a link cannot hold, and a full list", () => {
    expect(plan(PAGE, "area", NOTES[6]!)).toMatchObject({ ok: false });
    const full = `---\narea: [${Array.from({ length: 50 }, (_, i) => `"[[P${i}]]"`).join(", ")}]\n---\n`;
    expect(plan(full, "area", NOTES[1]!)).toEqual({ ok: false, reason: "One relationship holds 50 pages at most." });
  });

  it("takes one page out, and the property with its last page", () => {
    const d = doc(PAGE);
    const entries = entriesOf(PAGE);
    const related = entries.find((e) => e.key === "related_to")!;
    expect(apply(PAGE, planRemoveTarget(d, related, 0))).toBe(PAGE.replace('  - "[[Travel]]"\n', ""));
    const area = entries.find((e) => e.key === "area")!;
    expect(apply(PAGE, planRemoveTarget(d, area, 0))).toBe(PAGE.replace('area: ["[[People & HR]]"]\n', ""));
    expect(planRemoveTarget(d, area, 3)).toEqual([]);
  });
});

describe("cards and the page search", () => {
  it("resolves each link in this person's tree, and names what it cannot find", () => {
    const cards = relationCards({ targets: ["Travel", "Finance/Budget", "Folder/Gone page"] }, NOTES);
    expect(cards.map((c) => [c.note?.docId ?? null, cardLabel(c)])).toEqual([
      ["travel", "Travel"],
      ["fin-budget", "Budget"],
      [null, "Gone page"],
    ]);
  });

  it("offers every other page, never a hidden one, names that start with what was typed first", () => {
    const all = pickerRows(NOTES, "", new Set(["exp"]), 50).map((n) => n.docId);
    expect(all).not.toContain("exp");
    expect(all).not.toContain("index");
    expect(all).toHaveLength(5);
    expect(pickerRows(NOTES, "bud", new Set()).map((n) => n.docId)).toEqual(["fin-budget", "hr-budget"]);
    expect(pickerRows(NOTES, "hr", new Set(["travel"])).map((n) => n.docId)[0]).toBe("hr-budget");
    expect(pickerRows(NOTES, "finance bud", new Set()).map((n) => n.docId)).toEqual(["fin-budget"]);
    expect(pickerRows(NOTES, "zzz", new Set())).toEqual([]);
    expect(pickerRows(NOTES, "", new Set(), 2)).toHaveLength(2);
  });

  it("says where a page sits", () => {
    expect(cardFolder("HR/Policies/Travel.md")).toBe("HR / Policies");
    expect(cardFolder("Travel.md")).toBe("");
  });
});
