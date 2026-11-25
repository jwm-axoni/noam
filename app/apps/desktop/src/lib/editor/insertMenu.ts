// The page editor's insert menu (S2b): the six block kinds the "/" menu, the
// gutter "+" and the phone's "Insert below" sheet all offer. Pure, so the three
// surfaces insert exactly the same Markdown and a test can pin it.
//
// Every item inserts PLAIN Markdown: the buffer stays the note. Image and File
// go through the host's existing attachment save (desktop: `attachments/`
// under the vault; web: `/api/blobs`), then insert an ordinary embed / link.

export type InsertKind = "text" | "heading" | "list" | "image" | "file" | "related";

export interface InsertItem {
  kind: InsertKind;
  label: string;
  /** The right-hand hint in the menu. */
  hint: string;
  /** Extra words the "/" filter matches. */
  keywords: string;
}

export const INSERT_ITEMS: readonly InsertItem[] = [
  { kind: "text", label: "Text", hint: "", keywords: "paragraph plain" },
  { kind: "heading", label: "Heading", hint: "#", keywords: "title section" },
  { kind: "list", label: "List", hint: "- or 1.", keywords: "bullet" },
  { kind: "image", label: "Image", hint: "Paste or upload", keywords: "picture photo" },
  { kind: "file", label: "File", hint: "PDF, DOCX, XLSX", keywords: "attachment pdf upload" },
  { kind: "related", label: "Related records view", hint: "Live", keywords: "relationship governs records table" },
];

/** The fence language of a related-records view. */
export const RELATED_FENCE_LANG = "noam-related";

/** Does this item need a file picked (and uploaded) first? */
export function needsUpload(kind: InsertKind): kind is "image" | "file" {
  return kind === "image" || kind === "file";
}

/**
 * The relationship ids this note's own frontmatter uses (`noam_relationships:
 * [governs:doc-id, …]`), in first-seen order — the related view's default.
 */
export function relationsInFrontmatter(text: string): string[] {
  const out: string[] = [];
  for (const entry of relationEntriesInFrontmatter(text)) {
    const id = entry.slice(0, entry.indexOf(":"));
    if (!out.includes(id)) out.push(id);
  }
  return out;
}

/**
 * Every `relationship:target` entry of the frontmatter's `noam_relationships`
 * (flow or block list), in order. The related-records view keys on these: an
 * edit to them must rebuild the table.
 */
export function relationEntriesInFrontmatter(text: string): string[] {
  const m = /^(?:\uFEFF)?---[ \t]*\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/.exec(text);
  if (!m) return [];
  const lines = m[1].split(/\r?\n/);
  const out: string[] = [];
  const add = (raw: string) => {
    const v = raw.trim().replace(/^["']|["']$/g, "");
    const colon = v.indexOf(":");
    if (colon <= 0) return;
    if (/^[a-z][a-z0-9_-]{0,63}$/.test(v.slice(0, colon))) out.push(v);
  };
  for (let i = 0; i < lines.length; i++) {
    const kv = /^noam_relationships:[ \t]*(.*)$/.exec(lines[i]);
    if (!kv) continue;
    const inline = kv[1].trim();
    if (inline.startsWith("[")) {
      inline.replace(/^\[|\]$/g, "").split(",").forEach(add);
    } else if (inline) {
      add(inline);
    } else {
      for (let k = i + 1; k < lines.length; k++) {
        const item = /^\s+-\s*(.*)$/.exec(lines[k]);
        if (!item) break;
        add(item[1]);
      }
    }
  }
  return out;
}

export interface InsertText {
  /** Markdown that replaces the trigger (the `/query`, or an empty new line). */
  insert: string;
  /** Caret offset from the insert's start. */
  caret: number;
  /** Select [caret, selectTo) instead of a bare caret. */
  selectTo?: number;
}

/** The Markdown an item inserts, or null for the two that need an upload first. */
export function insertText(kind: InsertKind, ctx: { relation?: string | null } = {}): InsertText | null {
  switch (kind) {
    case "text":
      return { insert: "", caret: 0 };
    case "heading":
      return { insert: "## ", caret: 3 };
    case "list":
      return { insert: "- ", caret: 2 };
    case "related": {
      const relation = ctx.relation ?? "";
      const head = "```" + RELATED_FENCE_LANG + "\nrelation: ";
      const insert = `${head}${relation}\n\`\`\``;
      // With no relation to default to, park the caret where it is typed;
      // with one, select it so typing replaces it.
      return relation
        ? { insert, caret: head.length, selectTo: head.length + relation.length }
        : { insert, caret: head.length };
    }
    default:
      return null;
  }
}

/** Escape what would end a link label early. */
function label(name: string): string {
  return name.replace(/[[\]\\]/g, "").replace(/\s+/g, " ").trim();
}

/** The embed / link an uploaded attachment becomes. `src` is what `saveAttachment` returned. */
export function attachmentMarkdown(kind: "image" | "file", fileName: string, src: string): string {
  const stem = label(fileName.replace(/\.[^.]+$/, "")) || (kind === "image" ? "Image" : "File");
  return kind === "image" ? `![${stem}](${src})` : `[${stem}](${src})`;
}

/** A file name's lower-case extension ("bin" when it has none). */
export function fileExt(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot > 0 && dot < name.length - 1 ? name.slice(dot + 1).toLowerCase().replace(/[^a-z0-9]/g, "") || "bin" : "bin";
}

/**
 * Text to insert so that `body` becomes a new block right after a block that
 * ends at `blockEnd` (the gutter "+", the phone sheet): a blank line before it,
 * and one after it unless the note ends there.
 */
export function insertBelow(doc: string, blockEnd: number, body: string): { from: number; insert: string; bodyAt: number } {
  const rest = doc.slice(blockEnd);
  const eol = /\r\n/.test(doc) ? "\r\n" : "\n";
  const lead = eol + eol;
  const trail = rest.trim() === "" ? "" : /^\r?\n[ \t]*\r?\n/.test(rest) ? "" : /^\r?\n/.test(rest) ? eol : eol + eol;
  return { from: blockEnd, insert: lead + body + trail, bodyAt: blockEnd + lead.length };
}
