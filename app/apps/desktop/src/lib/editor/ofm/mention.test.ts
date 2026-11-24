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
    expect(parseMention("<@person3:n=Alex%20Rivera>")).toEqual({
      label: "Alex Rivera",
      kind: "person3",
      id: null,
    });
  });

  it("reads the name next to a contact id", () => {
    const m = parseMention("<@person3:c=0f6c1d2e-1111-4c9a-9a2b-1234567890ab;n=Sam>");
    expect(m?.label).toBe("Sam");
    expect(m?.id).toBe("0f6c1d2e-1111-4c9a-9a2b-1234567890ab");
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
    const doc = "- <@person3:n=Alex%20Rivera> was tasked by <@person3:n=Jordan>";
    const view = mount(doc);
    expect(shown(view)).toBe("Alex Rivera was tasked by Jordan");
    const pills = view.contentDOM.querySelectorAll(".cm-mention");
    expect(Array.from(pills, (p) => p.textContent)).toEqual(["Alex Rivera", "Jordan"]);
    expect(view.state.doc.toString()).toBe(doc);
    view.destroy();
  });

  it("renders in a heading too", () => {
    const view = mount("## <@person3:n=Morgan> and Hosting");
    expect(shown(view)).toBe("Morgan and Hosting");
    view.destroy();
  });

  it("unfolds to the raw token while the caret is on it", () => {
    const doc = "Ask <@person3:n=Priya> today";
    const view = mount(doc);
    view.dispatch({ effects: setFocused.of(true), selection: { anchor: doc.indexOf("Priya") } });
    expect(shown(view)).toBe(doc);
    view.dispatch({ selection: { anchor: doc.length } });
    expect(shown(view)).toBe("Ask Priya today");
    view.destroy();
  });

  it("leaves a token inside code as code", () => {
    const view = mount("`<@person3:n=Jordan>`");
    expect(view.contentDOM.querySelector(".cm-mention")).toBeNull();
    view.destroy();
  });
});
