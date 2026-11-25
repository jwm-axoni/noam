// @vitest-environment jsdom
//
// The insert menu (S2b): the six block kinds, accepted through the REAL "/"
// completion source on a real EditorView, and the same commands the gutter
// "+" and the phone sheet run.

import type { Completion, CompletionContext, CompletionResult } from "@codemirror/autocomplete";
import { EditorSelection, EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { beforeAll, describe, expect, it, vi } from "vitest";
import {
  attachmentMarkdown,
  INSERT_ITEMS,
  insertBelow,
  insertText,
  relationsInFrontmatter,
} from "./insertMenu";
import { insertBlockBelow, pageHost, type PageHost } from "./pageEditor";
import { slashCompletions } from "./slash";

beforeAll(() => {
  Range.prototype.getBoundingClientRect = () => new DOMRect();
  Range.prototype.getClientRects = () =>
    ({ length: 0, item: () => null, [Symbol.iterator]: function* () {} }) as unknown as DOMRectList;
});

function view(doc: string, cursor: number, host: PageHost = {}): EditorView {
  const parent = document.createElement("div");
  document.body.append(parent);
  return new EditorView({
    state: EditorState.create({
      doc,
      selection: EditorSelection.cursor(cursor),
      extensions: [pageHost.of(host)],
    }),
    parent,
  });
}

function complete(v: EditorView): CompletionResult | null {
  const context = {
    state: v.state,
    pos: v.state.selection.main.head,
    explicit: true,
    matchBefore(expr: RegExp) {
      const line = v.state.doc.lineAt(v.state.selection.main.head);
      const text = line.text.slice(0, v.state.selection.main.head - line.from);
      const match = new RegExp(`(?:${expr.source})$`).exec(text);
      if (!match) return null;
      return { from: v.state.selection.main.head - match[0].length, to: v.state.selection.main.head, text: match[0] };
    },
  } as unknown as CompletionContext;
  return slashCompletions(context);
}

function accept(v: EditorView, label: string) {
  const result = complete(v)!;
  const option = result.options.find((o) => o.label === label) as Completion;
  expect(option, label).toBeDefined();
  (option.apply as (v: EditorView, c: Completion, from: number, to: number) => void)(v, option, result.from, result.to ?? v.state.selection.main.head);
}

describe("insert menu items", () => {
  it("offers the insert kinds the '/' menu routes through applyInsert, in their groups", () => {
    const v = view("/", 1);
    const result = complete(v)!;
    const section = (label: string) =>
      (result.options.find((o) => o.displayLabel === label)!.section as { name: string }).name;
    expect(section("Text")).toBe("Basic");
    expect(section("Image")).toBe("Media");
    expect(section("File")).toBe("Media");
    expect(section("Related records view")).toBe("Noam");
    // The gutter "+" and the phone sheet keep all six kinds.
    expect(INSERT_ITEMS.map((i) => i.hint)).toEqual(["", "#", "- or 1.", "Paste or upload", "PDF, DOCX, XLSX", "Live"]);
  });

  it("filters by what was typed", () => {
    expect(complete(view("/head", 5))!.options.map((o) => o.label)).toEqual(["/Heading 1", "/Heading 2", "/Heading 3"]);
    expect(complete(view("/rel", 4))!.options[0].label).toBe("/Related records view");
  });

  it("Heading, List and Text replace the /query with plain Markdown", () => {
    const h = view("Intro\n\n/", 8);
    accept(h, "/Heading 2");
    expect(h.state.doc.toString()).toBe("Intro\n\n## ");
    expect(h.state.selection.main.head).toBe(10);
    const l = view("/li", 3);
    accept(l, "/Bullet list");
    expect(l.state.doc.toString()).toBe("- ");
    const t = view("/", 1);
    accept(t, "/Text");
    expect(t.state.doc.toString()).toBe("");
  });

  it("Related records view writes a fence naming the note's first relationship, selected", () => {
    const doc = "---\nnoam_relationships:\n  - governs:sample-sop\n  - mentions:sample-sop\n---\n/";
    const v = view(doc, doc.length);
    accept(v, "/Related records view");
    const text = v.state.doc.toString();
    expect(text.endsWith("```noam-related\nrelation: governs\n```")).toBe(true);
    const sel = v.state.selection.main;
    expect(text.slice(sel.from, sel.to)).toBe("governs");
  });

  it("Image and File pick, upload through the host's attachment save, and insert an embed / link", async () => {
    const save = vi.fn(async (_bytes: Uint8Array, ext: string) => `/attachments/ab12cd34.${ext}`);
    const pickFile = vi.fn(async (kind: "image" | "file") =>
      kind === "image"
        ? new File([new Uint8Array([1, 2, 3])], "Deal stages.png", { type: "image/png" })
        : new File([new Uint8Array([4, 5])], "Sample pricing sheet.pdf", { type: "application/pdf" }),
    );
    const img = view("/im", 3, { saveAttachment: save, pickFile });
    accept(img, "/Image");
    await vi.waitFor(() => expect(img.state.doc.toString()).toBe("![Deal stages](/attachments/ab12cd34.png)"));
    const file = view("/fi", 3, { saveAttachment: save, pickFile });
    accept(file, "/File");
    await vi.waitFor(() =>
      expect(file.state.doc.toString()).toBe("[Sample pricing sheet](/attachments/ab12cd34.pdf)"),
    );
    expect(save).toHaveBeenCalledWith(expect.any(Uint8Array), "pdf");
  });

  it("inserts nothing in a read-only editor", () => {
    const parent = document.createElement("div");
    const v = new EditorView({
      state: EditorState.create({ doc: "/", selection: EditorSelection.cursor(1), extensions: [EditorState.readOnly.of(true)] }),
      parent,
    });
    expect(complete(v)).toBeNull();
    insertBlockBelow(v, "heading", 1);
    expect(v.state.doc.toString()).toBe("/");
  });
});

describe("insert below (the + handle and the phone sheet)", () => {
  it("adds the block after the given one, as its own block", () => {
    const v = view("First ^a\n\nSecond ^b\n", 0);
    insertBlockBelow(v, "heading", "First ^a".length);
    expect(v.state.doc.toString()).toBe("First ^a\n\n## \n\nSecond ^b\n");
    expect(v.state.selection.main.head).toBe("First ^a\n\n## ".length);
  });

  it("plans the separators at the end of a note and before a single line break", () => {
    expect(insertBelow("A", 1, "/")).toEqual({ from: 1, insert: "\n\n/", bodyAt: 3 });
    expect(insertBelow("A\nB", 1, "x").insert).toBe("\n\nx\n");
  });
});

describe("pure helpers", () => {
  it("names attachments from the file, stripping link-breaking characters", () => {
    expect(attachmentMarkdown("image", "Board [v2].png", "/attachments/a.png")).toBe("![Board v2](/attachments/a.png)");
    expect(attachmentMarkdown("file", ".pdf", "/attachments/a.pdf")).toBe("[File](/attachments/a.pdf)");
  });

  it("reads relationship ids from flow or block YAML lists", () => {
    expect(relationsInFrontmatter("---\nnoam_relationships: [governs:a, 'owned_by:b']\n---\n")).toEqual(["governs", "owned_by"]);
    expect(relationsInFrontmatter("No frontmatter")).toEqual([]);
  });

  it("returns null for the two kinds that need an upload", () => {
    expect(insertText("image")).toBeNull();
    expect(insertText("file")).toBeNull();
    expect(insertText("related")).toEqual({ insert: "```noam-related\nrelation: \n```", caret: 26 });
  });
});
