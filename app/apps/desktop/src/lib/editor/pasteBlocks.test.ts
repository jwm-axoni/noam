// @vitest-environment jsdom
//
// A pasted list (or heading, quote, table, fence) never glues onto the text at
// the caret: "Intro|" + "- a\n- b" used to become "Intro- a\n- b", so the
// first item turned into paragraph text and the list lost an item.

import { Compartment, EditorSelection } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, describe, expect, it } from "vitest";
import { createEditorState } from "./index";
import { planBlockPaste } from "./paste";

const options = { getTitles: () => [], onNavigate: () => {} };
const views: EditorView[] = [];
afterEach(() => {
  while (views.length) views.pop()!.destroy();
});

/** `doc` with a `|` where the caret goes (or `[` `]` around a selection). */
function mount(marked: string) {
  const sel = marked.includes("|")
    ? { anchor: marked.indexOf("|") }
    : { anchor: marked.indexOf("["), head: marked.indexOf("]") - 1 };
  const doc = marked.replace(/[|[\]]/g, "");
  const parent = document.createElement("div");
  document.body.appendChild(parent);
  const view = new EditorView({
    state: createEditorState({ doc, ...options, viewMode: { mode: "live", compartment: new Compartment() } }),
    parent,
  });
  view.dispatch({ selection: sel });
  views.push(view);
  return view;
}

function paste(view: EditorView, flavors: Record<string, string>) {
  const data = { items: [], files: [], getData: (t: string) => flavors[t] ?? "" } as unknown as DataTransfer;
  const event = new Event("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "clipboardData", { value: data });
  view.contentDOM.dispatchEvent(event);
  return event.defaultPrevented;
}

/** The doc with `|` at the caret. */
function shown(view: EditorView) {
  const doc = view.state.doc.toString();
  const at = view.state.selection.main.head;
  return doc.slice(0, at) + "|" + doc.slice(at);
}

const LIST = "- a\n- b";
const HTML_LIST = "<ul><li>a</li><li>b</li></ul>";

describe("a pasted list gets its own lines", () => {
  it("plain list at the end of a paragraph line", () => {
    const view = mount("Intro|");
    expect(paste(view, { "text/plain": LIST })).toBe(true);
    expect(shown(view)).toBe("Intro\n\n- a\n- b|");
  });

  it("rich list (Google Docs, a web page) at the end of a line", () => {
    const view = mount("Intro|");
    paste(view, { "text/plain": "a\nb", "text/html": HTML_LIST });
    expect(shown(view)).toBe("Intro\n\n- a\n- b|");
  });

  it("list in the middle of a line: the rest of the line moves below it", () => {
    const view = mount("Before |after");
    paste(view, { "text/plain": LIST });
    expect(shown(view)).toBe("Before \n\n- a\n- b|\n\nafter");
  });

  it("list at the start of a non-empty line", () => {
    const view = mount("|after");
    paste(view, { "text/plain": "a\nb", "text/html": HTML_LIST });
    expect(view.state.doc.toString()).toBe("- a\n- b\n\nafter");
  });

  it("list after a list item joins the same list", () => {
    const view = mount("- one|");
    paste(view, { "text/plain": LIST });
    expect(shown(view)).toBe("- one\n- a\n- b|");
  });

  it("list on an empty bullet replaces the empty marker (no '- - a')", () => {
    const view = mount("- one\n- |");
    paste(view, { "text/plain": LIST });
    expect(shown(view)).toBe("- one\n- a\n- b|");
  });

  it("list on an empty nested bullet keeps the indent on every line", () => {
    const view = mount("- one\n  - |");
    paste(view, { "text/plain": "a\nb", "text/html": HTML_LIST });
    expect(shown(view)).toBe("- one\n  - a\n  - b|");
  });

  it("numbered and task lists too", () => {
    const view = mount("Steps:|");
    paste(view, { "text/plain": "1. Open\n2. Save" });
    expect(view.state.doc.toString()).toBe("Steps:\n\n1. Open\n2. Save");
    const tasks = mount("Todo|");
    paste(tasks, { "text/plain": "- [ ] x\n- [x] y" });
    expect(tasks.state.doc.toString()).toBe("Todo\n\n- [ ] x\n- [x] y");
  });

  it("a selection is replaced and the list still lands on its own lines", () => {
    const view = mount("Keep [this] end");
    paste(view, { "text/plain": LIST });
    expect(view.state.doc.toString()).toBe("Keep \n\n- a\n- b\n\n end");
  });

  it("one undo takes the whole paste back", async () => {
    const { undo } = await import("@codemirror/commands");
    const view = mount("Intro|");
    paste(view, { "text/plain": LIST });
    undo(view);
    expect(view.state.doc.toString()).toBe("Intro");
  });
});

describe("review round 1", () => {
  it("a list pasted at the start of a list item stays one tight list", () => {
    const view = mount("- one\n|- three");
    paste(view, { "text/plain": LIST });
    expect(shown(view)).toBe("- one\n- a\n- b|\n- three");
  });

  it("a list pasted over a whole list line stays one tight list", () => {
    const view = mount("- one\n[- two\n]- three");
    paste(view, { "text/plain": "- a\n- b\n" });
    expect(view.state.doc.toString()).toBe("- one\n- a\n- b\n- three");
  });

  it("a heading pasted on an empty bullet replaces the empty marker", () => {
    const view = mount("- one\n- |");
    paste(view, { "text/plain": "# H\nbody" });
    expect(shown(view)).toBe("- one\n# H\nbody|");
  });

  it("inside the frontmatter nothing is moved", () => {
    const view = mount("---\ntitle: x|\n---\nBody");
    paste(view, { "text/plain": LIST });
    expect(view.state.doc.toString()).toBe("---\ntitle: x- a\n- b\n---\nBody");
  });

  it("a paragraph on the next line stays its own paragraph", () => {
    const view = mount("Intro|\nFollowing paragraph");
    paste(view, { "text/plain": "- a\n- b\n\n" });
    expect(view.state.doc.toString()).toBe("Intro\n\n- a\n- b\n\nFollowing paragraph");
    const list = mount("- one|\n- three");
    paste(list, { "text/plain": "- a\n- b" });
    expect(list.state.doc.toString()).toBe("- one\n- a\n- b\n- three");
  });

  it("CRLF from the clipboard is normalised", () => {
    const view = mount("Intro|");
    paste(view, { "text/plain": "- a\r\n- b" });
    expect(shown(view)).toBe("Intro\n\n- a\n- b|");
  });

  it("multi-cursor pastes are left to the editor", () => {
    const view = mount("a|");
    view.dispatch({ selection: EditorSelection.create([EditorSelection.cursor(0), EditorSelection.cursor(1)]) });
    expect(planBlockPaste(view.state, "- x\n- y")).toBeNull();
  });
});

describe("other blocks get their own lines too", () => {
  it("heading, quote and table from Markdown source", () => {
    for (const md of ["# Title\nbody", "> quote\n> more", "| A | B |\n| --- | --- |\n| 1 | 2 |"]) {
      const view = mount("Text|");
      paste(view, { "text/plain": md });
      expect(view.state.doc.toString()).toBe(`Text\n\n${md}`);
    }
  });

  it("VS Code Markdown (plain + styled HTML) mid-line", () => {
    const view = mount("Text|");
    paste(view, {
      "text/plain": "- a\n- b",
      "text/html": `<div style="white-space: pre;"><div>- a</div><div>- b</div></div>`,
    });
    expect(view.state.doc.toString()).toBe("Text\n\n- a\n- b");
  });

  it("raw HTML source becomes a fence on its own lines", () => {
    const view = mount("Text|");
    paste(view, { "text/plain": "<div>\n<p>Hi</p>\n</div>" });
    expect(view.state.doc.toString()).toBe("Text\n\n```html\n<div>\n<p>Hi</p>\n</div>\n```");
  });
});

describe("what stays the same", () => {
  it("a list on an empty line pastes exactly as before", () => {
    const view = mount("Intro\n|");
    paste(view, { "text/plain": LIST });
    expect(view.state.doc.toString()).toBe("Intro\n- a\n- b");
  });

  it("a one-line plain paste that starts like a list stays inline", () => {
    const view = mount("Then |");
    paste(view, { "text/plain": "- not a list" });
    expect(view.state.doc.toString()).toBe("Then - not a list");
  });

  it("prose and inline rich text still paste inline", () => {
    const view = mount("Say |");
    paste(view, { "text/plain": "hello\nworld" });
    expect(view.state.doc.toString()).toBe("Say hello\nworld");
    const rich = mount("Say |");
    paste(rich, { "text/plain": "bold", "text/html": "<b>bold</b>" });
    expect(rich.state.doc.toString()).toBe("Say **bold**");
  });

  it("inside a code block a list pastes literally", () => {
    const view = mount("```\ncode|\n```");
    paste(view, { "text/plain": LIST });
    expect(view.state.doc.toString()).toBe("```\ncode- a\n- b\n```");
  });

  it("a bare URL over a selection still makes a link", () => {
    const view = mount("See [docs] now");
    paste(view, { "text/plain": "https://example.com" });
    expect(view.state.doc.toString()).toBe("See [docs](https://example.com) now");
  });
});
