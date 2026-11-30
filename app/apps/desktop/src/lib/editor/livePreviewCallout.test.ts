// @vitest-environment jsdom
//
// A callout's body lines are ordinary quote lines: their `> ` folds away like
// any blockquote's. The `[!type]` head is ofm/callout.ts's, and the guard that
// keeps live preview off it must not reach past the head into the body.
import { EditorView } from "@codemirror/view";
import { describe, expect, it } from "vitest";
import { createEditorState } from "./index";
import { setFocused } from "./reveal";

function mount(doc: string): EditorView {
  const parent = document.createElement("div");
  document.body.appendChild(parent);
  const view = new EditorView({
    state: createEditorState({ doc, getTitles: () => [], onNavigate: () => {} } as never),
    parent,
  });
  view.dispatch({ effects: setFocused.of(true) });
  return view;
}

const lines = (view: EditorView) =>
  Array.from(view.contentDOM.querySelectorAll(".cm-line")).map((l) => l.textContent ?? "");

describe("live preview: callout body lines", () => {
  it("hides the quote mark on every body line after the title", () => {
    const doc = "intro\n\n> [!tip] Start here\n> first body line\n> second body line\n\nend";
    const view = mount(doc);
    view.dispatch({ selection: { anchor: doc.length } });
    const shown = lines(view);
    expect(shown.some((l) => l.includes("first body line"))).toBe(true);
    for (const l of shown) expect(l.trimStart().startsWith(">")).toBe(false);
    view.destroy();
  });

  it("hides the body's quote mark for a callout with no title text", () => {
    const doc = "intro\n\n> [!note]\n> body\n\nend";
    const view = mount(doc);
    view.dispatch({ selection: { anchor: doc.length } });
    const body = lines(view).find((l) => l.includes("body"));
    expect(body?.trimStart().startsWith(">")).toBe(false);
    view.destroy();
  });

  it("keeps the [!type] head out of live preview's hands", () => {
    // Editing the head line keeps `[!tip]` exactly as typed (no folded `[`/`]`).
    const doc = "> [!tip] Start here\n> body";
    const view = mount(doc);
    view.dispatch({ selection: { anchor: doc.indexOf("!tip") + 1 } });
    expect(lines(view)[0]).toContain("[!tip]");
    view.destroy();
  });

  it("still hides a plain quote's marks", () => {
    const doc = "intro\n\n> one\n> two\n\nend";
    const view = mount(doc);
    view.dispatch({ selection: { anchor: doc.length } });
    for (const l of lines(view)) expect(l.startsWith(">")).toBe(false);
    view.destroy();
  });
});
