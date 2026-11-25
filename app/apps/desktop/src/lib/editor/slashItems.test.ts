// @vitest-environment jsdom
//
// The "/" menu's data: groups and their order, the filter, and — the contract
// that keeps `.md` files clean — the exact Markdown each block writes, which
// is also what the preview pane shows under "Saved as". The last block drives
// the real completion source and accepts items on a real EditorView.

import type { Completion, CompletionContext, CompletionResult } from "@codemirror/autocomplete";
import { EditorSelection, EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { beforeAll, describe, expect, it } from "vitest";
import { insertText } from "./insertMenu";
import { slashCompletionFor, slashCompletions, slashOptionClass } from "./slash";
import {
  blockPadding,
  calloutMarkdown,
  columnsMarkdown,
  filterSlashItems,
  groupSlashItems,
  SLASH_GROUPS,
  SLASH_ITEMS,
} from "./slashItems";
import { buildSlashPreview } from "./slashPreview";
import { parseColumnBlocks } from "./ofm/columns";
import { CALLOUT_RE } from "./ofm/callout";

beforeAll(() => {
  Range.prototype.getBoundingClientRect = () => new DOMRect();
  Range.prototype.getClientRects = () =>
    ({ length: 0, item: () => null, [Symbol.iterator]: function* () {} }) as unknown as DOMRectList;
});

const ids = (items: { id: string }[]) => items.map((i) => i.id);

describe("slash items: groups", () => {
  it("groups Basic, Layout, Media, Noam in that order", () => {
    expect(SLASH_GROUPS.map((g) => g.name)).toEqual(["Basic", "Layout", "Media", "Noam"]);
    expect(groupSlashItems(SLASH_ITEMS).map((g) => g.group.name)).toEqual(["Basic", "Layout", "Media", "Noam"]);
  });

  it("puts every block in the group the design names", () => {
    const by = Object.fromEntries(groupSlashItems(SLASH_ITEMS).map((g) => [g.group.id, ids(g.items)]));
    expect(by.basic).toEqual([
      "text",
      "heading-1",
      "heading-2",
      "heading-3",
      "bullet-list",
      "numbered-list",
      "task",
      "quote",
      "divider",
      "table",
      "code-block",
    ]);
    expect(by.layout).toEqual(["toggle", "callout", "columns-2", "columns-3", "columns-4", "columns-5"]);
    expect(by.media).toEqual(["image", "file"]);
    expect(by.noam).toEqual(["related"]);
  });

  it("gives every item an icon, a one-line description and a preview line", () => {
    for (const item of SLASH_ITEMS) {
      expect(item.icon, item.id).toMatch(/^[a-z0-9]+$/);
      expect(item.description, item.id).toMatch(/\S/);
      expect(item.description, item.id).not.toContain("\n");
      expect(item.previewText, item.id).not.toContain("\n");
    }
    expect(new Set(SLASH_ITEMS.map((i) => i.id)).size).toBe(SLASH_ITEMS.length);
  });

  it("drops empty groups after filtering", () => {
    expect(groupSlashItems(filterSlashItems("toggle")).map((g) => g.group.name)).toEqual(["Layout"]);
  });
});

describe("slash items: filter", () => {
  it("'/col' shows the four column items, plus Table (which matches 'columns')", () => {
    expect(ids(filterSlashItems("col"))).toEqual(["table", "columns-2", "columns-3", "columns-4", "columns-5"]);
  });

  it("matches the label anywhere and keywords by prefix, case-insensitively", () => {
    expect(ids(filterSlashItems("HEAD"))).toEqual(["heading-1", "heading-2", "heading-3"]);
    expect(ids(filterSlashItems("h2"))).toEqual(["heading-2"]);
    expect(ids(filterSlashItems("fold"))).toEqual(["toggle"]);
    expect(ids(filterSlashItems("todo"))).toEqual(["task"]);
    expect(filterSlashItems("")).toHaveLength(SLASH_ITEMS.length);
    expect(filterSlashItems("zzz")).toEqual([]);
  });
});

describe("slash items: the Markdown they write", () => {
  const saved = (id: string) => SLASH_ITEMS.find((i) => i.id === id)!.savedAs;

  it("writes a toggle as a folded callout and a callout as a plain one", () => {
    expect(saved("toggle")).toBe("> [!note]- Title\n> Content");
    expect(saved("callout")).toBe("> [!note] Title\n> Text");
    // Both are callouts to the existing callout layer; only the toggle folds.
    expect(CALLOUT_RE.exec(saved("toggle").split("\n")[0])?.[2]).toBe("-");
    expect(CALLOUT_RE.exec(saved("callout").split("\n")[0])?.[2]).toBe("");
  });

  it("writes N columns as a ::: columns fence with N-1 separators", () => {
    expect(saved("columns-2")).toBe("::: columns\nColumn 1\n+++\nColumn 2\n:::");
    expect(saved("columns-5")).toBe(
      "::: columns\nColumn 1\n+++\nColumn 2\n+++\nColumn 3\n+++\nColumn 4\n+++\nColumn 5\n:::",
    );
    for (const n of [2, 3, 4, 5]) {
      const blocks = parseColumnBlocks(saved(`columns-${n}`));
      expect(blocks).toHaveLength(1);
      expect(blocks[0].columns).toEqual(Array.from({ length: n }, (_, i) => `Column ${i + 1}`));
    }
  });

  it("keeps the basic blocks' Markdown exactly as before", () => {
    expect(saved("heading-1")).toBe("# ");
    expect(saved("heading-2")).toBe("## ");
    expect(saved("heading-3")).toBe("### ");
    expect(saved("bullet-list")).toBe("- ");
    expect(saved("numbered-list")).toBe("1. ");
    expect(saved("task")).toBe("- [ ] ");
    expect(saved("quote")).toBe("> ");
    expect(saved("divider")).toBe("---\n");
    expect(saved("table")).toBe("| Column | Column |\n| --- | --- |\n|  |  |");
    expect(saved("code-block")).toBe("```\n\n```");
    expect(saved("related")).toBe(insertText("related")!.insert);
  });

  it("shows under 'Saved as' exactly the text a text block inserts", () => {
    for (const item of SLASH_ITEMS) {
      if (item.action.type === "text") expect(item.savedAs, item.id).toBe(item.action.text.insert);
    }
  });

  it("selects the placeholder a writer replaces first", () => {
    const cols = columnsMarkdown(3);
    expect(cols.insert.slice(cols.caret, cols.selectTo)).toBe("Column 1");
    const toggle = calloutMarkdown({ folded: true });
    expect(toggle.insert.slice(toggle.caret, toggle.selectTo)).toBe("Title");
    expect(columnsMarkdown(9).insert.split("+++").length).toBe(5);
  });
});

describe("slash menu: completions", () => {
  function view(doc: string, cursor: number): EditorView {
    const parent = document.createElement("div");
    document.body.append(parent);
    return new EditorView({ state: EditorState.create({ doc, selection: EditorSelection.cursor(cursor) }), parent });
  }
  function complete(v: EditorView): CompletionResult | null {
    const head = v.state.selection.main.head;
    const context = {
      state: v.state,
      pos: head,
      explicit: true,
      matchBefore(expr: RegExp) {
        const line = v.state.doc.lineAt(head);
        const match = new RegExp(`(?:${expr.source})$`).exec(line.text.slice(0, head - line.from));
        return match ? { from: head - match[0].length, to: head, text: match[0] } : null;
      },
    } as unknown as CompletionContext;
    return slashCompletions(context);
  }
  function accept(v: EditorView, label: string) {
    const result = complete(v)!;
    const option = result.options.find((o) => o.displayLabel === label) as Completion;
    expect(option, label).toBeDefined();
    (option.apply as (v: EditorView, c: Completion, from: number, to: number) => void)(v, option, result.from, result.to!);
  }

  it("lists items in group order, each in its section, with its description as detail", () => {
    const result = complete(view("/", 1))!;
    const sections = result.options.map((o) => (o.section as { name: string }).name);
    expect([...new Set(sections)]).toEqual(["Basic", "Layout", "Media", "Noam"]);
    const two = result.options.find((o) => o.displayLabel === "2 columns")!;
    expect(two.detail).toBe("Split into two columns.");
    expect(two.type).toBe("noam-insert-columns");
    expect(slashOptionClass(two)).toBe("cm-slash-option");
    expect(slashOptionClass({ label: "[[Other menu]]" })).toBe("");
  });

  it("'/col' offers only the column items and Table", () => {
    expect(complete(view("/col", 4))!.options.map((o) => o.displayLabel)).toEqual([
      "Table",
      "2 columns",
      "3 columns",
      "4 columns",
      "5 columns",
    ]);
  });

  it("inserts columns with the first placeholder selected", () => {
    const v = view("Intro\n\n/col", 11);
    accept(v, "3 columns");
    expect(v.state.doc.toString()).toBe("Intro\n\n::: columns\nColumn 1\n+++\nColumn 2\n+++\nColumn 3\n:::");
    const sel = v.state.selection.main;
    expect(v.state.sliceDoc(sel.from, sel.to)).toBe("Column 1");
  });

  it("pads columns with blank lines when the neighbours are not blank", () => {
    const fence = "::: columns\nColumn 1\n+++\nColumn 2\n:::";
    const v = view("Intro\n/col\n| a | b |", 10);
    accept(v, "2 columns");
    expect(v.state.doc.toString()).toBe(`Intro\n\n${fence}\n\n| a | b |`);
    expect(v.state.sliceDoc(v.state.selection.main.from, v.state.selection.main.to)).toBe("Column 1");
    expect(parseColumnBlocks(v.state.doc.toString())[0].columns).toEqual(["Column 1", "Column 2"]);

    // Text on the same line after the trigger.
    const inline = view("Intro\n/col after", 10);
    accept(inline, "2 columns");
    expect(inline.state.doc.toString()).toBe(`Intro\n\n${fence}\n\n after`);

    // Already blank around it, or at the edges of the note: nothing added.
    const blank = view("Intro\n\n/col\n\nNext", 11);
    accept(blank, "2 columns");
    expect(blank.state.doc.toString()).toBe(`Intro\n\n${fence}\n\nNext`);
    const alone = view("/col", 4);
    accept(alone, "2 columns");
    expect(alone.state.doc.toString()).toBe(fence);
  });

  it("blockPadding decides the lead and trail from the neighbours", () => {
    expect(blockPadding("", "", true)).toEqual({ lead: "", trail: "" });
    expect(blockPadding("\n", "\n", true)).toEqual({ lead: "", trail: "" });
    expect(blockPadding("x\n", "\nnext", false)).toEqual({ lead: "\n", trail: "\n" });
    expect(blockPadding("\n\n", "\n  \nnext", false)).toEqual({ lead: "", trail: "" });
    expect(blockPadding("xy", "z", false)).toEqual({ lead: "\n\n", trail: "\n\n" });
  });

  it("inserts a toggle and a callout with the title selected", () => {
    const t = view("/tog", 4);
    accept(t, "Toggle");
    expect(t.state.doc.toString()).toBe("> [!note]- Title\n> Content");
    expect(t.state.sliceDoc(t.state.selection.main.from, t.state.selection.main.to)).toBe("Title");
    const c = view("/call", 5);
    accept(c, "Callout");
    expect(c.state.doc.toString()).toBe("> [!note] Title\n> Text");
  });

  it("builds a preview pane with the visual, the line and the exact Markdown", () => {
    const option = slashCompletionFor("columns-2")!;
    const pane = (option.info as (c: Completion) => Node | null)(option) as HTMLElement;
    expect(pane.className).toBe("cm-slash-preview");
    expect(pane.querySelectorAll(".cm-slash-v-col")).toHaveLength(2);
    expect(pane.querySelector(".cm-slash-preview-desc")!.textContent).toBe("Split content side by side. On phones it stacks.");
    expect(pane.querySelector(".cm-slash-preview-md")!.textContent).toBe("::: columns\nColumn 1\n+++\nColumn 2\n:::");
    expect([...pane.querySelectorAll(".cm-slash-preview-label")].map((n) => n.textContent)).toEqual(["Preview", "Saved as"]);
  });

  it("shows a readable example where the bare insert is only a marker or nothing", () => {
    const md = (id: string) => {
      const option = slashCompletionFor(id)!;
      const pane = (option.info as (c: Completion) => Node | null)(option) as HTMLElement;
      return pane.querySelector(".cm-slash-preview-md")!;
    };
    expect(md("heading-1").textContent).toBe("# Heading");
    expect(md("heading-3").textContent).toBe("### Heading");
    expect(md("task").textContent).toBe("- [ ] Task");
    expect(md("text").textContent).toBe("Plain paragraph text");
    expect(md("text").classList.contains("is-empty")).toBe(false);
    // The insert itself is unchanged: the caret still lands after the marker.
    expect(SLASH_ITEMS.find((i) => i.id === "heading-1")!.savedAs).toBe("# ");
  });

  it("never parses a workflow's name as markup in the preview", () => {
    const pane = buildSlashPreview({
      item: { id: "workflow:x", label: "<img src=x onerror=alert(1)>", preview: "workflow", previewText: "Runs", savedAs: "" },
    });
    expect(pane.querySelector("img")).toBeNull();
    expect(pane.querySelector(".cm-slash-v-workflow")!.textContent).toBe("<img src=x onerror=alert(1)>");
    expect(pane.querySelector(".cm-slash-preview-md")).toBeNull();
  });
});
