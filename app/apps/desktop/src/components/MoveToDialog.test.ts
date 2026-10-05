import { describe, expect, it } from "vitest";
import type { TreeNode } from "../lib/ipc";
import { moveTargets } from "./MoveToDialog";

const dir = (path: string, children: TreeNode[] = []): TreeNode => ({
  id: path,
  name: path.split("/").pop() ?? path,
  path,
  isDir: true,
  children,
});
const note = (path: string): TreeNode => ({ id: path, name: path.split("/").pop()!, path, isDir: false });

const root = dir("", [
  dir("Projects", [dir("Projects/Q4", [note("Projects/Q4/plan.md")]), note("Projects/a.md")]),
  dir("Archive"),
  note("Inbox.md"),
]);

describe("moveTargets", () => {
  it("lists every folder, depth first, for a note", () => {
    expect(moveTargets(root, "Inbox.md", false)).toEqual(["Projects", "Projects/Q4", "Archive"]);
  });

  it("never offers a folder itself or anything inside it", () => {
    expect(moveTargets(root, "Projects", true)).toEqual(["Archive"]);
  });
});
