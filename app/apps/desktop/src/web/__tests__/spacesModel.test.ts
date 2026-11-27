import { describe, expect, it } from "vitest";
import type { NeedsReviewItem } from "../../lib/reviewTypes";
import type { TeamRow } from "../../lib/sidebarTypes";
import {
  buildSpaces,
  cardCount,
  findFolder,
  folderNoteCount,
  listInSpace,
  menuSpaces,
  moreLabel,
  newNoteFolder,
  parseSpaceKey,
  resolveSpace,
  scopedListQuery,
  scopedTree,
  scopeFeed,
  sectionsFor,
  switcherSub,
  upgradeTeamList,
} from "../spacesModel";
import { DRAWN_SECTIONS } from "../sidebarModel";
import type { WebTreeFolder, WebTreeNode } from "../tree";
import { untitledPath } from "../shell";

const note = (path: string, hidden = false): WebTreeNode => ({
  kind: "note",
  docId: path,
  path,
  label: path.split("/").pop()!.replace(/\.md$/, ""),
  ...(hidden ? { hidden } : {}),
});
const folder = (id: string | null, path: string, children: WebTreeNode[]): WebTreeFolder => ({
  kind: "folder",
  id,
  path,
  label: path.split("/").pop()!,
  children,
});

const tree: WebTreeNode[] = [
  folder("f-hr", "HR", [
    folder("f-onb", "HR/Onboarding", [note("HR/Onboarding/Your first week.md")]),
    folder("f-pol", "HR/Policies", [note("HR/Policies/Remote work.md"), note("HR/Policies/Leave.md")]),
    note("HR/_Index.md", true),
  ]),
  folder("f-sales", "Sales", [note("Sales/Deal.md")]),
  folder("f-it", "IT", [note("IT/Laptop.md")]),
  folder(null, "My notes - Demo", [note("My notes - Demo/Mine.md")]),
  note("readme.md"),
];

const team = (over: Partial<TeamRow>): TeamRow => ({
  groupId: "g",
  name: "Team",
  kind: "group",
  noteCount: 1,
  isMember: true,
  ...over,
});

const teams: TeamRow[] = [
  team({ groupId: "g-sales", name: "Sales", memberCount: 1, folders: [{ id: "f-sales", vaultId: "v" }] }),
  team({ groupId: "g-hr", name: "HR", memberCount: 4, folders: [{ id: "f-hr", vaultId: "v" }, { id: "f-pol", vaultId: "v" }] }),
  team({ groupId: "g-it", name: "IT", memberCount: 2, folders: [{ id: "f-it", vaultId: "v" }] }),
  team({ groupId: "g-legal", name: "Legal", isMember: false, folders: undefined }),
  team({ groupId: "g-other", name: "Elsewhere", memberCount: 3, folders: [{ id: "f-x", vaultId: "other-vault" }] }),
];

const spaces = buildSpaces({
  vaultId: "v",
  vaultName: "Demo Vault",
  companyCount: 7,
  teams,
  personal: { folderId: "f-me", path: "My notes - Demo" },
  tree,
});

describe("buildSpaces", () => {
  it("lists the company, the person's teams with a folder in this vault, then My notes", () => {
    expect(spaces.map((s) => s.key)).toEqual(["company", "team:g-hr", "team:g-it", "team:g-sales", "personal"]);
    expect(spaces.map((s) => s.sub)).toEqual([
      "Company · everyone",
      "Team · 4 people",
      "Team · 2 people",
      "Team · 1 person",
      "Personal · only you",
    ]);
  });

  it("counts a space's pages once, leaving index pages out, and folds nested roots", () => {
    const hr = spaces[1];
    expect(hr.roots).toEqual([{ id: "f-hr", path: "HR" }]);
    expect(hr.count).toBe(3);
    expect(spaces[4].count).toBe(1);
    expect(spaces[0].count).toBe(7);
  });

  it("has only the company with no teams and no My notes", () => {
    const only = buildSpaces({ vaultId: "v", vaultName: "V", companyCount: null, teams: null, personal: null, tree });
    expect(only.map((s) => s.kind)).toEqual(["company"]);
  });
});

describe("menuSpaces", () => {
  it("shows three cards: the company, one team, My notes, and folds the rest", () => {
    const { shown, more } = menuSpaces(spaces, "company", false);
    expect(shown.map((s) => s.name)).toEqual(["Demo Vault", "HR", "My notes"]);
    expect(more).toBe(2);
    expect(moreLabel(more)).toBe("Show 2 more teams");
    expect(moreLabel(1)).toBe("Show 1 more team");
  });

  it("never hides the current team", () => {
    const { shown } = menuSpaces(spaces, "team:g-sales", false);
    expect(shown.map((s) => s.name)).toEqual(["Demo Vault", "Sales", "My notes"]);
  });

  it("shows everything once expanded, or when three or fewer", () => {
    expect(menuSpaces(spaces, "company", true).shown).toHaveLength(5);
    expect(menuSpaces(spaces.slice(0, 3), "company", false)).toEqual({ shown: spaces.slice(0, 3), more: 0 });
  });
});

describe("picking and remembering", () => {
  it("reads a stored key defensively and falls back to the company", () => {
    expect(parseSpaceKey("team:g-hr")).toBe("team:g-hr");
    expect(parseSpaceKey("personal")).toBe("personal");
    expect(parseSpaceKey("team:")).toBeNull();
    expect(parseSpaceKey(42)).toBeNull();
    expect(resolveSpace(spaces, "team:gone").kind).toBe("company");
    expect(resolveSpace(spaces, "team:g-it").name).toBe("IT");
  });

  it("names the space under the switcher", () => {
    expect(switcherSub(spaces[0], "Demo Vault")).toBe("Company space");
    expect(switcherSub(spaces[1], "Demo Vault")).toBe("Team space · Demo Vault");
    expect(switcherSub(spaces[4], "Demo Vault")).toBe("Personal space · Demo Vault");
  });
});

describe("scoping", () => {
  const hr = spaces[1];
  const mine = spaces[4];

  it("the company draws every section; a team or My notes keeps only what it can scope", () => {
    expect(sectionsFor(spaces[0], DRAWN_SECTIONS)).toContain("factories");
    expect(sectionsFor(hr, DRAWN_SECTIONS)).toEqual(["inbox", "all_notes", "types"]);
  });

  it("narrows list queries to the space, and keeps a type", () => {
    expect(scopedListQuery(hr, { kind: "all" })).toEqual({ teamGroupId: "g-hr" });
    expect(scopedListQuery(hr, { kind: "type", value: "policy" })).toEqual({ type: "policy", teamGroupId: "g-hr" });
    expect(scopedListQuery(mine, { kind: "all" })).toEqual({ folderId: "f-me" });
    expect(scopedListQuery(spaces[0], { kind: "team", groupId: "g-hr", name: "HR" })).toEqual({ teamGroupId: "g-hr" });
    expect(listInSpace(hr, { kind: "team", groupId: "g-it", name: "IT" })).toEqual({ kind: "all" });
    expect(listInSpace(hr, null)).toBeNull();
    // A team has its own knowledge base list; My notes has none.
    expect(listInSpace(hr, { kind: "kb" })).toEqual({ kind: "kb" });
    expect(listInSpace(mine, { kind: "kb" })).toEqual({ kind: "all" });
  });

  it("opens a team list left over from the old Teams section as that team's space", () => {
    const sales = { kind: "team", groupId: "g-sales", name: "Sales" } as const;
    expect(upgradeTeamList(spaces, spaces[0], sales)).toEqual({ spaceKey: "team:g-sales", list: { kind: "all" } });
    // Not one of the person's spaces: the list closes.
    expect(upgradeTeamList(spaces, spaces[0], { kind: "team", groupId: "g-legal", name: "Legal" })).toEqual({
      spaceKey: null,
      list: null,
    });
    // Anything else is left alone.
    expect(upgradeTeamList(spaces, spaces[0], { kind: "all" })).toBeNull();
    expect(upgradeTeamList(spaces, spaces[0], null)).toBeNull();
    expect(upgradeTeamList(spaces, hr, sales)).toBeNull();
  });

  it("draws one root's contents, or several roots, and finds a folder with no id by path", () => {
    expect(scopedTree(tree, hr).map((n) => n.path)).toEqual(["HR/Onboarding", "HR/Policies", "HR/_Index.md"]);
    const two = { ...hr, roots: [{ id: "f-sales", path: "Sales" }, { id: "f-it", path: "IT" }] };
    expect(scopedTree(tree, two).map((n) => n.path)).toEqual(["Sales", "IT"]);
    expect(scopedTree(tree, mine).map((n) => n.path)).toEqual(["My notes - Demo/Mine.md"]);
    expect(findFolder(tree, { id: "nope", path: "hr/policies" })?.id).toBe("f-pol");
    expect(scopedTree(tree, spaces[0])).toHaveLength(tree.length);
  });

  it("puts a new note in the space's first folder", () => {
    expect(newNoteFolder(hr)).toEqual({ id: "f-hr", path: "HR" });
    expect(newNoteFolder(spaces[0])).toBeNull();
    expect(untitledPath(["HR/Untitled.md"], "HR")).toBe("HR/Untitled 2.md");
    expect(untitledPath(["Untitled.md"], "HR")).toBe("HR/Untitled.md");
  });

  it("keeps only the space's reviews and recounts them", () => {
    const item = (relPath: string, state: string, vaultId = "v"): NeedsReviewItem => ({
      docId: relPath,
      vaultId,
      title: relPath,
      relPath,
      state,
      reasons: [],
      since: null,
      lastReviewedAt: null,
      reviewDueAt: null,
    });
    const feed = {
      items: [item("HR/Policies/Leave.md", "overdue"), item("Sales/Deal.md", "stale"), item("HR/x.md", "stale", "other")],
      counts: { in_review: 0, overdue: 1, stale: 2, unapproved: 0, due: 0, total: 3 },
      truncated: false,
    };
    const scoped = scopeFeed(feed, hr, "v");
    expect(scoped.items.map((i) => i.relPath)).toEqual(["HR/Policies/Leave.md"]);
    expect(scoped.counts).toEqual({ in_review: 0, overdue: 1, stale: 0, unapproved: 0, due: 0, total: 1 });
    expect(scopeFeed(feed, spaces[0], "v")).toBe(feed);
  });
});

describe("counts", () => {
  it("counts a folder's pages, index pages left out", () => {
    expect(folderNoteCount(tree[0] as WebTreeFolder)).toBe(3);
  });

  it("keeps a card's count short", () => {
    expect(cardCount(228)).toBe("228");
    expect(cardCount(6029)).toBe("6k");
    expect(cardCount(6150)).toBe("6.2k");
    expect(cardCount(12400)).toBe("12k");
  });
});
