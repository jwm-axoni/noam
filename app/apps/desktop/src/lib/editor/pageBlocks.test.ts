import { ChangeSet, EditorState, MapMode, Text } from "@codemirror/state";
import { parseBlocks } from "@noam/contracts/blocks";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import {
  anchorRanges,
  dragTarget,
  hiddenAnchors,
  mapDragRef,
  moveTarget,
  planBlockMove,
  planKeyboardMove,
  resolveDrop,
  type DragRef,
  type TextChange,
} from "./pageBlocks";

const NOTE = [
  "---",
  "title: Sample Playbook",
  "---",
  "Use this playbook when a new opportunity comes in. ^intro",
  "",
  "## Qualify the opportunity ^qualify",
  "",
  "Confirm budget, timeline and a named sponsor.",
  "",
  "- Budget",
  "- Timeline ^t-ab12",
  "",
  "^checks",
  "",
  "## Close",
  "",
  "Send the proposal. ^close-p",
  "",
].join("\n");

/** Apply planned changes the way a CM transaction does (original coordinates). */
function apply(text: string, changes: readonly TextChange[]): string {
  return EditorState.create({ doc: text }).update({ changes: [...changes] }).state.doc.toString();
}

/** Apply them to a Y.Text in ONE transaction, as yCollab does. */
function applyY(text: Y.Text, changes: readonly TextChange[]) {
  text.doc!.transact(() => {
    for (const c of [...changes].sort((a, b) => b.from - a.from)) {
      if (c.to > c.from) text.delete(c.from, c.to - c.from);
      if (c.insert) text.insert(c.from, c.insert);
    }
  }, "editor");
}

const idx = (text: string, id: string) => parseBlocks(text).blocks.findIndex((b) => b.id === id);

describe("anchor hiding", () => {
  it("finds each BLOCK's ^id, inline or on its own line, and not an item's", () => {
    const ranges = anchorRanges(NOTE);
    const hidden = ranges.map((r) => NOTE.slice(r.from, r.to));
    expect(hidden).toEqual([" ^intro", " ^qualify", "^checks", " ^close-p"]);
    // The list item's `^t-ab12` names the item (the board's task id): untouched.
    expect(hidden.join("")).not.toContain("t-ab12");
  });

  it("reveals an anchor while its line is active, and hides the rest", () => {
    const qualifyLine = NOTE.indexOf("## Qualify");
    const active = (from: number) => from === qualifyLine;
    const hidden = hiddenAnchors(NOTE, (from) => active(from)).map((r) => NOTE.slice(r.from, r.to));
    expect(hidden).toEqual([" ^intro", "^checks", " ^close-p"]);
  });

  it("never treats a ^word inside code as an anchor", () => {
    const text = "```js\nconst x = 1; ^nope\n```\n\nText ^real\n";
    expect(anchorRanges(text).map((r) => text.slice(r.from, r.to))).toEqual([" ^real"]);
  });
});

describe("block move planner", () => {
  it("moves a paragraph, keeping its ^id byte for byte, in one change set", () => {
    const from = idx(NOTE, "close-p");
    const plan = planBlockMove(NOTE, from, idx(NOTE, "intro"))!;
    expect(plan).not.toBeNull();
    const next = apply(NOTE, plan.changes);
    const blocks = parseBlocks(next).blocks;
    expect(blocks[0].text).toBe("Send the proposal. ^close-p");
    expect(blocks[1].text).toBe("Use this playbook when a new opportunity comes in. ^intro");
    expect(next.slice(plan.movedFrom, plan.movedFrom + plan.movedLength)).toBe("Send the proposal. ^close-p");
    // Same bytes, reordered: nothing added or lost.
    expect([...next].sort().join("")).toBe([...NOTE].sort().join(""));
    expect(next.startsWith("---\ntitle: Sample Playbook\n---\n")).toBe(true);
  });

  it("moves a heading WITH its section", () => {
    const plan = planBlockMove(NOTE, idx(NOTE, "qualify"), parseBlocks(NOTE).blocks.length)!;
    const next = apply(NOTE, plan.changes);
    const texts = parseBlocks(next).blocks.map((b) => b.text);
    expect(texts).toEqual([
      "Use this playbook when a new opportunity comes in. ^intro",
      "## Close",
      "Send the proposal. ^close-p",
      "## Qualify the opportunity ^qualify",
      "Confirm budget, timeline and a named sponsor.",
      "- Budget\n- Timeline ^t-ab12\n\n^checks",
    ]);
  });

  it("is a no-op onto itself and refuses out-of-range targets", () => {
    const i = idx(NOTE, "intro");
    expect(planBlockMove(NOTE, i, i)).toBeNull();
    expect(planBlockMove(NOTE, i, i + 1)).toBeNull();
    expect(planBlockMove(NOTE, i, 99)).toBeNull();
    // Dropping a section inside itself is a no-op too.
    const q = idx(NOTE, "qualify");
    expect(planBlockMove(NOTE, q, q + 2)).toBeNull();
  });

  it("never lets a move merge two paragraphs: a separator that would is normalised", () => {
    // P's own separator is a single line break (a heading may follow a
    // paragraph directly). Carried above A as-is it would make "P\nA" one
    // paragraph; the re-parse refuses that plan and a blank line is used.
    const text = "A\n\nP\n# H\n";
    const plan = planBlockMove(text, 1, 0)!;
    expect(apply(text, plan.changes)).toBe("P\n\nA\n\n# H\n");
  });

  it("keeps every other block intact when a heading has no blank line after it", () => {
    const text = "# H\nfirst para\n\nsecond para\n";
    const plan = planBlockMove(text, 1, 3)!;
    const blocks = parseBlocks(apply(text, plan.changes)).blocks.map((b) => b.text);
    expect(blocks).toEqual(["# H", "second para", "first para"]);
  });

  it("moves the LAST block up, taking the gap before it", () => {
    const text = "A ^a\n\nB ^b\n\nC ^c\n";
    const plan = planBlockMove(text, 2, 0)!;
    expect(apply(text, plan.changes)).toBe("C ^c\n\nA ^a\n\nB ^b\n");
  });
});

describe("keyboard move", () => {
  it("steps a paragraph up / down one block", () => {
    const text = "A ^a\n\nB ^b\n\nC ^c\n";
    const up = planKeyboardMove(text, text.indexOf("B"), "up")!;
    expect(apply(text, up.changes)).toBe("B ^b\n\nA ^a\n\nC ^c\n");
    const down = planKeyboardMove(text, text.indexOf("B"), "down")!;
    expect(apply(text, down.changes)).toBe("A ^a\n\nC ^c\n\nB ^b\n");
    expect(planKeyboardMove(text, 0, "up")).toBeNull();
    expect(planKeyboardMove(text, text.indexOf("C"), "down")).toBeNull();
  });

  it("swaps same-level sections", () => {
    const text = "## One\n\none body\n\n## Two\n\ntwo body\n";
    const blocks = parseBlocks(text).blocks;
    expect(moveTarget(blocks, 2, "up")).toBe(0);
    const plan = planKeyboardMove(text, text.indexOf("## Two"), "up")!;
    expect(apply(text, plan.changes)).toBe("## Two\n\ntwo body\n\n## One\n\none body\n");
  });
});

describe("a block move in Yjs", () => {
  it("is one undo step", () => {
    const doc = new Y.Doc();
    const text = doc.getText("content");
    text.insert(0, NOTE);
    const undo = new Y.UndoManager(text, { trackedOrigins: new Set(["editor"]) });
    applyY(text, planBlockMove(NOTE, idx(NOTE, "close-p"), 0)!.changes);
    expect(text.toString()).not.toBe(NOTE);
    undo.undo();
    expect(text.toString()).toBe(NOTE);
  });

  it("merges with a teammate's concurrent edit in another block: both survive", () => {
    const a = new Y.Doc();
    const b = new Y.Doc();
    a.getText("content").insert(0, NOTE);
    Y.applyUpdate(b, Y.encodeStateAsUpdate(a));

    // A drags the Close section to the top; B types into the intro paragraph.
    const plan = planBlockMove(NOTE, idx(NOTE, "close-p") - 1, 0)!; // "## Close" → its section
    applyY(a.getText("content"), plan.changes);
    const tb = b.getText("content");
    const at = NOTE.indexOf("comes in.") + "comes in".length;
    b.transact(() => tb.insert(at, " from a sample account"), "editor");

    Y.applyUpdate(a, Y.encodeStateAsUpdate(b));
    Y.applyUpdate(b, Y.encodeStateAsUpdate(a));
    const merged = a.getText("content").toString();
    expect(b.getText("content").toString()).toBe(merged);
    const texts = parseBlocks(merged).blocks.map((x) => x.text);
    expect(texts[0]).toBe("## Close");
    expect(texts[1]).toBe("Send the proposal. ^close-p");
    expect(texts).toContain("Use this playbook when a new opportunity comes in from a sample account. ^intro");
    expect(texts).toContain("## Qualify the opportunity ^qualify");
  });
});

describe("a drag held by offsets", () => {
  const text = "A ^a\n\nB ^b\n\nC ^c\n";
  const blocks = parseBlocks(text).blocks;
  // Dragging C above A.
  const ref: DragRef = { source: blocks[2].startOffset, target: dragTarget(blocks, 0) };

  it("still moves the SAME block after a teammate adds one above it mid-drag", () => {
    const remote = ChangeSet.of({ from: 0, insert: "New ^n\n\n" }, text.length);
    const next = remote.apply(Text.of(text.split("\n"))).toString();
    const mapped = mapDragRef(ref, (p, a, del) => (del ? remote.mapPos(p, a, MapMode.TrackAfter) : remote.mapPos(p, a)))!;
    const plan = resolveDrop(next, mapped)!;
    expect(apply(next, plan.changes)).toBe("New ^n\n\nC ^c\n\nA ^a\n\nB ^b\n");
    // The index-based drop (2 → 0) would have moved B instead.
    expect(apply(next, planBlockMove(next, 2, 0)!.changes).startsWith("B ^b")).toBe(true);
  });

  it("is cancelled, never redirected, when the dragged block is deleted", () => {
    const map = (cs: ChangeSet) => (p: number, a: number, del: boolean) =>
      del ? cs.mapPos(p, a, MapMode.TrackAfter) : cs.mapPos(p, a);
    // Dragging B; a teammate deletes "B ^b\n\n", so C now starts where B did.
    const refB: DragRef = { source: blocks[1].startOffset, target: dragTarget(blocks, 0) };
    const delB = ChangeSet.of({ from: blocks[1].startOffset, to: blocks[2].startOffset }, text.length);
    expect(mapDragRef(refB, map(delB))).toBeNull();
    // Deleting C with the gap before it: C's start is gone too.
    const delC = ChangeSet.of({ from: text.indexOf("\n\nC"), to: text.length - 1 }, text.length);
    expect(mapDragRef(ref, map(delC))).toBeNull();
    // A deleted TARGET collapses onto the next block's start: the same drop line.
    const delA = ChangeSet.of({ from: 0, to: blocks[1].startOffset }, text.length);
    const afterA = delA.apply(Text.of(text.split("\n"))).toString();
    const plan = resolveDrop(afterA, mapDragRef(ref, map(delA))!)!;
    expect(apply(afterA, plan.changes)).toBe("C ^c\n\nB ^b\n");
  });

  it("drops at the end and refuses a drag with no target", () => {
    const toEnd: DragRef = { source: blocks[0].startOffset, target: dragTarget(blocks, blocks.length) };
    expect(toEnd.target).toBe("end");
    expect(apply(text, resolveDrop(text, toEnd)!.changes)).toBe("B ^b\n\nC ^c\n\nA ^a\n");
    expect(resolveDrop(text, { source: 0, target: null })).toBeNull();
  });
});
