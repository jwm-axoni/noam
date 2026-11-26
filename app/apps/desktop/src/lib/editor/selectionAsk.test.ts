import { EditorState } from "@codemirror/state";
import { describe, expect, it } from "vitest";
import { askBox, closeAskBox, openAskBox, selectionAskExtension, setAskTracked } from "./selectionAsk";

const text = "Every employee gets $500. Submit receipts within 30 days.\nNext line.";
const sel = "Submit receipts within 30 days.";
const from = text.indexOf(sel);
const to = from + sel.length;
const host = {} as HTMLElement;

function opened() {
  const s = EditorState.create({ doc: text, extensions: selectionAskExtension() });
  return s.update({ effects: openAskBox.of({ id: 1, from, to, host }) }).state;
}

describe("the Ask box in the editor", () => {
  it("opens on the selection, unchanged, with nothing tracked", () => {
    const b = askBox(opened())!;
    expect(b).toMatchObject({ id: 1, from, to, tracked: null, touched: false, changed: false });
  });

  it("draws tracked ranges without touching the text", () => {
    const s = opened().update({ effects: setAskTracked.of({ id: 1, tracked: [{ from, to, insert: "Upload receipts." }] }) }).state;
    expect(s.doc.toString()).toBe(text);
    expect(askBox(s)!.tracked).toEqual([{ from, to, insert: "Upload receipts." }]);
  });

  it("follows an edit elsewhere by mapping, and marks the text changed", () => {
    let s = opened().update({ effects: setAskTracked.of({ id: 1, tracked: [{ from, to, insert: "X" }] }) }).state;
    s = s.update({ changes: { from: 0, insert: "Hi. " } }).state;
    const b = askBox(s)!;
    expect(b.changed).toBe(true);
    expect(b.touched).toBe(false);
    expect(b.tracked).toEqual([{ from: from + 4, to: to + 4, insert: "X" }]);
    expect(s.sliceDoc(b.tracked![0].from, b.tracked![0].to)).toBe(sel);
  });

  it("an edit inside a tracked range drops the drawing (touched)", () => {
    let s = opened().update({ effects: setAskTracked.of({ id: 1, tracked: [{ from, to, insert: "X" }] }) }).state;
    s = s.update({ changes: { from: from + 3, to: from + 5, insert: "zz" } }).state;
    expect(askBox(s)!.touched).toBe(true);
  });

  it("only the box's own id is redrawn or closed", () => {
    let s = opened();
    s = s.update({ effects: setAskTracked.of({ id: 2, tracked: [{ from, to, insert: "X" }] }) }).state;
    expect(askBox(s)!.tracked).toBeNull();
    s = s.update({ effects: closeAskBox.of({ id: 2 }) }).state;
    expect(askBox(s)).not.toBeNull();
    s = s.update({ effects: closeAskBox.of({ id: 1 }) }).state;
    expect(askBox(s)).toBeNull();
  });
});
