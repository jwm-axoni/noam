// @vitest-environment jsdom
//
// List geometry from ./indentGuides: the hanging indent that keeps a wrapped
// item's later rows under its text, and one guide per parent item. jsdom does
// no layout, so these pin the line decorations; the pixels were checked in a
// phone-sized browser.
import { EditorView } from "@codemirror/view";
import { describe, expect, it } from "vitest";
import { createEditorState } from "./index";

function mount(doc: string): EditorView {
  const parent = document.createElement("div");
  document.body.appendChild(parent);
  return new EditorView({
    state: createEditorState({ doc, getTitles: () => [], onNavigate: () => {} } as never),
    parent,
  });
}

const lines = (view: EditorView) => Array.from(view.contentDOM.querySelectorAll<HTMLElement>(".cm-line"));
// Normalised by the browser ("--x: v;"), so compare without the spaces.
const style = (el: HTMLElement) => (el.getAttribute("style") ?? "").replace(/:\s+/g, ":");

describe("list layout", () => {
  it("hangs every bullet line by its indent plus the marker box", () => {
    const view = mount("- top\n    - nested");
    const [top, nested] = lines(view);
    expect(top.classList.contains("cm-hang")).toBe(true);
    expect(style(top)).toContain("--hang:calc(0 * var(--indent-space, 0.27em) + var(--list-marker-width)");
    expect(style(nested)).toContain("--hang:calc(4 * var(--indent-space, 0.27em) + var(--list-marker-width)");
    view.destroy();
  });

  it("draws ONE guide for a four-space nested item, under its parent's marker", () => {
    const view = mount("- top\n    - nested\n        - third");
    const [top, nested, third] = lines(view);
    expect(top.classList.contains("cm-list-guides")).toBe(false);
    expect(nested.classList.contains("cm-list-guides")).toBe(true);
    expect(nested.classList.contains("cm-indent-guides")).toBe(false);
    expect(style(nested).match(/linear-gradient/g)).toHaveLength(1);
    expect(style(nested)).toContain("--guide-pos:calc(0 * var(--indent-space, 0.27em) + var(--list-guide-offset)) 0");
    expect(style(third).match(/linear-gradient/g)).toHaveLength(2);
    expect(style(third)).toContain("calc(4 * var(--indent-space, 0.27em) + var(--list-guide-offset)) 0");
    view.destroy();
  });

  it("boxes a leading tab so its width does not depend on tab stops", () => {
    const view = mount("- top\n\t- tabbed");
    const tabbed = lines(view)[1];
    expect(tabbed.querySelector(".cm-list-tab")).not.toBeNull();
    expect(style(tabbed)).toContain("--hang:calc(4 * var(--indent-space, 0.27em)");
    expect(view.state.doc.line(2).text).toBe("\t- tabbed");
    view.destroy();
  });

  it("hangs a continuation line by its indent alone", () => {
    const view = mount("- item\n  more text");
    const cont = lines(view)[1];
    expect(style(cont)).toContain("--hang:calc(2 * var(--indent-space, 0.27em) + 0px)");
    view.destroy();
  });

  it("hangs tasks and ordered items by their rendered marker", () => {
    const view = mount("intro\n\n- [ ] task\n\n1. first\n10. tenth");
    const all = lines(view);
    expect(style(all[2])).toContain("1.3em + var(--indent-space, 0.27em)");
    expect(style(all[4])).toContain("1.00em");
    expect(style(all[5])).toContain("1.60em");
    view.destroy();
  });

  it("leaves code inside a list on the plain per-unit guides", () => {
    const view = mount("- item\n\n  ```\n  code\n  ```");
    const code = lines(view)[3];
    expect(code.classList.contains("cm-hang")).toBe(false);
    view.destroy();
  });
});
