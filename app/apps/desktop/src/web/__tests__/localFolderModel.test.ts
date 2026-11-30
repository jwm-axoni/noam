import { describe, expect, it } from "vitest";
import type { TreeNode } from "../../lib/ipc";
import {
  folderOverlap,
  extLabel,
  externalText,
  folderName,
  hiddenLine,
  localFileKind,
  localRows,
  mergeHidden,
  openInLabel,
  planOpenFolder,
  previewOpenLabel,
  recentLocalFolders,
  rowLabel,
  shownDirs,
  tildePath,
} from "../localFolderModel";

const f = (path: string): TreeNode => ({ id: path, path, name: path.split("/").pop()!, isDir: false });
const d = (path: string, children: TreeNode[] = [], loaded = true): TreeNode => ({
  id: path,
  path,
  name: path.split("/").pop()!,
  isDir: true,
  children,
  childrenLoaded: loaded,
});

describe("localFileKind", () => {
  it("edits pages, previews PDFs and images, hands Office and Google files to their app", () => {
    expect(localFileKind("a/Notes.md")).toBe("page");
    expect(localFileKind("a/readme.txt")).toBe("preview");
    expect(localFileKind("Q3 report.pdf")).toBe("preview");
    expect(localFileKind("board.png")).toBe("preview");
    expect(localFileKind("Contract.docx")).toBe("external");
    expect(localFileKind("Budget.gsheet")).toBe("external");
    expect(localFileKind("Plan.gdoc")).toBe("external");
  });
  it("knows nothing of other files (they are counted, never listed)", () => {
    expect(localFileKind("archive.zip")).toBeNull();
    expect(localFileKind("data.sqlite")).toBeNull();
  });
});

describe("labels", () => {
  it("tags a row by its type, none for a page", () => {
    expect(extLabel("Kickoff.md")).toBe("");
    expect(extLabel("Q3 report.pdf")).toBe("PDF");
    expect(extLabel("Budget.gsheet")).toBe("GOOGLE SHEET");
    expect(rowLabel("Q3 report.pdf")).toBe("Q3 report");
    expect(rowLabel(".hidden")).toBe(".hidden");
  });
  it("names the app a file opens in", () => {
    expect(openInLabel("Contract.docx")).toBe("Open in Word");
    expect(openInLabel("Budget.gsheet")).toBe("Open in Google Sheets");
    expect(openInLabel("thing.canvas")).toBe("Open with its app");
    expect(previewOpenLabel("Q3 report.pdf")).toBe("Open in Preview");
    expect(previewOpenLabel("talk.mp3")).toBe("Open with its app");
  });
  it("says Noam never changes the file", () => {
    expect(externalText("Contract.docx")).toBe(
      "Word document. Noam can't show this file here. It opens in the app your Mac uses for it, and Noam never changes or deletes it.",
    );
    expect(externalText("Budget.gsheet")).toContain("Google Sheets");
    expect(externalText("Budget.gsheet")).toContain("never changes or deletes it");
  });
  it("counts what it can't show", () => {
    expect(hiddenLine(null)).toBeNull();
    expect(hiddenLine({ count: 0, sample: [] })).toBeNull();
    expect(hiddenLine({ count: 1, sample: ["a.zip"] })).toBe("1 file Noam can't show here (a.zip). It stays untouched in Finder.");
    expect(hiddenLine({ count: 5, sample: ["a.zip", "b.bin"] })).toBe(
      "5 files Noam can't show here (a.zip, b.bin, …). They stay untouched in Finder.",
    );
    expect(mergeHidden([{ count: 2, sample: ["a", "b"] }, null, { count: 3, sample: ["b", "c", "d"] }])).toEqual({
      count: 5,
      sample: ["a", "b", "c"],
    });
  });
  it("shortens paths under the home folder", () => {
    expect(tildePath("/Users/user/Documents/Client notes")).toBe("~/Documents/Client notes");
    expect(tildePath("/Users/user/")).toBe("~/");
    expect(tildePath("/Volumes/X")).toBe("/Volumes/X");
    expect(folderName("/Users/user/Research/")).toBe("Research");
  });
});

describe("planOpenFolder", () => {
  const vaults = { org1: "/Users/user/Noam/Demo" };
  it("does nothing on cancel", () => expect(planOpenFolder(null, vaults)).toEqual({ kind: "cancelled" }));
  it("refuses a workspace's own folder, naming it", () => {
    expect(planOpenFolder("/Users/user/Noam/Demo/", vaults, { org1: "Demo" })).toEqual({
      kind: "workspace",
      message: "That's the folder for the Demo workspace. Its pages are already under Folders.",
    });
  });
  it("opens anything else", () =>
    expect(planOpenFolder("/Users/user/Research/", vaults)).toEqual({ kind: "open", path: "/Users/user/Research" }));
});

describe("recentLocalFolders", () => {
  it("lists newest first, never a workspace folder, at most five", () => {
    const recents = [
      { path: "/Users/user/A", name: "A", openedAt: 1 },
      { path: "/Users/user/Noam/Demo", name: "Demo", openedAt: 9 },
      { path: "/Users/user/B", name: "", openedAt: 5 },
    ];
    expect(recentLocalFolders(recents, { o: "/Users/user/Noam/Demo" })).toEqual([
      { path: "/Users/user/B", name: "B", where: "~/B" },
      { path: "/Users/user/A", name: "A", where: "~/A" },
    ]);
    const many = Array.from({ length: 8 }, (_, i) => ({ path: `/x/${i}`, name: `${i}`, openedAt: i }));
    expect(recentLocalFolders(many, {}).map((r) => r.name)).toEqual(["7", "6", "5", "4", "3"]);
  });
});

describe("localRows", () => {
  const tree = d("", [
    d("Acme", [f("Acme/Kickoff.md"), f("Acme/Q3 report.pdf"), f("Acme/Budget.gsheet"), f("Acme/x.zip")]),
    d("Archive", [], false),
    f("Ideas.md"),
  ]);
  it("draws open folders' children in place and skips unknown files", () => {
    const rows = localRows(tree, new Set(["Acme"]));
    expect(rows.map((r) => `${r.depth}:${r.label}:${r.ext}`)).toEqual([
      "0:Acme:",
      "1:Kickoff:",
      "1:Q3 report:PDF",
      "1:Budget:GOOGLE SHEET",
      "0:Archive:",
      "0:Ideas:",
    ]);
    expect(rows[2].kind).toBe("preview");
    expect(rows[3].kind).toBe("external");
  });
  it("filters by name, keeping the folders on the way", () => {
    expect(localRows(tree, new Set(), "report").map((r) => r.label)).toEqual(["Acme", "Q3 report"]);
  });
  it("names the folders on screen for the hidden counts", () => {
    expect(shownDirs(tree, new Set(["Acme"]))).toEqual(["", "Acme"]);
    expect(shownDirs(tree, new Set())).toEqual([""]);
  });
});

describe("folderOverlap", () => {
  it("refuses a workspace folder, a folder inside it and a folder holding it, without case", () => {
    const vaults = { o: "/Users/user/Noam/Demo" };
    expect(planOpenFolder("/Users/user/noam/demo/Projects", vaults).kind).toBe("workspace");
    expect(planOpenFolder("/Users/user/Noam", vaults).kind).toBe("workspace");
    expect(planOpenFolder("/Users/user/Noam/Demo copy", vaults).kind).toBe("open");
    expect(folderOverlap("/Users/user/Noam/Demo", "/Users/user/Noam/Demo/")).toBe("same");
  });
});
