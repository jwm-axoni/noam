// @vitest-environment jsdom
//
// Regression: block-level live-preview widgets (raw HTML blocks, ```html
// fences, GFM tables) must come from a StateField — CodeMirror rejects
// block/multi-line replace decorations provided by a view plugin with
// `RangeError: Block decorations may not be specified via plugins`, which used
// to kill the whole HTML-preview feature at runtime. This exercises the real
// editor extension stack, not just the parser.
import { EditorView } from "@codemirror/view";
import { describe, expect, it } from "vitest";
import { createEditorState } from "./index";
import { setFocused } from "./reveal";

function mount(doc: string): EditorView {
  const parent = document.createElement("div");
  document.body.appendChild(parent);
  return new EditorView({
    state: createEditorState({
      doc,
      getTitles: () => [],
      onNavigate: () => {},
    } as never),
    parent,
  });
}

describe("livePreview block widgets (real EditorView)", () => {
  it("renders a ```html fence as a sanitized HTML preview", () => {
    const view = mount(
      [
        "Intro paragraph.",
        "",
        "```html",
        "<!DOCTYPE html>",
        '<html lang="en">',
        "<head>",
        '    <meta charset="UTF-8">',
        "    <title>My Web Page</title>",
        "</head>",
        "<body>",
        "",
        "    <h1>Hello, World!</h1>",
        "",
        "</body>",
        "</html>",
        "```",
        "",
        "## Start here",
      ].join("\n")
    );
    const widget = view.dom.querySelector(".cm-md-html");
    expect(widget).not.toBeNull();
    expect(widget!.querySelector("h1")?.textContent).toBe("Hello, World!");
    view.destroy();
  });

  it("renders a bare HTML block as a preview", () => {
    const view = mount(["Before.", "", '<div class="card"><h2>Boxed</h2></div>', "", "After."].join("\n"));
    const widget = view.dom.querySelector(".cm-md-html");
    expect(widget).not.toBeNull();
    expect(widget!.querySelector("h2")?.textContent).toBe("Boxed");
    view.destroy();
  });

  it("renders a GFM table as a real <table>", () => {
    const view = mount(["Intro.", "", "| a | b |", "| --- | --- |", "| 1 | 2 |", "", "tail"].join("\n"));
    const table = view.dom.querySelector(".cm-md-table table");
    expect(table).not.toBeNull();
    expect(table!.querySelectorAll("th")).toHaveLength(2);
    view.destroy();
  });

  it("re-renders a block once the caret leaves it again", () => {
    // The block field is memoised on selection-only transactions (arrow keys
    // used to re-parse the whole document). The memo must still notice a caret
    // arriving at, and leaving, a block.
    const doc = ["intro", "", "```html", "<h1>Hi</h1>", "```"].join("\n");
    const view = mount(doc);
    view.dispatch({ effects: setFocused.of(true) });
    view.dispatch({ selection: { anchor: doc.indexOf("<h1>") } });
    expect(view.dom.querySelector(".cm-md-html")).toBeNull();
    view.dispatch({ selection: { anchor: 0 } });
    expect(view.dom.querySelector(".cm-md-html")).not.toBeNull();
    view.destroy();
  });

  it("shows raw fence source while the cursor is inside it", () => {
    const doc = ["```html", "<h1>Hi</h1>", "```"].join("\n");
    const view = mount(doc);
    // Focus first: a BLURRED editor has no active line at all (see reveal.ts),
    // so an unfocused caret leaves the preview rendered — which is the point.
    // The effect is dispatched directly because CodeMirror notices real DOM
    // focus on a 10 ms timeout, which no synchronous test can observe.
    view.dispatch({ effects: setFocused.of(true) });
    view.dispatch({ selection: { anchor: doc.indexOf("<h1>") } });
    expect(view.dom.querySelector(".cm-md-html")).toBeNull();
    view.destroy();
  });

  it("updates a media label when only the Markdown alt text changes", () => {
    const source = "![Old label](song.mp3)";
    const view = mount(source);
    expect(view.dom.querySelector("audio")?.getAttribute("aria-label")).toBe("Old label");
    view.dispatch({
      changes: {
        from: source.indexOf("Old label"),
        to: source.indexOf("Old label") + 9,
        insert: "New label",
      },
    });
    expect(view.dom.querySelector("audio")?.getAttribute("aria-label")).toBe("New label");
    view.destroy();
  });
});

// W5 fix: an HTML embed's `<img>` src is resolved when the widget is drawn. The
// browser build learns its blob ids asynchronously and then reconfigures the
// presentation with a NEW resolver; the widget must redraw for it. A host that
// keeps one resolver (the desktop) keeps the widget's DOM.
describe("HTML embed widgets and the asset resolver", () => {
  async function mountWith(resolveAsset: (src: string) => string) {
    const { Compartment } = await import("@codemirror/state");
    const { presentationExtensions } = await import("./index");
    const compartment = new Compartment();
    const parent = document.createElement("div");
    document.body.appendChild(parent);
    const opts = { getTitles: () => [], onNavigate: () => {} };
    const view = new EditorView({
      state: createEditorState({
        doc: ["Before.", "", '<div><img src="/attachments/board.png" alt="Board"></div>', "", "After."].join("\n"),
        ...opts,
        resolveAsset,
        viewMode: { mode: "live", compartment },
      } as never),
      parent,
    });
    const reconfigure = (next: (src: string) => string) =>
      view.dispatch({ effects: compartment.reconfigure(presentationExtensions("live", { ...opts, resolveAsset: next })) });
    return { view, reconfigure };
  }
  const imgSrc = (view: EditorView) => view.dom.querySelector(".cm-md-html img")?.getAttribute("src");

  it("redraws with a new resolver (the web's blob list arriving)", async () => {
    const { view, reconfigure } = await mountWith(() => "");
    expect(imgSrc(view)).toBe("");
    reconfigure((src) => (src === "/attachments/board.png" ? "/api/blobs/b-1" : ""));
    expect(imgSrc(view)).toBe("/api/blobs/b-1");
    view.destroy();
  });

  it("keeps the embed's DOM when the same resolver is passed again (the desktop path)", async () => {
    const resolve = (src: string) => `asset://localhost/vault${src}`;
    const { view, reconfigure } = await mountWith(resolve);
    const before = view.dom.querySelector(".cm-md-html");
    expect(imgSrc(view)).toBe("asset://localhost/vault/attachments/board.png");
    reconfigure(resolve);
    expect(view.dom.querySelector(".cm-md-html")).toBe(before);
    view.destroy();
  });
});
