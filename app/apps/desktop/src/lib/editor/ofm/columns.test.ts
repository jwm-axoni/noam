// @vitest-environment jsdom
//
// `::: columns` fences: the pure line parser, and the live-preview widget on
// the REAL editor stack (createEditorState), including the LINE-scope reveal
// and the guard that keeps a table inside a drawn fence from becoming a second
// overlapping block widget. Plus the folded callout (`[!note]-`) the "/" menu's
// Toggle writes, which starts closed when the note opens.

import { foldedRanges, unfoldEffect } from "@codemirror/language";
import { Compartment, EditorSelection } from "@codemirror/state";
import { type DecorationSet, EditorView } from "@codemirror/view";
import { beforeAll, describe, expect, it } from "vitest";
import { collapsedCalloutEffects } from "../folding";
import { createEditorState } from "../index";
import { setFocused } from "../reveal";
import { parseColumnBlocks, renderColumnInto } from "./columns";

beforeAll(() => {
  Range.prototype.getBoundingClientRect = () => new DOMRect();
  Range.prototype.getClientRects = () =>
    ({ length: 0, item: () => null, [Symbol.iterator]: function* () {} }) as unknown as DOMRectList;
});

describe("parseColumnBlocks", () => {
  it("splits a fence into columns on +++ lines, with offsets of the whole fence", () => {
    const text = "Intro\n\n::: columns\n## Left\nBook early.\n+++\n## Right\nFile receipts.\n:::\n\nAfter";
    const [b] = parseColumnBlocks(text);
    expect(b.columns).toEqual(["## Left\nBook early.", "## Right\nFile receipts."]);
    expect(text.slice(b.from, b.to)).toBe("::: columns\n## Left\nBook early.\n+++\n## Right\nFile receipts.\n:::");
  });

  it("finds several fences, and tolerates spaces after the markers", () => {
    const text = ":::  columns \nA\n+++  \nB\n::: \n\n::: columns\nC\n+++\nD\n+++\nE\n:::";
    expect(parseColumnBlocks(text).map((b) => b.columns)).toEqual([["A", "B"], ["C", "D", "E"]]);
  });

  it("leaves an unclosed fence as text", () => {
    expect(parseColumnBlocks("::: columns\nA\n+++\nB\n")).toEqual([]);
  });

  it("ignores a fence inside a code block, and does not nest", () => {
    expect(parseColumnBlocks("```\n::: columns\nA\n:::\n```")).toEqual([]);
    expect(parseColumnBlocks("~~~~md\n::: columns\nA\n:::\n~~~~\n::: columns\nB\n:::").map((b) => b.columns)).toEqual([["B"]]);
    const nested = parseColumnBlocks("::: columns\n::: columns\nA\n:::\nB\n:::");
    expect(nested).toHaveLength(1);
    expect(nested[0].columns).toEqual(["::: columns\nA"]);
  });

  it("needs the word columns and the fence at the line start", () => {
    expect(parseColumnBlocks("::: note\nA\n:::")).toEqual([]);
    expect(parseColumnBlocks("  ::: columns\nA\n:::")).toEqual([]);
  });

  it("keeps CRLF files' offsets right", () => {
    const text = "x\r\n::: columns\r\nA\r\n+++\r\nB\r\n:::\r\ny";
    const [b] = parseColumnBlocks(text);
    expect(text.slice(b.from, b.to)).toBe("::: columns\r\nA\r\n+++\r\nB\r\n:::\r");
    expect(b.columns).toEqual(["A\r", "B\r"]);
  });
});

describe("renderColumnInto", () => {
  it("draws headings, paragraphs, lists, tasks and quotes from DOM nodes only", () => {
    const el = document.createElement("div");
    renderColumnInto(el, "## Before\nBook **early** and\nask first.\n\n- one\n- [x] done\n1. first\n> quoted\n<img src=x onerror=alert(1)>");
    expect(el.querySelector(".cm-columns-h2")!.textContent).toBe("Before");
    expect(el.querySelector("p")!.textContent).toBe("Book early and ask first.");
    expect(el.querySelector("p strong")).not.toBeNull();
    expect(el.querySelectorAll("ul li")).toHaveLength(2);
    expect(el.querySelector("li.cm-columns-task.is-done")!.textContent).toBe("done");
    expect(el.querySelector("ol li")!.textContent).toBe("first");
    expect(el.querySelector("blockquote")!.textContent).toBe("quoted");
    expect(el.querySelector("img")).toBeNull();
  });
});

function mount(doc: string, cursor = 0): EditorView {
  const parent = document.createElement("div");
  document.body.appendChild(parent);
  const state = createEditorState({ doc, getTitles: () => [], onNavigate: () => {} } as never);
  const view = new EditorView({ state, parent });
  view.dispatch({ selection: EditorSelection.cursor(cursor) });
  return view;
}

const DOC = "Intro\n\n::: columns\n## Before you travel\nBook ahead.\n+++\n## After you're back\nSubmit receipts.\n:::\n\nAfter";

describe("columns in live preview", () => {
  it("draws an unedited fence as side-by-side columns", () => {
    const view = mount(DOC);
    const widget = view.dom.querySelector(".cm-columns") as HTMLElement;
    expect(widget).not.toBeNull();
    expect(widget.classList.contains("cm-block-inset")).toBe(true);
    expect(widget.style.getPropertyValue("--cm-columns")).toBe("2");
    expect([...widget.querySelectorAll(".cm-columns-h")].map((h) => h.textContent)).toEqual([
      "Before you travel",
      "After you're back",
    ]);
    // The fence markers are not drawn as lines.
    expect([...view.dom.querySelectorAll(".cm-line")].some((l) => l.textContent === "+++")).toBe(false);
    view.destroy();
  });

  it("shows the raw Markdown while the focused caret is on any line of the fence", () => {
    const view = mount(DOC);
    view.dispatch({ effects: setFocused.of(true), selection: EditorSelection.cursor(DOC.indexOf("+++")) });
    expect(view.dom.querySelector(".cm-columns")).toBeNull();
    expect([...view.dom.querySelectorAll(".cm-line")].some((l) => l.textContent === "+++")).toBe(true);
    view.dispatch({ selection: EditorSelection.cursor(0) });
    expect(view.dom.querySelector(".cm-columns")).not.toBeNull();
    view.destroy();
  });

  it("does not draw a table widget inside a drawn fence, and draws it again outside", () => {
    const doc = "Top\n\n::: columns\n| a | b |\n| --- | --- |\n| 1 | 2 |\n+++\nText\n:::\n\nEnd";
    const view = mount(doc);
    expect(view.dom.querySelector(".cm-columns")).not.toBeNull();
    // Edit the fence (raw), then leave it: no overlapping block replaces throw.
    view.dispatch({ effects: setFocused.of(true), selection: EditorSelection.cursor(doc.indexOf("Text")) });
    expect(view.dom.querySelector(".cm-columns")).toBeNull();
    expect(() => view.dispatch({ selection: EditorSelection.cursor(0) })).not.toThrow();
    expect(view.dom.querySelector(".cm-columns")).not.toBeNull();
    view.destroy();
  });
});

/** Every block replace the view draws right now, from every decoration source. */
function blockReplaces(view: EditorView): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  for (const source of view.state.facet(EditorView.decorations)) {
    const set = (typeof source === "function" ? source(view) : source) as DecorationSet;
    set.between(0, view.state.doc.length, (from, to, deco) => {
      if (deco.spec.block && from < to) out.push([from, to]);
    });
  }
  return out.sort((a, b) => a[0] - b[0]);
}

function expectNoOverlap(view: EditorView) {
  const ranges = blockReplaces(view);
  for (let i = 1; i < ranges.length; i++) expect(ranges[i][0]).toBeGreaterThanOrEqual(ranges[i - 1][1]);
  return ranges;
}

describe("blocks outside a drawn fence", () => {
  it("still draw when the note also has columns", () => {
    const doc = "| a | b |\n| --- | --- |\n| 1 | 2 |\n\n::: columns\nA\n+++\nB\n:::\n\n<div>hi</div>\n";
    const view = mount(doc, doc.length);
    expect(view.dom.querySelector(".cm-columns")).not.toBeNull();
    const ranges = expectNoOverlap(view);
    // The columns widget plus the table and the HTML block outside it.
    expect(ranges.length).toBeGreaterThanOrEqual(3);
    view.destroy();
  });
});

describe("links inside a drawn column", () => {
  for (const mode of ["live", "reading"] as const) {
    it(`follows a [[wikilink]] and a [link](dest) in ${mode} mode`, () => {
      const navigated: string[] = [];
      const opened: string[] = [];
      const parent = document.createElement("div");
      document.body.appendChild(parent);
      const doc = "Top\n\n::: columns\nSee [[Travel policy|the policy]]\n+++\nOr [the form](Forms/Expense.md)\n:::\n\nEnd";
      const state = createEditorState({
        doc,
        getTitles: () => [],
        onNavigate: (t: string) => navigated.push(t),
        onOpenLink: (h: string) => opened.push(h),
        viewMode: { mode, compartment: new Compartment() },
      } as never);
      const view = new EditorView({ state, parent });
      const widget = view.dom.querySelector(".cm-columns")!;
      expect(widget).not.toBeNull();
      const wiki = widget.querySelector(".cm-wikilink")!;
      const down = new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 });
      wiki.dispatchEvent(down);
      expect(navigated).toEqual(["Travel policy"]);
      expect(down.defaultPrevented).toBe(true);
      widget.querySelector(".cm-md-link")!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 }));
      expect(opened).toEqual(["Forms/Expense.md"]);
      // The click did not reveal the fence.
      expect(view.dom.querySelector(".cm-columns")).not.toBeNull();
      view.destroy();
    });
  }
});

describe("columns next to block nodes that cross the fence", () => {
  it("a table that swallows the closing ::: leaves the fence as text", () => {
    const doc = "::: columns\nA\n+++\n| a | b |\n| --- | --- |\n| 1 | 2 |\n:::\nEnd";
    const view = mount(doc, doc.length);
    expect(view.dom.querySelector(".cm-columns")).toBeNull();
    expectNoOverlap(view);
    view.destroy();
  });

  it("an HTML block inside the fence that runs past it is drawn once, the fence not at all", () => {
    const doc = "::: columns\n<div>hi</div>\n+++\nB\n:::\nafter";
    const view = mount(doc, doc.length);
    expect(view.dom.querySelector(".cm-columns")).toBeNull();
    const ranges = expectNoOverlap(view);
    expect(ranges.filter(([f]) => f === doc.indexOf("<div>"))).toHaveLength(1);
    view.destroy();
  });

  it("an HTML block above the fence that swallows ::: columns leaves the fence as text", () => {
    const doc = "<div>x</div>\n::: columns\nA\n+++\nB\n:::\n\nEnd";
    const view = mount(doc, doc.length);
    expect(view.dom.querySelector(".cm-columns")).toBeNull();
    expectNoOverlap(view);
    view.destroy();
  });

  it("a fence with a blank line before its table still draws, with no overlap", () => {
    const doc = "Top\n\n::: columns\n| a | b |\n| --- | --- |\n| 1 | 2 |\n\n+++\nText\n:::\n\nEnd";
    const view = mount(doc, 0);
    expect(view.dom.querySelector(".cm-columns")).not.toBeNull();
    expectNoOverlap(view);
    view.destroy();
  });
});

describe("folded callouts (the Toggle block)", () => {
  it("folds a [!type]- callout's body and leaves plain callouts open", () => {
    const doc = "> [!note]- Title\n> Hidden body\n\n> [!tip] Open\n> Visible";
    const view = mount(doc);
    const effects = collapsedCalloutEffects(view.state);
    expect(effects).toHaveLength(1);
    view.dispatch({ effects });
    const ranges: Array<[number, number]> = [];
    foldedRanges(view.state).between(0, doc.length, (from, to) => {
      ranges.push([from, to]);
    });
    expect(ranges).toEqual([["> [!note]- Title".length, "> [!note]- Title\n> Hidden body".length]]);
    // Already folded: nothing more to do.
    expect(collapsedCalloutEffects(view.state)).toEqual([]);
    view.destroy();
  });

  it("folds toggles by itself as the note opens", async () => {
    const view = mount("> [!note]- Title\n> Hidden body");
    await Promise.resolve();
    let folded = 0;
    foldedRanges(view.state).between(0, view.state.doc.length, () => {
      folded++;
    });
    expect(folded).toBe(1);
    view.destroy();
  });

  function foldCount(view: EditorView): number {
    let n = 0;
    foldedRanges(view.state).between(0, view.state.doc.length, () => {
      n++;
    });
    return n;
  }

  it("folds toggles when a note that opened empty gets its content later (sync)", async () => {
    const view = mount("");
    await Promise.resolve();
    const doc = "> [!note]- Title\n> Hidden body\n\n> [!tip]- Second\n> More";
    view.dispatch({ changes: { from: 0, insert: doc } });
    await Promise.resolve();
    expect(foldCount(view)).toBe(2);

    // The reader opens one; a later remote edit does not fold it again.
    const first: Array<[number, number]> = [];
    foldedRanges(view.state).between(0, 20, (from, to) => {
      first.push([from, to]);
    });
    view.dispatch({ effects: unfoldEffect.of({ from: first[0][0], to: first[0][1] }) });
    view.dispatch({ changes: { from: view.state.doc.length, insert: "\n\nTail" } });
    await Promise.resolve();
    expect(foldCount(view)).toBe(1);
    view.destroy();
  });

  it("leaves a toggle the user writes into an empty note open", async () => {
    const view = mount("");
    view.dispatch({ changes: { from: 0, insert: "> [!note]- Title\n> Content" }, userEvent: "input.complete" });
    await Promise.resolve();
    expect(foldCount(view)).toBe(0);
    view.destroy();
  });
});
