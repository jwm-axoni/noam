// @vitest-environment jsdom
import { EditorView } from "@codemirror/view";
import { describe, expect, it } from "vitest";
import { createEditorState } from "../index";
import { setFocused } from "../reveal";
import { parseMention } from "./mention";

function mount(doc: string): EditorView {
  const parent = document.createElement("div");
  document.body.appendChild(parent);
  return new EditorView({
    state: createEditorState({ doc, getTitles: () => [], onNavigate: () => {} } as never),
    parent,
  });
}

const shown = (view: EditorView) =>
  Array.from(view.contentDOM.querySelectorAll(".cm-line"))
    .map((l) => l.textContent ?? "")
    .join("\n");

describe("parseMention", () => {
  it("decodes the display name", () => {
    expect(parseMention("<@person3:n=Chris%20Jones>")).toEqual({
      label: "Chris Jones",
      kind: "person3",
      id: null,
    });
  });

  it("reads the name next to a contact id", () => {
    const m = parseMention("<@person3:c=91bbb562-a9f8-4cc9-942a-852df4a726a0;n=Paul>");
    expect(m?.label).toBe("Paul");
    expect(m?.id).toBe("91bbb562-a9f8-4cc9-942a-852df4a726a0");
  });

  it("falls back to the id, then the kind, and survives bad escapes", () => {
    expect(parseMention("<@person3:c=abc>")?.label).toBe("abc");
    expect(parseMention("<@person3:>")?.label).toBe("person3");
    expect(parseMention("<@person3:n=100%>")?.label).toBe("100%");
  });

  it("is not fooled by an email autolink or plain angle brackets", () => {
    expect(parseMention("<me@example.com>")).toBeNull();
    expect(parseMention("<@ person>")).toBeNull();
  });
});

describe("mention pills", () => {
  it("shows the name in place of the token, leaving the file text alone", () => {
    const doc = "- <@person3:n=Chris%20Jones> (CISO) was tasked by <@person3:n=Joe>";
    const view = mount(doc);
    expect(shown(view)).toBe("Chris Jones (CISO) was tasked by Joe");
    const pills = view.contentDOM.querySelectorAll(".cm-mention");
    expect(Array.from(pills, (p) => p.textContent)).toEqual(["Chris Jones", "Joe"]);
    expect(view.state.doc.toString()).toBe(doc);
    view.destroy();
  });

  it("renders in a heading too", () => {
    const view = mount("## <@person3:n=Kafir> and Hosting");
    expect(shown(view)).toBe("Kafir and Hosting");
    view.destroy();
  });

  it("unfolds to the raw token while the caret is on it", () => {
    const doc = "Ask <@person3:n=Sanam> today";
    const view = mount(doc);
    view.dispatch({ effects: setFocused.of(true), selection: { anchor: doc.indexOf("Sanam") } });
    expect(shown(view)).toBe(doc);
    view.dispatch({ selection: { anchor: doc.length } });
    expect(shown(view)).toBe("Ask Sanam today");
    view.destroy();
  });

  it("leaves a token inside code as code", () => {
    const view = mount("`<@person3:n=Joe>`");
    expect(view.contentDOM.querySelector(".cm-mention")).toBeNull();
    view.destroy();
  });
});
