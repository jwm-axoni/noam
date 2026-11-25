import { describe, expect, it } from "vitest";
import { backlinkFolder, outlineRows, uniqueBacklinks } from "../pageInfoModel";

const h = (level: number, text: string, from: number) => ({ level, text, from, to: from + 1 });

describe("outlineRows", () => {
  it("indents from the shallowest level and never jumps two steps", () => {
    const rows = outlineRows([h(2, "A", 0), h(4, "B", 5), h(3, "C", 9), h(2, "D", 12)]);
    expect(rows.map((r) => r.depth)).toEqual([0, 1, 1, 0]);
  });
  it("is empty without headings", () => {
    expect(outlineRows([])).toEqual([]);
  });
});

describe("backlinkFolder", () => {
  it("names the nearest folder, or nothing at the root", () => {
    expect(backlinkFolder("HR/Policies/Travel.md")).toBe("Policies");
    expect(backlinkFolder("Travel.md")).toBe("");
  });
});

describe("uniqueBacklinks", () => {
  it("lists each linking page once and drops the page itself", () => {
    const rows = [{ id: "a" }, { id: "self" }, { id: "b" }, { id: "a" }];
    expect(uniqueBacklinks(rows, "self").map((r) => r.id)).toEqual(["a", "b"]);
  });
});
