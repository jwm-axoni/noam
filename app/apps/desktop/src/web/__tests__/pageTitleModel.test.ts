import { describe, expect, it } from "vitest";
import { planTitleCommit, selectsWholeName } from "../pageTitleModel";

describe("planTitleCommit", () => {
  it("renames in place, keeping the folder and the extension", () => {
    expect(planTitleCommit("Knowledge base/Untitled.md", "Expense policy")).toEqual({
      kind: "rename",
      nextPath: "Knowledge base/Expense policy.md",
    });
  });
  it("trims what was typed and treats a pasted line break as a space", () => {
    expect(planTitleCommit("A/Untitled.md", "  Two\nlines ")).toEqual({ kind: "rename", nextPath: "A/Two lines.md" });
  });
  it("does nothing for the same name", () => {
    expect(planTitleCommit("A/Untitled.md", " Untitled ")).toEqual({ kind: "unchanged" });
  });
  it("refuses an empty name and a slash in plain words", () => {
    expect(planTitleCommit("A/Untitled.md", "   ")).toEqual({ kind: "refused", message: "A page needs a name." });
    const slash = planTitleCommit("A/Untitled.md", "Travel/abroad");
    expect(slash.kind).toBe("refused");
  });
});

describe("selectsWholeName", () => {
  it("selects a page still called Untitled", () => {
    expect(selectsWholeName("Untitled")).toBe(true);
    expect(selectsWholeName("Untitled 3")).toBe(true);
  });
  it("leaves a named page's caret where it was clicked", () => {
    expect(selectsWholeName("Untitled ideas")).toBe(false);
    expect(selectsWholeName("Expense policy")).toBe(false);
  });
});
