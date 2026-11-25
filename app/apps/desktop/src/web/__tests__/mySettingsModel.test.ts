import { describe, expect, it } from "vitest";
import { inSpace, moveError, moveTargets, movedPath, nameEdit, passwordEdit, passwordError } from "../mySettingsModel";
import { listKey, listQuery, listTitle, parseSelection } from "../sidebarModel";
import type { WebTreeNode } from "../tree";

describe("nameEdit", () => {
  it("trims and collapses spaces", () => {
    expect(nameEdit("  Sam   Lee ", "Old")).toEqual({ ok: true, name: "Sam Lee" });
  });
  it("refuses empty and over-long names", () => {
    expect(nameEdit("   ", "Old")).toEqual({ ok: false, reason: "Your name can't be empty." });
    expect(nameEdit("x".repeat(81), "Old").ok).toBe(false);
  });
  it("an unchanged name is nothing to send, not an error", () => {
    expect(nameEdit("Sam", " Sam ")).toEqual({ ok: false, reason: null });
  });
});

describe("passwordEdit", () => {
  it("checks every field in order", () => {
    expect(passwordEdit("", "longenough", "longenough")).toMatchObject({ ok: false });
    expect(passwordEdit("old", "short", "short")).toMatchObject({ ok: false });
    expect(passwordEdit("old", "longenough", "longenougH")).toMatchObject({ ok: false });
    expect(passwordEdit("longenough", "longenough", "longenough")).toMatchObject({ ok: false });
    expect(passwordEdit("old", "longenough", "longenough")).toEqual({ ok: true });
  });
  it("says plainly why the server refused", () => {
    expect(passwordError({ status: 400, body: { code: "INVALID_PASSWORD" } })).toBe("That current password isn't right.");
    expect(passwordError({ status: 400, body: { code: "CREDENTIAL_ACCOUNT_NOT_FOUND" } })).toMatch(/company login/);
    expect(passwordError(new Error("x"))).toBe("Couldn't change your password. Try again.");
  });
});

describe("My notes", () => {
  const tree: WebTreeNode[] = [
    { kind: "folder", id: "f1", path: "Legal", label: "Legal", children: [] },
    { kind: "folder", id: "me", path: "My notes - Sam", label: "My notes - Sam", children: [] },
    { kind: "folder", id: "f2", path: "My notes - Alex", label: "My notes - Alex", children: [] },
    { kind: "folder", id: null, path: "Loose", label: "Loose", children: [] },
    { kind: "note", docId: "n1", path: "Root.md", label: "Root" } as WebTreeNode,
  ];
  it("knows which notes are inside the space, case-insensitively", () => {
    expect(inSpace("My notes - Sam/Ideas.md", "My notes - Sam")).toBe(true);
    expect(inSpace("my notes - sam/a/b.md", "My notes - Sam")).toBe(true);
    expect(inSpace("My notes - Samuel/Ideas.md", "My notes - Sam")).toBe(false);
    expect(inSpace("Legal/x.md", null)).toBe(false);
  });
  it("offers registered top-level folders, never a personal space", () => {
    expect(moveTargets(tree, "My notes - Sam").map((t) => t.id)).toEqual(["f1"]);
  });
  it("keeps the filename on a move", () => {
    expect(movedPath("My notes - Sam/sub/Plan.md", "Legal")).toBe("Legal/Plan.md");
  });
  it("names a taken name and a refused folder", () => {
    expect(moveError({ status: 409 })).toMatch(/already there/);
    expect(moveError({ status: 400, body: { error: "A note already exists at that path", code: "path_folder_mismatch" } })).toMatch(/already there/);
    expect(moveError({ status: 400, body: { error: "folder not found", code: "path_folder_mismatch" } })).toMatch(/Try again/);
    expect(moveError({ status: 403 })).toMatch(/can't add notes/);
  });
  it("is a list the middle column can show and remember", () => {
    const s = { kind: "mine", folderId: "me" } as const;
    expect(listKey(s)).toBe("mine");
    expect(listTitle(s)).toBe("My notes");
    expect(listQuery(s)).toEqual({ folderId: "me" });
    expect(parseSelection(JSON.parse(JSON.stringify(s)))).toEqual(s);
    expect(parseSelection({ kind: "mine" })).toBeNull();
  });
});
