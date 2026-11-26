import { describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import { commentRange, commentsField, setCommentRanges } from "./comments";

function decorated(state: EditorState): { from: number; to: number; cls: string; id: string }[] {
  const out: { from: number; to: number; cls: string; id: string }[] = [];
  state.field(commentsField).decorations.between(0, state.doc.length, (from, to, d) => {
    out.push({ from, to, cls: String(d.spec.class), id: String(d.spec.attributes["data-thread-id"]) });
  });
  return out;
}

describe("comment highlights", () => {
  const base = EditorState.create({ doc: "Core hours are 11 to 15.", extensions: [commentsField] });
  it("draws one mark per range, the active one darker, overlaps allowed", () => {
    const s = base.update({
      effects: setCommentRanges.of({
        ranges: [
          { id: "b", from: 15, to: 23 },
          { id: "a", from: 0, to: 10 },
          { id: "c", from: 5, to: 18 },
        ],
        active: "a",
      }),
    }).state;
    const marks = decorated(s);
    expect(marks.map((m) => m.id).sort()).toEqual(["a", "b", "c"]);
    expect(marks.find((m) => m.id === "a")!.cls).toContain("cm-comment-hl-active");
    expect(marks.find((m) => m.id === "b")!.cls).not.toContain("active");
  });
  it("follows edits until the next push, and drops a deleted span", () => {
    let s = base.update({
      effects: setCommentRanges.of({ ranges: [{ id: "a", from: 15, to: 23 }, { id: "z", from: 0, to: 4 }], active: null }),
    }).state;
    s = s.update({ changes: { from: 0, to: 0, insert: "Intro. " } }).state;
    expect(commentRange(s, "a")).toEqual({ id: "a", from: 22, to: 30 });
    s = s.update({ changes: { from: 7, to: 11 } }).state; // delete "Core"
    expect(commentRange(s, "z")).toBeNull();
    expect(decorated(s).map((m) => m.id)).toEqual(["a"]);
  });
  it("clamps ranges past the end and skips empty ones", () => {
    const s = base.update({
      effects: setCommentRanges.of({ ranges: [{ id: "x", from: 20, to: 999 }, { id: "y", from: 3, to: 3 }], active: null }),
    }).state;
    expect(decorated(s)).toEqual([{ from: 20, to: 24, cls: "cm-comment-hl", id: "x" }]);
  });
});
