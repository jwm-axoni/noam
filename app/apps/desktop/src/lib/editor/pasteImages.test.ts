// @vitest-environment jsdom
//
// Web images in a pasted page are stored in the vault (through `importImage`)
// instead of hotlinked: each `![…](https://…)` is pointed at the stored copy
// once it lands, and a failure keeps the remote link.

import { Compartment, EditorSelection } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, describe, expect, it } from "vitest";
import { createEditorState } from "./index";
import {
  imageSrcChanges,
  MAX_IMPORTED_IMAGES_PER_PASTE,
  remoteImageUrls,
  type ImportImage,
} from "./paste";

const views: EditorView[] = [];
afterEach(() => {
  for (const v of views.splice(0)) v.destroy();
});

function mount(doc: string, importImage?: ImportImage) {
  const parent = document.createElement("div");
  document.body.appendChild(parent);
  const view = new EditorView({
    state: createEditorState({ doc, importImage, getTitles: () => [], onNavigate: () => {}, viewMode: { mode: "live", compartment: new Compartment() } }),
    parent,
  });
  view.dispatch({ selection: { anchor: doc.length } });
  views.push(view);
  return view;
}

function paste(view: EditorView, html: string, plain = "") {
  const data = {
    items: [],
    files: [],
    getData: (t: string) => (t === "text/html" ? html : t === "text/plain" ? plain : ""),
  } as unknown as DataTransfer;
  const event = new Event("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "clipboardData", { value: data });
  view.contentDOM.dispatchEvent(event);
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

const PAGE = `<h2>Launch</h2><p>Hero shot:</p><p><img src="https://cdn.example/hero.png" alt="Hero"></p><p>See <a href="https://cdn.example/hero.png">the original</a>.</p><p><img src="https://cdn.example/chart.png" alt="Chart"></p>`;

describe("remoteImageUrls / imageSrcChanges", () => {
  it("lists each http(s) image once, in order, and ignores plain links and vault paths", () => {
    expect(
      remoteImageUrls("![a](https://x/1.png) [l](https://x/2.png) ![b](/attachments/c.png) ![c](https://x/1.png) ![d](http://y/3.gif)"),
    ).toEqual(["https://x/1.png", "http://y/3.gif"]);
  });

  it("never treats an image inside a code sample as an embed", () => {
    const md = "Use `![a](https://x/1.png)` like so:\n\n```md\n![b](https://x/2.png)\n```\n\n![real](https://x/3.png)";
    expect(remoteImageUrls(md)).toEqual(["https://x/3.png"]);
    expect(imageSrcChanges(md, 0, "https://x/2.png", "/attachments/s.png")).toEqual([]);
    expect(remoteImageUrls("~~~\n![c](https://x/4.png)")).toEqual([]);
  });

  it("skips a URL with parentheses rather than cut it short", () => {
    expect(remoteImageUrls("![w](https://upload.example/a/Foo_(bar).jpg) ![ok](https://x/1.png)")).toEqual(["https://x/1.png"]);
  });

  it("rewrites only the image embeds of that URL", () => {
    const text = "![a](https://x/1.png) and [link](https://x/1.png) ![b](https://x/1.png)";
    const changes = imageSrcChanges(text, 10, "https://x/1.png", "/attachments/abc.png");
    expect(changes).toHaveLength(2);
    let out = text;
    for (const c of [...changes].reverse()) out = out.slice(0, c.from - 10) + c.insert + out.slice(c.to - 10);
    expect(out).toBe("![a](/attachments/abc.png) and [link](https://x/1.png) ![b](/attachments/abc.png)");
  });
});

describe("pasting a page with web images", () => {
  it("swaps each image for its stored copy as it lands, and keeps links to the page", async () => {
    const asked: string[] = [];
    const hero = deferred<string>();
    const chart = deferred<string>();
    const view = mount("", (url) => {
      asked.push(url);
      return url.endsWith("hero.png") ? hero.promise : chart.promise;
    });
    paste(view, PAGE, "Launch");
    expect(asked).toEqual(["https://cdn.example/hero.png", "https://cdn.example/chart.png"]);
    expect(view.state.doc.toString()).toContain("![Hero](https://cdn.example/hero.png)");

    chart.resolve("/attachments/0000000000000002.png");
    await flush();
    expect(view.state.doc.toString()).toContain("![Chart](/attachments/0000000000000002.png)");
    expect(view.state.doc.toString()).toContain("![Hero](https://cdn.example/hero.png)");

    hero.resolve("/attachments/0000000000000001.png");
    await flush();
    const doc = view.state.doc.toString();
    expect(doc).toContain("![Hero](/attachments/0000000000000001.png)");
    expect(doc).toContain("[the original](https://cdn.example/hero.png)");
  });

  it("keeps the remote link when the import fails", async () => {
    const view = mount("", () => Promise.reject(new Error("private_address")));
    paste(view, PAGE, "Launch");
    await flush();
    expect(view.state.doc.toString()).toContain("![Hero](https://cdn.example/hero.png)");
  });

  it("follows the pasted text through edits made before the import lands", async () => {
    const hero = deferred<string>();
    const view = mount("Intro\n\n", (url) => (url.endsWith("hero.png") ? hero.promise : Promise.reject(new Error("x"))));
    paste(view, PAGE, "Launch");
    // Someone types above the paste meanwhile.
    view.dispatch({ changes: { from: 0, insert: "Typed first. " } });
    // And the same remote image appears outside the paste: left alone.
    view.dispatch({ changes: { from: view.state.doc.length, insert: "\n\n![mine](https://cdn.example/hero.png)" } });
    hero.resolve("/attachments/0000000000000001.png");
    await flush();
    const doc = view.state.doc.toString();
    expect(doc.startsWith("Typed first. Intro")).toBe(true);
    expect(doc).toContain("![Hero](/attachments/0000000000000001.png)");
    expect(doc).toContain("![mine](https://cdn.example/hero.png)");
  });

  it("lands nothing once the editor is gone", async () => {
    const hero = deferred<string>();
    const view = mount("", () => hero.promise);
    paste(view, PAGE, "Launch");
    view.destroy();
    hero.resolve("/attachments/0000000000000001.png");
    await flush(); // no throw from dispatching into a destroyed view
  });

  it(`stores at most ${MAX_IMPORTED_IMAGES_PER_PASTE} images per paste`, () => {
    const asked: string[] = [];
    const view = mount("", (url) => {
      asked.push(url);
      return new Promise<string>(() => {});
    });
    const html = Array.from({ length: 15 }, (_, i) => `<p><img src="https://cdn.example/${i}.png" alt="i${i}"></p>`).join("");
    paste(view, html, "x");
    expect(asked).toHaveLength(MAX_IMPORTED_IMAGES_PER_PASTE);
  });

  it("a multi-cursor paste keeps its remote links and asks nothing", () => {
    const asked: string[] = [];
    const view = mount("ab", (url) => {
      asked.push(url);
      return Promise.resolve("/attachments/x.png");
    });
    view.dispatch({ selection: EditorSelection.create([EditorSelection.cursor(0), EditorSelection.cursor(2)], 1) });
    paste(view, PAGE, "Launch");
    expect(asked).toEqual([]);
  });

  it("without importImage the pasted images stay remote and nothing is asked", () => {
    const view = mount("");
    paste(view, PAGE, "Launch");
    expect(view.state.doc.toString()).toContain("![Hero](https://cdn.example/hero.png)");
  });
});
