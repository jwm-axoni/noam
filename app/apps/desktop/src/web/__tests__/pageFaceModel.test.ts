import { Text } from "@codemirror/state";
import { describe, expect, it } from "vitest";
import { readPageFace } from "../pageFaceModel";

const doc = (s: string) => Text.of(s.split("\n"));

describe("readPageFace", () => {
  it("reads nothing from a page with no properties", () => {
    expect(readPageFace(doc("# Hello"))).toEqual({ icon: null, type: null });
  });

  it("reads the type and the outline icon with its color", () => {
    const face = readPageFace(
      doc('---\ntype: Policy\nnoam_presentation_version: 1\nnoam_icon: "lucide:scale"\nnoam_icon_color: rose\n---\nBody'),
    );
    expect(face).toEqual({ type: "Policy", icon: { kind: "lucide", id: "scale", color: "rose" } });
  });

  it("ignores an icon without the version marker, and anything that is no outline icon", () => {
    expect(readPageFace(doc('---\ntype: Policy\nnoam_icon: "lucide:scale"\n---\n'))).toEqual({ type: "Policy", icon: null });
    expect(readPageFace(doc("---\nnoam_presentation_version: 1\nnoam_icon: 🎉\n---\n"))).toEqual({ type: null, icon: null });
  });

  it("takes a list type's first value", () => {
    expect(readPageFace(doc("---\ntype:\n  - Runbook\n  - Policy\n---\n")).type).toBe("Runbook");
  });
});
