// @vitest-environment jsdom

// Ctrl/⌘ + K means "insert link" inside the editor and "open Search" everywhere else in the web
// app. The page-wide Search listener sits on `document` and fires after CodeMirror's own keydown
// handler, so the editor has to mark the press handled and the page has to respect that.

import { afterEach, describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { formattingKeymap } from "./formatting";
import { opensSearch } from "../../web/shell";

let views: EditorView[] = [];
afterEach(() => {
  for (const v of views) v.destroy();
  views = [];
  document.body.replaceChildren();
});

function mount(doc: string, from: number, to: number, readOnly = false): EditorView {
  const parent = document.createElement("div");
  document.body.append(parent);
  const view = new EditorView({
    parent,
    state: EditorState.create({
      doc,
      selection: { anchor: from, head: to },
      extensions: [formattingKeymap(), ...(readOnly ? [EditorState.readOnly.of(true), EditorView.editable.of(false)] : [])],
    }),
  });
  views.push(view);
  return view;
}

/** Press Ctrl+K (jsdom is not a Mac, so Mod is Ctrl) on the editor and report whether the page-wide listener would open Search. */
function press(view: EditorView): { searchOpened: boolean } {
  let searchOpened = false;
  const onDoc = (e: KeyboardEvent) => {
    if (opensSearch(e)) searchOpened = true;
  };
  document.addEventListener("keydown", onDoc);
  view.contentDOM.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true, cancelable: true }));
  document.removeEventListener("keydown", onDoc);
  return { searchOpened };
}

describe("Ctrl/⌘ + K in the editor", () => {
  it("inserts a link and does not open Search", () => {
    const view = mount("see docs", 4, 8);
    expect(press(view).searchOpened).toBe(false);
    expect(view.state.doc.toString()).toBe("see [docs]()");
    expect(view.state.selection.main.head).toBe("see [docs](".length);
  });

  it("still opens Search from a read-only page, where there is no link to insert", () => {
    const view = mount("see docs", 4, 8, true);
    expect(press(view).searchOpened).toBe(true);
    expect(view.state.doc.toString()).toBe("see docs");
  });
});

describe("opensSearch", () => {
  const base = { key: "k", metaKey: false, ctrlKey: true, altKey: false, shiftKey: false, defaultPrevented: false };
  it("opens on an unhandled Ctrl/⌘ + K", () => {
    expect(opensSearch(base)).toBe(true);
    expect(opensSearch({ ...base, ctrlKey: false, metaKey: true })).toBe(true);
  });
  it("stays shut when something already handled the press", () => {
    expect(opensSearch({ ...base, defaultPrevented: true })).toBe(false);
  });
  it("stays shut for other chords", () => {
    expect(opensSearch({ ...base, shiftKey: true })).toBe(false);
    expect(opensSearch({ ...base, key: "b" })).toBe(false);
  });
});
