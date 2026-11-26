// The "/" menu's items, as data. Pure: no CodeMirror, no DOM, so a test can pin
// the list, the grouping, the filter and — the part that matters most — the
// exact Markdown each block writes into the note.
//
// Every block writes PLAIN, readable Markdown. A `.md` file opened in any other
// editor, or read by an agent, shows a heading as `#`, a toggle as a folded
// callout and columns as a `::: columns` fence: nothing in the file needs Noam
// to make sense of it.
//
// `savedAs` is the Markdown an item writes. For a block that inserts text,
// `savedAs` IS the inserted text (a test holds that); the three items that
// need a file or a lookup first (Image, File, Related records view) delegate
// to `insertMenu.ts` and show its output. The preview pane shows it under
// "Saved as", or the item's `example` where the bare insert would read as
// nothing (a lone `# ` marker, an empty paragraph).

import { type InsertKind, insertText } from "./insertMenu";

export type SlashGroupId = "basic" | "layout" | "media" | "noam";

export interface SlashGroup {
  id: SlashGroupId;
  /** The section header (rendered upper-case by CSS). */
  name: string;
  rank: number;
}

/** In menu order. Workflows join the last one, Noam. */
export const SLASH_GROUPS: readonly SlashGroup[] = [
  { id: "basic", name: "Basic", rank: 0 },
  { id: "layout", name: "Layout", rank: 1 },
  { id: "media", name: "Media", rank: 2 },
  { id: "noam", name: "Noam", rank: 3 },
];

export function slashGroup(id: SlashGroupId): SlashGroup {
  return SLASH_GROUPS.find((g) => g.id === id)!;
}

/** What the preview pane draws for an item. */
export type SlashPreviewKind =
  | "text"
  | "heading1"
  | "heading2"
  | "heading3"
  | "bullet"
  | "numbered"
  | "task"
  | "quote"
  | "divider"
  | "table"
  | "code"
  | "toggle"
  | "callout"
  | "columns"
  | "image"
  | "file"
  | "related"
  | "workflow";

/** Text the item inserts, with the caret (or a selection) parked inside it. */
export interface SlashInsert {
  insert: string;
  /** Caret offset from the insert's start (or the selection's start). */
  caret: number;
  /** Select [caret, selectTo) so typing replaces a placeholder. */
  selectTo?: number;
  /**
   * The insert must sit between blank lines (a `::: columns` fence: a line
   * right above or below it would join the fence's first or last paragraph,
   * and a table below it would swallow the closing `:::`). The menu pads it
   * with what `blockPadding` says; `insert` itself stays unpadded.
   */
  ownBlock?: boolean;
}

/**
 * The blank lines to add around an `ownBlock` insert so it is separated from
 * its neighbours. `before` is the text right before the insert (at least its
 * last two characters, all of it near the start), `after` the rest of the line
 * after it plus the next line.
 */
export function blockPadding(before: string, after: string, atDocStart: boolean): { lead: string; trail: string } {
  let lead: string;
  if (before === "" || before.endsWith("\n\n") || (atDocStart && before === "\n")) lead = "";
  else if (before.endsWith("\n")) lead = "\n";
  else lead = "\n\n";
  let trail: string;
  if (after === "" || /^\r?\n[ \t]*(\r?\n|$)/.test(after)) trail = "";
  else if (after.startsWith("\n") || after.startsWith("\r\n")) trail = "\n";
  else trail = "\n\n";
  return { lead, trail };
}

export interface SlashItem {
  /** Stable id (tests, e2e, DOM `data-slash-id`). */
  id: string;
  group: SlashGroupId;
  label: string;
  /** The one line under the label in the list. */
  description: string;
  /** The one line under the visual in the preview pane. */
  previewText: string;
  /** Icon key: the `cm-completionIcon-noam-insert-<icon>` class. */
  icon: string;
  /** Extra words the "/" filter matches, space separated, lower case. */
  keywords: string;
  preview: SlashPreviewKind;
  /** Column count, for `preview: "columns"`. */
  columns?: number;
  /** The Markdown the item writes. */
  savedAs: string;
  /**
   * What the preview shows under "Saved as" instead of `savedAs`, when the
   * bare insert is only a marker the caret follows (`# `) or nothing at all.
   */
  example?: string;
  /** Either text to insert, or an insert-menu kind that knows how. */
  action: { type: "text"; text: SlashInsert } | { type: "kind"; kind: InsertKind };
}

/** Placeholder text the columns fence starts with: `Column 1`, `Column 2`, … */
export function columnPlaceholder(i: number): string {
  return `Column ${i + 1}`;
}

/**
 * The `::: columns` fence for `n` columns: one placeholder line per column,
 * `+++` between them. The first placeholder is selected so typing replaces it.
 */
export function columnsMarkdown(n: number): SlashInsert {
  const count = Math.max(2, Math.min(5, Math.floor(n)));
  const head = "::: columns\n";
  const body = Array.from({ length: count }, (_, i) => columnPlaceholder(i)).join("\n+++\n");
  return {
    insert: `${head}${body}\n:::`,
    caret: head.length,
    selectTo: head.length + columnPlaceholder(0).length,
    ownBlock: true,
  };
}

/** A callout, folded (`-`) for a toggle. The title is selected. */
export function calloutMarkdown(opts: { folded: boolean; type?: string; title?: string; body?: string }): SlashInsert {
  const type = opts.type ?? "note";
  const title = opts.title ?? "Title";
  const body = opts.body ?? "Content";
  const head = `> [!${type}]${opts.folded ? "-" : ""} `;
  return { insert: `${head}${title}\n> ${body}`, caret: head.length, selectTo: head.length + title.length };
}

function text(insert: string, caret: number, selectTo?: number): SlashItem["action"] {
  return { type: "text", text: selectTo === undefined ? { insert, caret } : { insert, caret, selectTo } };
}

const NUMBER_WORDS = ["", "", "two", "three", "four", "five"];

function columnsItem(n: number): SlashItem {
  const md = columnsMarkdown(n);
  return {
    id: `columns-${n}`,
    group: "layout",
    label: `${n} columns`,
    description: `Split into ${NUMBER_WORDS[n]} columns.`,
    previewText: "Split content side by side. On phones it stacks.",
    icon: "columns",
    keywords: `columns col layout side grid ${n} ${NUMBER_WORDS[n]}`,
    preview: "columns",
    columns: n,
    savedAs: md.insert,
    action: { type: "text", text: md },
  };
}

const TOGGLE = calloutMarkdown({ folded: true });
const CALLOUT = calloutMarkdown({ folded: false, body: "Text" });

const RELATED_SAVED = insertText("related")!.insert;

export const SLASH_ITEMS: readonly SlashItem[] = [
  // ---- Basic --------------------------------------------------------------
  {
    id: "text",
    group: "basic",
    label: "Text",
    description: "Start writing plain text.",
    previewText: "A plain paragraph. No markup at all.",
    icon: "text",
    keywords: "paragraph plain",
    preview: "text",
    savedAs: "",
    example: "Plain paragraph text",
    action: { type: "kind", kind: "text" },
  },
  {
    id: "heading-1",
    group: "basic",
    label: "Heading 1",
    description: "Big section heading.",
    previewText: "The top level of a page's outline.",
    icon: "h1",
    keywords: "h1 title heading",
    preview: "heading1",
    savedAs: "# ",
    example: "# Heading",
    action: text("# ", 2),
  },
  {
    id: "heading-2",
    group: "basic",
    label: "Heading 2",
    description: "Medium section heading.",
    previewText: "A section inside the page.",
    icon: "h2",
    keywords: "h2 heading section",
    preview: "heading2",
    savedAs: "## ",
    example: "## Heading",
    action: text("## ", 3),
  },
  {
    id: "heading-3",
    group: "basic",
    label: "Heading 3",
    description: "Small section heading.",
    previewText: "A sub-section.",
    icon: "h3",
    keywords: "h3 heading",
    preview: "heading3",
    savedAs: "### ",
    example: "### Heading",
    action: text("### ", 4),
  },
  {
    id: "bullet-list",
    group: "basic",
    label: "Bullet list",
    description: "A simple bulleted list.",
    previewText: "Press Enter for the next item, Tab to indent.",
    icon: "list",
    keywords: "ul unordered bullet list",
    preview: "bullet",
    savedAs: "- ",
    example: "- Item",
    action: text("- ", 2),
  },
  {
    id: "numbered-list",
    group: "basic",
    label: "Numbered list",
    description: "A list with numbers.",
    previewText: "Numbers follow on as you add items.",
    icon: "numbered",
    keywords: "ol ordered numbered list",
    preview: "numbered",
    savedAs: "1. ",
    example: "1. Item",
    action: text("1. ", 3),
  },
  {
    id: "task",
    group: "basic",
    label: "Task",
    description: "Track a to-do with a checkbox.",
    previewText: "Tick it off in the page; the file keeps [x].",
    icon: "task",
    keywords: "todo checkbox task check",
    preview: "task",
    savedAs: "- [ ] ",
    example: "- [ ] Task",
    action: text("- [ ] ", 6),
  },
  {
    id: "quote",
    group: "basic",
    label: "Quote",
    description: "Capture a quote.",
    previewText: "Set a passage apart from your own words.",
    icon: "quote",
    keywords: "blockquote quote",
    preview: "quote",
    savedAs: "> ",
    example: "> Quote",
    action: text("> ", 2),
  },
  {
    id: "divider",
    group: "basic",
    label: "Divider",
    description: "Separate sections with a line.",
    previewText: "A thin rule across the page.",
    icon: "divider",
    keywords: "hr rule separator divider line",
    preview: "divider",
    savedAs: "---\n",
    action: text("---\n", 4),
  },
  {
    id: "table",
    group: "basic",
    label: "Table",
    description: "Insert a table.",
    previewText: "Edit cells in place. Tab moves to the next cell.",
    icon: "table",
    keywords: "grid columns table",
    preview: "table",
    savedAs: "| Column | Column |\n| --- | --- |\n|  |  |",
    action: text("| Column | Column |\n| --- | --- |\n|  |  |", 2, 8),
  },
  {
    id: "code-block",
    group: "basic",
    label: "Code block",
    description: "Capture a code snippet.",
    previewText: "Monospace, with highlighting for the language you name.",
    icon: "code",
    keywords: "fence pre code snippet",
    preview: "code",
    savedAs: "```\n\n```",
    action: text("```\n\n```", 4),
  },
  // ---- Layout -------------------------------------------------------------
  {
    id: "toggle",
    group: "layout",
    label: "Toggle",
    description: "Hide content behind a title.",
    previewText: "Opens and closes. Starts closed each time the note opens.",
    icon: "toggle",
    keywords: "toggle fold details expand hide",
    preview: "toggle",
    savedAs: TOGGLE.insert,
    action: { type: "text", text: TOGGLE },
  },
  {
    id: "callout",
    group: "layout",
    label: "Callout",
    description: "Make a note stand out.",
    previewText: "A tinted box. Change note to tip, warning or danger.",
    icon: "callout",
    keywords: "callout admonition note tip warning info box",
    preview: "callout",
    savedAs: CALLOUT.insert,
    action: { type: "text", text: CALLOUT },
  },
  columnsItem(2),
  columnsItem(3),
  columnsItem(4),
  columnsItem(5),
  // ---- Media --------------------------------------------------------------
  {
    id: "image",
    group: "media",
    label: "Image",
    description: "Upload or paste a picture.",
    previewText: "Stored with the workspace's attachments, shown in the page.",
    icon: "image",
    keywords: "picture photo image upload",
    preview: "image",
    savedAs: "![Name](attachments/name.png)",
    action: { type: "kind", kind: "image" },
  },
  {
    id: "file",
    group: "media",
    label: "File",
    description: "Attach a PDF, DOCX or XLSX.",
    previewText: "Shows as a card with the file's name, type and size.",
    icon: "file",
    keywords: "attachment pdf upload file docx xlsx",
    preview: "file",
    savedAs: "[Name](attachments/name.pdf)",
    action: { type: "kind", kind: "file" },
  },
  // ---- Noam ---------------------------------------------------------------
  {
    id: "related",
    group: "noam",
    label: "Related records view",
    description: "A live table of linked records.",
    previewText: "Lists the records this note relates to, for each reader.",
    icon: "related",
    keywords: "relationship governs records table related",
    preview: "related",
    savedAs: RELATED_SAVED,
    action: { type: "kind", kind: "related" },
  },
];

/** Does `item` match what was typed after the `/`? Empty matches everything. */
export function slashItemMatches(item: SlashItem, typed: string): boolean {
  const q = typed.trim().toLowerCase();
  if (!q) return true;
  return item.label.toLowerCase().includes(q) || item.keywords.split(" ").some((k) => k.startsWith(q));
}

/** The items for `typed`, in menu order. */
export function filterSlashItems(typed: string, items: readonly SlashItem[] = SLASH_ITEMS): SlashItem[] {
  return items.filter((item) => slashItemMatches(item, typed));
}

/** The items grouped under their headers, groups in menu order, empty groups dropped. */
export function groupSlashItems(items: readonly SlashItem[]): Array<{ group: SlashGroup; items: SlashItem[] }> {
  return SLASH_GROUPS.map((group) => ({ group, items: items.filter((i) => i.group === group.id) })).filter(
    (g) => g.items.length > 0,
  );
}
