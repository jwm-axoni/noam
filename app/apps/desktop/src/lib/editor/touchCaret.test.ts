// @vitest-environment jsdom
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, describe, expect, it } from "vitest";
import { holdCaret, touchCaret } from "./touchCaret";

let view: EditorView;
afterEach(() => view?.destroy());

const make = (doc: string) => {
  view = new EditorView({ state: EditorState.create({ doc, extensions: [touchCaret] }), parent: document.body });
  return view;
};
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("holdCaret", () => {
  it("puts back a caret that a stale DOM selection moved", async () => {
    make("Title line\n");
    holdCaret(view, 11);
    view.dispatch({ selection: { anchor: 0 }, userEvent: "select" });
    await tick();
    expect(view.state.selection.main.head).toBe(11);
  });

  it("follows typing, so the restore lands after what was typed", async () => {
    make("Title line\n");
    holdCaret(view, 11);
    view.dispatch({ changes: { from: 11, insert: "A" }, selection: { anchor: 12 }, userEvent: "input.type" });
    view.dispatch({ selection: { anchor: 11 }, userEvent: "select" });
    await tick();
    expect(view.state.selection.main.head).toBe(12);
  });

  it("leaves a real tap alone", async () => {
    make("Title line\n");
    holdCaret(view, 11);
    view.dispatch({ selection: { anchor: 3 }, userEvent: "select.pointer" });
    await tick();
    expect(view.state.selection.main.head).toBe(3);
  });
});
