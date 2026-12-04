import { describe, expect, it } from "vitest";
import {
  deleteError,
  duplicateError,
  menuPosition,
  moveTargets,
  pageLink,
  planRename,
  moveError,
  renameError,
  rowMenuEntries,
  SHEET_TAP_GRACE_MS,
  sheetItemTapActs,
} from "../rowMenuModel";

describe("sheetItemTapActs", () => {
  const item = { left: 0, right: 390, top: 700, bottom: 744 };
  const on = { x: 195, y: 720 };
  it("takes a tap on the item once the sheet has been up a moment", () => {
    expect(sheetItemTapActs({ keyboard: false, sinceOpenMs: SHEET_TAP_GRACE_MS, press: on, item })).toBe(true);
  });
  it("takes no tap in the moment after the sheet came up: the second tap of the double tap that opened it", () => {
    expect(sheetItemTapActs({ keyboard: false, sinceOpenMs: 120, press: on, item })).toBe(false);
    expect(sheetItemTapActs({ keyboard: false, sinceOpenMs: SHEET_TAP_GRACE_MS - 1, press: on, item })).toBe(false);
  });
  it("takes no tap whose press was off the item (a rule's, moved here by the phone), nor one with no press", () => {
    expect(sheetItemTapActs({ keyboard: false, sinceOpenMs: 2000, press: { x: 195, y: 696 }, item })).toBe(false);
    expect(sheetItemTapActs({ keyboard: false, sinceOpenMs: 2000, press: null, item })).toBe(false);
  });
  it("always takes the keyboard's, at once", () => {
    expect(sheetItemTapActs({ keyboard: true, sinceOpenMs: 0, press: null, item })).toBe(true);
  });
});
import type { WebTreeNode } from "../tree";

const folder = (id: string | null, path: string, children: WebTreeNode[] = []): WebTreeNode => ({
  kind: "folder",
  id,
  path,
  label: path.split("/").pop() ?? path,
  children,
});
const note = (docId: string, path: string): WebTreeNode => ({ kind: "note", docId, path, label: path });

const TREE: WebTreeNode[] = [
  folder("f-hr", "HR", [folder("f-pol", "HR/Policies", [note("n1", "HR/Policies/Leave.md")]), note("n2", "HR/Remote work.md")]),
  folder("f-legal", "Legal"),
  folder(null, "Ghost"),
  note("n3", "Welcome.md"),
];

describe("rowMenuEntries", () => {
  it("lists the actions in the mockup's order, Delete last and marked", () => {
    const rows = rowMenuEntries(false).filter((e) => e !== "separator") as { action: string; label: string; danger?: boolean }[];
    expect(rows.map((r) => r.action)).toEqual(["open-tab", "related", "star", "rename", "icon", "duplicate", "move", "copy-link", "export", "delete"]);
    expect(rows[1]).toMatchObject({ label: "Show related pages" });
    expect(rows[rows.length - 1]).toMatchObject({ label: "Delete", danger: true });
    expect(rows.filter((r) => r.danger)).toHaveLength(1);
  });

  it("the star row says what a click would do", () => {
    const label = (starred: boolean) =>
      (rowMenuEntries(starred).find((e) => e !== "separator" && e.action === "star") as { label: string }).label;
    expect(label(false)).toBe("Add to Starred");
    expect(label(true)).toBe("Remove from Starred");
  });
});

describe("menuPosition", () => {
  const menu = { width: 232, height: 300 };
  const view = { width: 1280, height: 800 };
  it("opens at the pointer when there is room", () => {
    expect(menuPosition(400, 200, menu, view)).toEqual({ left: 400, top: 200 });
  });
  it("is pulled back inside the right and bottom edges", () => {
    expect(menuPosition(1270, 790, menu, view)).toEqual({ left: 1280 - 232 - 8, top: 800 - 300 - 8 });
  });
  it("never leaves the top-left corner, even in a window smaller than the menu", () => {
    expect(menuPosition(0, 0, menu, { width: 200, height: 200 })).toEqual({ left: 8, top: 8 });
  });
});

describe("planRename", () => {
  it("keeps the folder and the extension", () => {
    expect(planRename("HR/Policies/Leave.md", "  Parental leave ")).toEqual({ ok: true, nextPath: "HR/Policies/Parental leave.md" });
    expect(planRename("Welcome.md", "Hello")).toEqual({ ok: true, nextPath: "Hello.md" });
  });
  it("refuses an empty or illegal name in plain words", () => {
    expect(planRename("HR/Leave.md", "   ")).toEqual({ ok: false, message: "A page needs a name.", unchanged: false });
    const bad = planRename("HR/Leave.md", "a/b");
    expect(bad.ok).toBe(false);
    expect(!bad.ok && bad.message).toContain("can't contain");
  });
  it("the same name is not an error, only nothing to do", () => {
    expect(planRename("HR/Leave.md", "Leave")).toEqual({ ok: false, message: "", unchanged: true });
  });
});

describe("moveTargets", () => {
  it("lists every folder with an id except the one the page is in", () => {
    expect(moveTargets(TREE, "HR/Remote work.md").map((t) => t.path)).toEqual(["HR/Policies", "Legal"]);
    expect(moveTargets(TREE, "Welcome.md").map((t) => t.path)).toEqual(["HR", "HR/Policies", "Legal"]);
  });
  it("says where a nested folder sits", () => {
    expect(moveTargets(TREE, "Welcome.md").find((t) => t.path === "HR/Policies")).toMatchObject({ label: "Policies", trail: "HR" });
    expect(moveTargets(TREE, "Welcome.md").find((t) => t.path === "HR")?.trail).toBe("");
  });
  it("narrows by every typed word, any case", () => {
    expect(moveTargets(TREE, "Welcome.md", "hr pol").map((t) => t.path)).toEqual(["HR/Policies"]);
    expect(moveTargets(TREE, "Welcome.md", "zzz")).toEqual([]);
  });
  it("matches the page's own folder whatever its case", () => {
    expect(moveTargets(TREE, "hr/Remote work.md").map((t) => t.path)).toEqual(["HR/Policies", "Legal"]);
  });
});

describe("refusals", () => {
  it("rename", () => {
    expect(renameError({ status: 400, body: { code: "path_taken", error: "anything" } })).toMatch(/already in this folder/);
    // By code, never by the server's wording.
    expect(renameError({ status: 400, body: { error: "A note already exists at that path" } })).toMatch(/Try again/);
    expect(renameError({ status: 403 })).toMatch(/not rename/);
    expect(renameError(new Error("network"))).toMatch(/Try again/);
  });
  it("duplicate", () => {
    expect(duplicateError({ status: 403, body: { code: "no_write_access" } })).toMatch(/not add pages/);
    expect(duplicateError({ status: 403, body: { code: "root_frozen" } })).toMatch(/top level/);
    expect(duplicateError({ status: 409, body: { code: "content_not_on_server" } })).toMatch(/hasn't reached/);
    expect(duplicateError({ status: 404 })).toMatch(/no longer there/);
  });
  it("delete", () => {
    expect(deleteError({ status: 403 })).toMatch(/not delete/);
    expect(deleteError({ status: 404 })).toMatch(/already gone/);
  });
});

describe("pageLink", () => {
  it("joins the origin and the page's address", () => {
    expect(pageLink("https://noam.example", "/app/v/acme/n/abc")).toBe("https://noam.example/app/v/acme/n/abc");
    expect(pageLink("https://noam.example/", "/app/v/acme/n/abc")).toBe("https://noam.example/app/v/acme/n/abc");
  });
});

describe("moveError", () => {
  it("says which of the page, the folder or a rule said no", () => {
    expect(moveError({ status: 403, body: { code: "cannot_modify_note" } })).toMatch(/not move it/);
    expect(moveError({ status: 403, body: { code: "cannot_move_there" } })).toMatch(/add pages to that folder/);
    expect(moveError({ status: 403, body: { code: "egress_blocked" } })).toMatch(/managed space/);
    expect(moveError({ status: 403, body: { code: "root_frozen" } })).toMatch(/top level/);
    expect(moveError({ status: 400, body: { code: "path_taken" } })).toMatch(/already in that folder/);
    expect(moveError({ status: 404 })).toMatch(/no longer there/);
    expect(moveError(new Error("network"))).toMatch(/Try again/);
  });
});
