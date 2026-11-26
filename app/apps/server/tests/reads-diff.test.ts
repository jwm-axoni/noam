import { describe, expect, it } from "vitest";
import { lineDiff } from "../src/reads/diff.js";

describe("lineDiff (the Ask's change context)", () => {
  it("is empty for equal texts", () => {
    expect(lineDiff("a\nb\n", "a\nb\n")).toBe("");
  });

  it("shows a changed line with one line of context and where it is now", () => {
    const before = "# T\n\none\ntwo\nthree\nfour\n";
    const after = "# T\n\none\nTWO\nthree\nfour\n";
    expect(lineDiff(before, after)).toBe(["@@ line 3 @@", "  one", "- two", "+ TWO", "  three"].join("\n"));
  });

  it("separates distant changes into hunks and numbers them in the new text", () => {
    const before = ["a", "b", "c", "d", "e", "f", "g"].join("\n");
    const after = ["a", "B", "c", "d", "e", "x", "f", "g"].join("\n");
    expect(lineDiff(before, after)).toBe(
      ["@@ line 1 @@", "  a", "- b", "+ B", "  c", "@@ line 5 @@", "  e", "+ x", "  f"].join("\n"),
    );
  });

  it("handles a text that was empty, and one emptied", () => {
    expect(lineDiff("", "new")).toBe(["@@ line 1 @@", "- ", "+ new"].join("\n"));
    expect(lineDiff("old", "")).toBe(["@@ line 1 @@", "- old", "+ "].join("\n"));
  });

  it("stays linear-sized on a large rewrite (block removed, block added)", () => {
    const before = Array.from({ length: 3000 }, (_, i) => `old ${i}`).join("\n");
    const after = Array.from({ length: 3000 }, (_, i) => `new ${i}`).join("\n");
    const d = lineDiff(before, after).split("\n");
    expect(d[0]).toBe("@@ line 1 @@");
    expect(d.filter((l) => l.startsWith("- ")).length).toBe(3000);
    expect(d.filter((l) => l.startsWith("+ ")).length).toBe(3000);
  });
});
