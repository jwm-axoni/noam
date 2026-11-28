import { describe, expect, it } from "vitest";
import {
  absoluteFolderPath,
  ancestorIds,
  childPath,
  folderError,
  folderForest,
  folderMenuEntries,
  folderNameProblem,
  locationLine,
  parentOf,
  siblingNames,
  tildePath,
  visibleRows, macLocationFromLocal } from "../macFoldersModel";
import { listKey, listQuery, listTitle, parseSelection, sameList } from "../sidebarModel";
import { listInSpace } from "../spacesModel";
import { flattenFolders, buildTree } from "../tree";

const F = [
  { id: "hr", path: "HR" },
  { id: "pol", path: "HR/Policies" },
  { id: "hire", path: "HR/Hiring" },
  { id: "eng", path: "Engineering" },
  { id: "p10", path: "Projects/Q10" },
  { id: "p2", path: "Projects/Q2" },
  { id: "proj", path: "Projects" },
];

describe("folderForest + visibleRows", () => {
  it("nests by path and sorts each level the way Finder does", () => {
    const forest = folderForest(F);
    expect(forest.map((n) => n.label)).toEqual(["Engineering", "HR", "Projects"]);
    expect(forest[1].children.map((n) => n.label)).toEqual(["Hiring", "Policies"]);
    // numbers in order: Q2 before Q10
    expect(forest[2].children.map((n) => n.label)).toEqual(["Q2", "Q10"]);
  });

  it("draws children only under an open folder, with depth", () => {
    const rows = visibleRows(folderForest(F), new Set(["hr"]));
    expect(rows.map((r) => [r.label, r.depth, r.open])).toEqual([
      ["Engineering", 0, false],
      ["HR", 0, true],
      ["Hiring", 1, false],
      ["Policies", 1, false],
      ["Projects", 0, false],
    ]);
    expect(rows.find((r) => r.id === "proj")?.hasChildren).toBe(true);
    expect(rows.find((r) => r.id === "eng")?.hasChildren).toBe(false);
  });

  it("puts a folder whose parent the reader cannot see at the top, and ignores duplicates by case", () => {
    const forest = folderForest([{ id: "x", path: "Secret/Shared" }, { id: "a", path: "a" }, { id: "A", path: "A" }]);
    expect(forest.map((n) => n.label)).toEqual(["a", "Shared"]);
  });

  it("opens the parents of the open list's folder", () => {
    expect(ancestorIds(folderForest(F), "HR/Policies")).toEqual(["hr"]);
    expect(ancestorIds(folderForest(F), "hr/policies")).toEqual(["hr"]);
    expect(ancestorIds(folderForest(F), "Engineering")).toEqual([]);
  });
});

describe("where the workspace lives on this Mac", () => {
  it("shortens a home path to ~", () => {
    expect(tildePath("/Users/user/Noam/Demo Team")).toBe("~/Noam/Demo Team");
    expect(tildePath("/Users/user/")).toBe("~/");
    expect(tildePath("/Volumes/Ext/Noam")).toBe("/Volumes/Ext/Noam");
  });

  it("says Synced only when the host keeps the folder in step", () => {
    expect(locationLine({ state: "ready", path: "/Users/user/Noam/Demo Team" })?.text).toBe("~/Noam/Demo Team · Synced");
    expect(locationLine({ state: "linked", path: "/Users/user/Noam/Demo Team" })?.text).toBe("~/Noam/Demo Team · On this Mac");
    expect(locationLine({ state: "none" })?.text).toBe("Not saved on this Mac yet");
    expect(locationLine({ state: "loading" })).toBeNull();
    expect(locationLine({ state: "error", path: null })?.tone).toBe("error");
  });

  it("only gives an absolute path when the folder is on this Mac", () => {
    expect(absoluteFolderPath({ state: "ready", path: "/Users/user/Noam/D/" }, "HR/Policies")).toBe("/Users/user/Noam/D/HR/Policies");
    expect(absoluteFolderPath({ state: "linked", path: "/x" }, "HR")).toBe("/x/HR");
    expect(absoluteFolderPath({ state: "none" }, "HR")).toBeNull();
    expect(absoluteFolderPath({ state: "opening", path: "/x" }, "HR")).toBeNull();
  });
});

describe("folder names", () => {
  it("refuses what a folder on disk cannot be called, and a sibling's name", () => {
    expect(folderNameProblem("  ", [])).toMatch(/name/);
    expect(folderNameProblem("a/b", [])).toMatch(/can't contain/);
    expect(folderNameProblem(".hidden", [])).toMatch(/dot/);
    expect(folderNameProblem("notes.md", [])).toMatch(/\.md/);
    expect(folderNameProblem("hiring", ["Hiring"])).toMatch(/already/);
    expect(folderNameProblem("Hiring", ["Hiring"], "Hiring")).toBeNull();
    expect(folderNameProblem("Onboarding", ["Hiring"])).toBeNull();
    expect(folderNameProblem("x".repeat(81), [])).toMatch(/80/);
  });

  it("lists the names right inside a folder", () => {
    expect(siblingNames(F, "HR").sort()).toEqual(["Hiring", "Policies"]);
    expect(siblingNames(F, "").sort()).toEqual(["Engineering", "HR", "Projects"]);
  });

  it("builds and splits paths", () => {
    expect(childPath("HR", " Onboarding ")).toBe("HR/Onboarding");
    expect(childPath("", "Ops")).toBe("Ops");
    expect(parentOf("HR/Policies")).toBe("HR");
    expect(parentOf("HR")).toBe("");
  });

  it("puts the server's refusals in plain words", () => {
    expect(folderError("create", { status: 403, body: { code: "no_write_access" } })).toBe("You can't add a folder here.");
    expect(folderError("create", { status: 403, body: { code: "root_folder_admin_only" } })).toMatch(/owners and admins/);
    expect(folderError("create", { status: 403, body: { code: "root_frozen" } })).toMatch(/turned off/);
    expect(folderError("rename", { status: 400, body: { error: "A folder already exists at that path" } })).toMatch(/already/);
    expect(folderError("rename", { status: 404 })).toMatch(/gone/);
    expect(folderError("rename", new Error("boom"))).toMatch(/Try again/);
  });
});

describe("the right-click menu", () => {
  it("has the mockup's four rows, Reveal off when not on this Mac", () => {
    expect(folderMenuEntries("Reveal in Finder", true).map((e) => e.label)).toEqual(["New page", "New folder", "Rename", "Reveal in Finder"]);
    const off = folderMenuEntries("Reveal in Finder", false).find((e) => e.action === "reveal");
    expect(off?.disabled).toBe(true);
    expect(off?.note).toMatch(/isn't saved/);
  });
});

describe("a folder as the middle list", () => {
  const sel = { kind: "folder" as const, folderId: "pol", path: "HR/Policies" };
  it("keys, titles and queries by the folder", () => {
    expect(listKey(sel)).toBe("folder:pol");
    expect(listTitle(sel)).toBe("Policies");
    expect(listQuery(sel)).toEqual({ folderId: "pol" });
    expect(sameList(sel, { ...sel, path: "HR/Renamed" })).toBe(true);
  });
  it("is read back from storage, and only when whole", () => {
    expect(parseSelection(sel)).toEqual(sel);
    expect(parseSelection({ kind: "folder", folderId: "pol" })).toBeNull();
  });
  it("is a company-space list: a team reads it as All notes", () => {
    const team = { key: "team:g", kind: "team" as const, name: "T", sub: "", count: null, initial: "T", color: 0, groupId: "g", roots: [] };
    expect(listInSpace(team, sel)).toEqual({ kind: "all" });
  });
});

describe("flattenFolders", () => {
  it("keeps registry folders only (a folder inferred from a note's path has no id)", () => {
    const tree = buildTree(
      [{ id: "hr", path: "HR", vaultId: "v", name: "HR" } as never],
      [{ id: "n1", docId: "n1", relPath: "Loose/Note.md" } as never],
    );
    expect(flattenFolders(tree)).toEqual([{ id: "hr", path: "HR" }]);
  });
});

describe("macLocationFromLocal", () => {
  it("maps the folder seam's states", () => {
    expect(macLocationFromLocal({ state: "none", path: null })).toEqual({ state: "loading" });
    expect(macLocationFromLocal({ state: "opening", path: null })).toEqual({ state: "opening", path: null });
    expect(macLocationFromLocal({ state: "ready", path: "/v/Demo" })).toEqual({ state: "ready", path: "/v/Demo" });
    expect(macLocationFromLocal({ state: "ready", path: null })).toEqual({ state: "opening", path: null });
    expect(macLocationFromLocal({ state: "error", path: null, error: "No" })).toEqual({ state: "error", path: null, error: "No" });
  });
});
