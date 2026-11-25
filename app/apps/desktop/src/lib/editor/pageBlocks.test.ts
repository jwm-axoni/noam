import { ChangeSet, EditorState, Text } from "@codemirror/state";
import { parseBlocks } from "@noam/contracts/blocks";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import {
  anchorRanges,
  dragRefFor,
  dragSourceIndex,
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

  it("swaps with a previous sibling section that has a subheading", () => {
    const text = "## One\n\n### Child\n\nchild body\n\n## Two\n\ntwo body\n";
    const blocks = parseBlocks(text).blocks;
    expect(moveTarget(blocks, 3, "up")).toBe(0);
    const plan = planKeyboardMove(text, text.indexOf("## Two"), "up")!;
    expect(apply(text, plan.changes)).toBe("## Two\n\ntwo body\n\n## One\n\n### Child\n\nchild body\n");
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

describe("a drag held by offsets and content", () => {
  const text = "A ^a\n\nB ^b\n\nC ^c\n";
  const blocks = parseBlocks(text).blocks;
  const edit = (doc: string, spec: { from: number; to?: number; insert?: string }) => {
    const cs = ChangeSet.of(spec, doc.length);
    return { cs, next: cs.apply(Text.of(doc.split("\n"))).toString() };
  };
  /** Pick up block `index`, aim at boundary `to`, let `spec` land, then resolve. */
  const dragThrough = (doc: string, index: number, to: number, spec: { from: number; to?: number; insert?: string }) => {
    const bs = parseBlocks(doc).blocks;
    const ref: DragRef = { ...dragRefFor(doc, bs, index), target: dragTarget(bs, to) };
    const { cs, next } = edit(doc, spec);
    const mapped = mapDragRef(ref, (p, a) => cs.mapPos(p, a));
    return { next, mapped, index: dragSourceIndex(next, parseBlocks(next).blocks, mapped), plan: resolveDrop(next, mapped) };
  };

  it("still moves the SAME block after a teammate adds one above it mid-drag", () => {
    const { next, plan } = dragThrough(text, 2, 0, { from: 0, insert: "New ^n\n\n" });
    expect(apply(next, plan!.changes)).toBe("New ^n\n\nC ^c\n\nA ^a\n\nB ^b\n");
    // The index-based drop (2 → 0) would have moved B instead.
    expect(apply(next, planBlockMove(next, 2, 0)!.changes).startsWith("B ^b")).toBe(true);
  });

  it("keeps the drag through edits in OTHER blocks, before and after it", () => {
    const { next, plan } = dragThrough(text, 1, 0, { from: text.length - 1, insert: " more" });
    expect(apply(next, plan!.changes)).toBe("B ^b\n\nA ^a\n\nC ^c more\n");
  });

  it("is cancelled, never redirected, when the dragged block is deleted", () => {
    // Dragging B; a teammate deletes "B ^b\n\n", so C now starts where B did.
    expect(dragThrough(text, 1, 0, { from: blocks[1].startOffset, to: blocks[2].startOffset }).plan).toBeNull();
    // Deleting C with the gap before it.
    expect(dragThrough(text, 2, 0, { from: text.indexOf("\n\nC"), to: text.length - 1 }).plan).toBeNull();
    // An edit INSIDE the dragged block cancels too: it is not the block picked up.
    expect(dragThrough(text, 1, 0, { from: blocks[1].startOffset + 1, insert: "x" }).plan).toBeNull();
  });

  it("a deleted TARGET collapses onto the next block's start: the same drop line", () => {
    const { next, plan } = dragThrough(text, 2, 0, { from: 0, to: blocks[1].startOffset });
    expect(apply(next, plan!.changes)).toBe("C ^c\n\nB ^b\n");
  });

  // An edit that arrives as a trimmed span (MCP update_note, disk ingest)
  // inserts AFTER a shared marker: the start offset stays put while a new
  // block begins there. The drag must cancel, not move the new block.
  it.each([
    ["heading", "Intro\n\n## Goals\n\nText\n", "## Goals", "## ", "Risks\n\n## "],
    ["list", "Intro\n\n- Goals\n\nText\n", "- Goals", "- ", "Risks\n\nText\n\n- "],
    ["task", "Intro\n\n- [ ] Goals\n\nText\n", "- [ ] Goals", "- [ ] ", "Risks\n\nText\n\n- [ ] "],
    ["table", "Intro\n\n| a | b |\n| - | - |\n| 1 | 2 |\n\nText\n", "| a | b |", "| ", "Risks |\n\nText\n\n| "],
  ])("cancels when a new %s is inserted after the dragged block's own marker", (_kind, doc, head, marker, inserted) => {
    const bs = parseBlocks(doc).blocks;
    const index = bs.findIndex((b) => doc.slice(b.startOffset).startsWith(head));
    const at = doc.indexOf(head) + marker.length;
    const r = dragThrough(doc, index, 0, { from: at, insert: inserted });
    // A block DOES start at the old offset now (the new one): that is the trap.
    expect(parseBlocks(r.next).blocks.some((b) => b.startOffset === r.mapped.source)).toBe(true);
    expect(r.index).toBe(-1);
    expect(r.plan).toBeNull();
  });

  it("drops at the end and refuses a drag with no target", () => {
    const toEnd: DragRef = { ...dragRefFor(text, blocks, 0), target: dragTarget(blocks, blocks.length) };
    expect(toEnd.target).toBe("end");
    expect(apply(text, resolveDrop(text, toEnd)!.changes)).toBe("B ^b\n\nC ^c\n\nA ^a\n");
    expect(resolveDrop(text, { ...dragRefFor(text, blocks, 0), target: null })).toBeNull();
  });
});
