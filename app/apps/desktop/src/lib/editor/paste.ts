// Smart paste & drop.
//
//   • Paste/drop an image (from the clipboard or a file) → the bytes are saved
//     under the vault's `attachments/` dir and an `![](…)` embed is inserted at
//     the caret. `saveAttachment` (wired in Editor.tsx, which knows the vault +
//     note) does the write and returns the embed `src`.
//   • Paste a URL over a non-empty selection → it becomes `[selection](url)`.
//   • Inside a code block, everything pastes literally as plain text.
//   • Rich text (Google Docs, Word, web pages) converts to clean Markdown, unless
//     its plain-text flavor already IS Markdown or code (VS Code, a .md file).
//   • Hard-wrapped plain text (a PDF) is re-joined into paragraphs.
//   • Mod-Shift-V pastes the clipboard's plain text exactly as it is.
//   • A pasted block (list, heading, quote, table, fence) never glues onto the
//     text at the caret: it gets its own lines (planBlockPaste).
//
// Everything else falls through to CodeMirror's normal paste/drop handling.

import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import { EditorSelection, type EditorState } from "@codemirror/state";
import type { SyntaxNode } from "@lezer/common";
import { EditorView, ViewPlugin, type ViewUpdate } from "@codemirror/view";
import { htmlClipboardToMarkdown } from "./htmlToMarkdown";

/** Persist image bytes and return the markdown `src` to embed (e.g. `/attachments/ab12.png`). */
export type SaveAttachment = (bytes: Uint8Array, ext: string) => Promise<string>;

/**
 * Store a web image (by its http(s) URL) in the vault and return the markdown
 * `src` to embed instead. Rejects when it cannot (private address, not an
 * image, too large, offline); the pasted remote link then stays as it is.
 */
export type ImportImage = (url: string) => Promise<string>;

/** At most this many distinct web images are stored per paste. */
export const MAX_IMPORTED_IMAGES_PER_PASTE = 10;

// A URL holding "(" is skipped: Markdown would read its ")" as the end of the
// link, so the stored path could land in the middle of it.
const MD_REMOTE_IMAGE_RE = /!\[[^\]\n]*\]\((https?:\/\/[^\s()]+)\)/g;

/**
 * `text` with every fenced code block and inline code span blanked to spaces
 * (same length, so offsets still line up). An image written inside a code
 * sample is an example, not an embed: it is never fetched or rewritten.
 */
export function maskCode(text: string): string {
  const blank = (m: string) => m.replace(/[^\n]/g, " ");
  // Fenced blocks first (an unclosed fence runs to the end), then inline spans.
  const fenced = text.replace(
    /^ {0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:^ {0,3}\1[`~]*[ \t]*$|(?![\s\S]))/gm,
    blank,
  );
  return fenced.replace(/(`+)(?!`)[\s\S]*?[^`]\1(?!`)|(`+)(?!`)\2/g, blank);
}

/** The distinct http(s) image URLs a pasted Markdown string embeds, in order. */
export function remoteImageUrls(md: string): string[] {
  const out: string[] = [];
  for (const m of maskCode(md).matchAll(MD_REMOTE_IMAGE_RE)) {
    if (!out.includes(m[1])) out.push(m[1]);
  }
  return out;
}

/**
 * The edits that point every `![…](url)` inside `text` (which starts at doc
 * offset `base`) at `src` instead. Only image embeds are touched: a plain
 * `[link](url)` to the same address stays a link to the page.
 */
export function imageSrcChanges(
  text: string,
  base: number,
  url: string,
  src: string,
): Array<{ from: number; to: number; insert: string }> {
  const changes: Array<{ from: number; to: number; insert: string }> = [];
  for (const m of maskCode(text).matchAll(MD_REMOTE_IMAGE_RE)) {
    if (m[1] !== url || m.index === undefined) continue;
    const at = base + m.index + m[0].length - 1 - url.length;
    changes.push({ from: at, to: at + url.length, insert: src });
  }
  return changes;
}

const URL_RE = /^(https?:\/\/|mailto:)\S+$/i;

/**
 * Does the pasted *plain text* look like raw HTML source (a document or a
 * fragment), rather than prose? We treat these two paste sources differently:
 *
 *   • HTML *source* the user deliberately copied (from a code editor, View
 *     Source, a snippet) → wrap it in a ```html fence so it renders as a live
 *     preview block and stays editable (a blank line inside can't split it).
 *   • Rich content whose *plain* flavor is prose but which also carries a
 *     `text/html` flavor (Notion, Google Docs, a web selection) → convert that
 *     HTML to Markdown ({@link htmlClipboardToMarkdown}).
 *
 * Must start with a tag (`<tag`, `</tag`, `<!doctype`, `<!--`) and contain a
 * matching `>`, so a sentence that merely mentions `a < b` isn't mistaken for
 * markup.
 */
export function looksLikeHtmlSource(plain: string): boolean {
  const s = plain.trim();
  // Must open with `<!doctype`, `<!--`, or a real (possibly closing) tag whose
  // name is followed by whitespace, `/`, or `>` — and there must be a closing
  // `>` somewhere. A sentence like "a < b" fails the start anchor.
  return /^<(!doctype\b|!--|\/?[a-z][\w-]*[\s/>])/i.test(s) && s.includes(">");
}

/** Wrap raw HTML in a ```html fence, guarding against fences inside the source. */
export function fenceHtml(source: string): string {
  const longest = source.match(/`{3,}/g)?.reduce((a, b) => (b.length > a ? b.length : a), 0) ?? 0;
  const fence = "`".repeat(Math.max(3, longest + 1));
  return `${fence}html\n${source.replace(/\n$/, "")}\n${fence}`;
}

/** Is `pos` inside a code block: an indented one, or a fenced one strictly
 *  between its opening fence line and its closing fence (or the end of the
 *  doc, while the fence is still open)? */
export function inCodeBlock(state: EditorState, pos: number): boolean {
  const tree = ensureSyntaxTree(state, pos, 50) ?? syntaxTree(state);
  for (let node = tree.resolveInner(pos, -1) as SyntaxNode | null; node; node = node.parent) {
    if (node.name === "CodeBlock") return true;
    if (node.name !== "FencedCode") continue;
    const openEnd = state.doc.lineAt(node.from).to;
    if (pos <= openEnd) return false;
    const opener = /^\s*(`{3,}|~{3,})/.exec(state.doc.lineAt(node.from).text)?.[1] ?? "```";
    const last = state.doc.lineAt(node.to);
    // A closing fence is the same character, at least as long as the opener.
    const run = /^\s*(`+|~+)\s*$/.exec(last.text)?.[1] ?? "";
    const closed = last.from > openEnd && run[0] === opener[0] && run.length >= opener.length;
    // Column 0 of the closing fence still lands the paste inside the block.
    return !closed || pos <= last.from;
  }
  return false;
}

/** Markdown block syntax at the start of a line: heading, list item, quote,
 *  fence, table row, rule. */
const MD_LINE_RE = /^ {0,3}(#{1,6} |[-*+] |\d{1,3}[.)] |> |`{3}|~{3}|\|.*\||(-{3,}|\*{3,}|_{3,})\s*$)/;

/**
 * Does this plain text already read as Markdown? When it does, the text/html
 * flavor next to it is a styled *picture* of that Markdown (VS Code, GitHub,
 * an editor's syntax colouring), and converting it would mangle the source.
 */
export function looksLikeMarkdown(plain: string): boolean {
  const lines = plain.split("\n");
  if (lines.some((l) => MD_LINE_RE.test(l))) return true;
  return /\*\*[^*\n]+\*\*|\[[^\]\n]+\]\([^)\s]+\)|\[\[[^\]\n]+\]\]/.test(plain);
}

/** Is this text/html a code editor's syntax-coloured copy (VS Code, JetBrains,
 *  a highlighted <pre>)? Its plain flavor is the real source. */
export function looksLikeCodeHtml(html: string): boolean {
  // Only the OUTERMOST element counts, and only `white-space: pre` itself:
  // Google Docs puts `pre-wrap` on every span, and an article that merely
  // contains a <pre> code block is still an article.
  // A bare <pre> is NOT counted: a code block copied from a web page goes to
  // the converter, which fences it. Windows Chromium wraps the fragment in
  // <html><body><!--StartFragment-->, so skip any such preamble first.
  const body = html.replace(/^(?:\s+|<!--[\s\S]*?-->|<\/?(?:html|body)\b[^>]*>|<head\b[\s\S]*?<\/head>|<meta\b[^>]*>)*/i, "");
  const m = /^<(div|code)\b([^>]*)>/i.exec(body);
  return !!m && /white-space\s*:\s*pre\s*(;|["']|$)/i.test(m[2]);
}

/** Does this text/html carry real document structure (headings, lists,
 *  tables, paragraphs, emphasis, links)? If so it is worth converting even
 *  when its plain flavor happens to contain Markdown-looking lines. */
export function htmlHasStructure(html: string): boolean {
  return /<(h[1-6]|ul|ol|li|table|blockquote|p|strong|b|em|i|a|img)[\s>]/i.test(html);
}

const SENTENCE_END_RE = /[.!?:;"'\u201d)\]]$/;

/**
 * Re-join text that was hard-wrapped by its source, which is what copying from
 * a PDF gives you: every visual line ends in a newline and a word split across
 * lines keeps its hyphen ("infor-\nmation"). Returns null when the text doesn't
 * look hard-wrapped, so ordinary multi-line pastes (lists, addresses, short
 * lines) are left exactly as they are.
 *
 * Two lines join when the first is long (a wrap, not a paragraph end) and either
 * the next starts lowercase or the first doesn't end a sentence. A short line
 * ends its paragraph. Existing blank lines stay paragraph breaks.
 */
export function reflowHardWraps(plain: string): string | null {
  const text = plain.replace(/\r\n?/g, "\n");
  if (text.includes("\t") || looksLikeMarkdown(text)) return null;
  const lines = text.split("\n").map((l) => l.replace(/\s+$/, ""));
  const filled = lines.filter((l) => l.trim());
  if (filled.length < 3) return null;
  // Indented or code-shaped lines are not prose.
  if (filled.some((l) => /^\s/.test(l) || /[{};]$/.test(l))) return null;
  // Records, not prose: log lines, CSV rows, commit lists, numbered rows.
  const recordLike = (l: string) =>
    /^\d/.test(l) || /^[0-9a-f]{7,40}\s/.test(l) || (l.match(/,\S/g)?.length ?? 0) >= 2;
  if (filled.filter(recordLike).length * 2 >= filled.length) return null;
  const width = Math.max(...filled.map((l) => l.length));
  if (width < 40) return null;

  // Evidence the source hard-wrapped at a fixed width: a word split by a
  // hyphen at a line end, or at least three lines filling most of the width…
  // Without it (terminal output, URLs, a short note, a poem) leave the text be.
  const hyphenSplit = lines.some((l, i) => /[a-z]-$/i.test(l.trim()) && /^[a-z]/.test(lines[i + 1]?.trim() ?? ""));
  const fullLines = filled.filter((l) => l.length >= width * 0.85).length;
  // …and a sentence visibly carried over: a full line followed by a line
  // that starts lowercase. A note typed one sentence per line never has it.
  const carried = lines.some((l, i) => l.trim().length >= width * 0.85 && /^[a-z]/.test(lines[i + 1]?.trim() ?? ""));
  if (!hyphenSplit && (fullLines < 3 || !carried)) return null;
  if (filled.some((l) => /^\s*(\$|>|#|https?:\/\/)/.test(l))) return null;

  const wraps = (line: string, next: string) =>
    line.length >= width * 0.6 && (/^[a-z(]/.test(next) || !SENTENCE_END_RE.test(line));

  const paras: string[] = [];
  let cur = "";
  let joins = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    if (!cur) cur = line;
    // "infor-" + "mation" → "information"; a hyphen before a capital is real.
    else if (/[a-z]-$/i.test(cur) && /^[a-z]/.test(line)) cur = cur.slice(0, -1) + line;
    else cur = `${cur} ${line}`;
    const next = lines[i + 1]?.trim() ?? "";
    if (next && wraps(line, next)) {
      joins++;
      continue;
    }
    paras.push(cur);
    cur = "";
  }
  if (cur) paras.push(cur);
  return joins > 0 ? paras.join("\n\n") : null;
}

/** Map an image MIME type to a file extension. */
function extFor(type: string): string {
  const known: Record<string, string> = {
    "image/png": "png",
    "image/jpeg": "jpg",
    "image/gif": "gif",
    "image/webp": "webp",
    "image/svg+xml": "svg",
    "image/bmp": "bmp",
    "image/avif": "avif",
  };
  return known[type] ?? type.split("/")[1]?.replace(/[^a-z0-9]/gi, "") ?? "bin";
}

class PasteLifetime {
  alive = true;
  editabilityEpoch = 0;
  /** Set by Mod-Shift-V: the next paste inserts plain text, untouched. */
  plainUntil = 0;
  plainFallback: ReturnType<typeof setTimeout> | null = null;
  /** Bumped by every paste, so a fallback clipboard read still in flight
   *  never inserts on top of a paste the browser delivered after all. */
  pasteSeq = 0;
  /** After the fallback inserted, a late browser paste for the same keypress
   *  is dropped until this time. */
  swallowUntil = 0;
  /** Pasted ranges whose web images are still being stored, kept mapped
   *  through every later edit so the swap lands on the pasted text only. */
  importing = new Set<{ from: number; to: number }>();

  update(update: ViewUpdate) {
    if (update.startState.readOnly !== update.state.readOnly) {
      this.editabilityEpoch++;
    }
    if (update.docChanged) {
      for (const r of this.importing) {
        r.from = update.changes.mapPos(r.from, 1);
        r.to = Math.max(r.from, update.changes.mapPos(r.to, -1));
      }
    }
  }

  destroy() {
    this.alive = false;
    if (this.plainFallback) clearTimeout(this.plainFallback);
  }
}

/**
 * Store the web images a converted paste embeds (at most
 * {@link MAX_IMPORTED_IMAGES_PER_PASTE}) and point each embed at the stored
 * copy. Each one lands on its own when it is ready; one that fails keeps its
 * remote link. Like {@link embedImage}, nothing lands once the view is gone or
 * has crossed a read-only boundary since the paste.
 */
function importPastedImages(
  view: EditorView,
  range: { from: number; to: number },
  urls: string[],
  importImage: ImportImage,
  lifetimePlugin: ViewPlugin<PasteLifetime>,
  lifetime: PasteLifetime,
) {
  const epoch = lifetime.editabilityEpoch;
  lifetime.importing.add(range);
  const jobs = urls.slice(0, MAX_IMPORTED_IMAGES_PER_PASTE).map(async (url) => {
    let src: string;
    try {
      src = await importImage(url);
    } catch {
      return; // keep the remote link
    }
    if (
      !lifetime.alive ||
      view.plugin(lifetimePlugin) !== lifetime ||
      lifetime.editabilityEpoch !== epoch ||
      view.state.readOnly ||
      !src
    ) {
      return;
    }
    const changes = imageSrcChanges(view.state.sliceDoc(range.from, range.to), range.from, url, src);
    if (changes.length) view.dispatch({ changes, userEvent: "input.paste" });
  });
  void Promise.allSettled(jobs).then(() => lifetime.importing.delete(range));
}

/** Save an image File and insert its embed at the current selection. */
async function embedImage(
  view: EditorView,
  file: File,
  save: SaveAttachment,
  lifetimePlugin: ViewPlugin<PasteLifetime>,
  lifetime: PasteLifetime,
  editabilityEpoch: number,
) {
  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    const src = await save(bytes, extFor(file.type));
    // Saving the attachment may finish, but its Markdown insertion belongs to
    // the editable view session that initiated it. Destroying the view or
    // crossing any read-only boundary (even if later unlocked) cancels it.
    if (
      !lifetime.alive ||
      view.plugin(lifetimePlugin) !== lifetime ||
      lifetime.editabilityEpoch !== editabilityEpoch ||
      view.state.readOnly
    ) {
      return;
    }
    const alt = file.name.replace(/\.[^.]+$/, "");
    view.dispatch(
      view.state.replaceSelection(`![${alt}](${src})`),
      { userEvent: "input.paste" }
    );
  } catch (err) {
    console.error("image embed failed", err);
  }
}

/** First image File found in a clipboard/drag payload, if any. */
function imageFile(data: DataTransfer | null): File | null {
  if (!data) return null;
  for (const item of Array.from(data.items ?? [])) {
    if (item.kind === "file" && item.type.startsWith("image/")) {
      const f = item.getAsFile();
      if (f) return f;
    }
  }
  for (const f of Array.from(data.files ?? [])) {
    if (f.type.startsWith("image/")) return f;
  }
  return null;
}

/** Insert text exactly as given at the selection, as one paste. */
function insertLiteral(view: EditorView, text: string) {
  view.dispatch(view.state.replaceSelection(text), { userEvent: "input.paste" });
}

/** A list item's marker (and task box) with nothing typed after it yet. */
const EMPTY_ITEM_RE = /^(\s*)(?:[-*+]|\d{1,3}[.)])[ \t]+(?:\[[ xX]\][ \t]+)?$/;
/** A line that is a list item. */
const LIST_ITEM_RE = /^\s*(?:[-*+]|\d{1,3}[.)])\s/;

/** Is line `n` (1-based) inside the note's leading `---` frontmatter block? */
function inFrontmatter(state: EditorState, n: number): boolean {
  const doc = state.doc;
  if (doc.lines < 2 || doc.line(1).text.trimEnd() !== "---") return false;
  for (let i = 2; i <= doc.lines; i++) {
    const t = doc.line(i).text.trimEnd();
    if (t === "---" || t === "...") return n <= i;
  }
  return false; // never closed: not frontmatter
}

/**
 * Where a pasted block (a list, heading, quote, table, fence, rule) goes when
 * the caret is not on an empty line. Inserted as-is, its first line would glue
 * onto the text before the caret ("Intro- a") and the text after the caret
 * would run into its last line. Instead:
 *
 *   • text before the caret → the block starts on a new line, after a blank
 *     line, or right under it when both are list items (one list, not two);
 *   • the caret on an empty item ("- ") and the paste is a list → the paste
 *     replaces that empty marker (no "- - a"), keeping its indent;
 *   • text after the caret → it moves below the block, after a blank line.
 *
 * Returns null when nothing needs to change: one cursor on an empty line, a
 * paste that does not start with block syntax, or more than one selection.
 * A ONE-line plain-text paste ("2. Then click Save") stays inline unless
 * `singleLine` says it is a block (it came out of the HTML converter).
 */
export function planBlockPaste(
  state: EditorState,
  text: string,
  singleLine = false,
): { from: number; to: number; insert: string; cursor: number } | null {
  if (state.selection.ranges.length !== 1) return null;
  const body = text.replace(/\r\n?/g, "\n").replace(/^(?:[ \t]*\n)+/, "").replace(/\s+$/, "");
  const first = body.split("\n", 1)[0] ?? "";
  if (!body || !MD_LINE_RE.test(first)) return null;
  if (!singleLine && !body.includes("\n")) return null;
  const { from, to } = state.selection.main;
  const startLine = state.doc.lineAt(from);
  const endLine = state.doc.lineAt(to);
  const before = state.sliceDoc(startLine.from, from);
  const after = state.sliceDoc(to, endLine.to);
  const pastedItem = LIST_ITEM_RE.test(first);

  // Frontmatter is YAML, not Markdown: a blank line there would break it.
  if (inFrontmatter(state, startLine.number)) return null;
  const lastLine = body.slice(body.lastIndexOf("\n") + 1);

  let start = from;
  let lead = "";
  let insert = body;
  const empty = after.trim() ? null : EMPTY_ITEM_RE.exec(before);
  if (empty && pastedItem) {
    // "- |" + a list: the paste's own markers replace the empty one.
    const indent = empty[1];
    start = startLine.from + indent.length;
    if (indent) insert = body.split("\n").map((l, i) => (i && l ? indent + l : l)).join("\n");
  } else if (empty) {
    // "- |" + a heading, table…: the empty marker goes, the block takes the line.
    start = startLine.from;
  } else if (before.trim()) {
    lead = LIST_ITEM_RE.test(before) && pastedItem ? "\n" : "\n\n";
  } else if (!after.trim()) {
    return null;
  }
  // Text after the caret moves below; a list item there stays in the same
  // list as a pasted list (no blank line, which would make the list loose).
  const sameList = (next: string) => LIST_ITEM_RE.test(next) && LIST_ITEM_RE.test(lastLine);
  let tail = "";
  if (after.trim()) tail = sameList(after) ? "\n" : "\n\n";
  else if (endLine.number < state.doc.lines) {
    // The paste ends this line; a paragraph on the next line would become a
    // lazy continuation of the block's last line, so keep a blank line.
    const next = state.doc.line(endLine.number + 1).text;
    if (next.trim() && !sameList(next)) tail = "\n";
  }
  const full = lead + insert + tail;
  return { from: start, to, insert: full, cursor: start + lead.length + insert.length };
}

/** Insert a paste that may be a block: on its own lines when it starts with
 *  block syntax ({@link planBlockPaste}), else exactly as given. Returns the
 *  range the inserted text now covers. */
function insertPasted(view: EditorView, text: string, singleLine = false): { from: number; to: number } {
  const plan = planBlockPaste(view.state, text, singleLine);
  if (!plan) {
    const from = view.state.selection.main.from;
    insertLiteral(view, text);
    return { from, to: from + text.length };
  }
  view.dispatch({
    changes: { from: plan.from, to: plan.to, insert: plan.insert },
    selection: EditorSelection.cursor(plan.cursor),
    scrollIntoView: true,
    userEvent: "input.paste",
  });
  return { from: plan.from, to: plan.from + plan.insert.length };
}

/** How long a Mod-Shift-V keypress waits for the browser's own paste event. */
const PLAIN_PASTE_WINDOW_MS = 400;
/** If the browser fires no paste for Mod-Shift-V (Safari, the desktop
 *  webview), read the clipboard ourselves after this long. */
const PLAIN_PASTE_FALLBACK_MS = 80;

export function smartPaste(save: SaveAttachment | undefined, importImage?: ImportImage) {
  const lifetimePlugin = ViewPlugin.fromClass(PasteLifetime);
  const handlers = EditorView.domEventHandlers({
    keydown(event, view) {
      if (!(event.metaKey || event.ctrlKey) || event.altKey) return false;
      if (!event.shiftKey) {
        // A deliberate Mod-V is never the late echo of a plain paste.
        if (event.key.toLowerCase() === "v") {
          const lt = view.plugin(lifetimePlugin);
          if (lt) lt.swallowUntil = 0;
        }
        return false;
      }
      if (event.key.toLowerCase() !== "v" || view.state.readOnly) return false;
      const lifetime = view.plugin(lifetimePlugin);
      if (!lifetime) return false;
      // Let the browser run its own paste (Chrome/Firefox fire one for this
      // chord); the paste handler sees the flag and inserts plain text.
      lifetime.plainUntil = Date.now() + PLAIN_PASTE_WINDOW_MS;
      if (lifetime.plainFallback) clearTimeout(lifetime.plainFallback);
      lifetime.plainFallback = setTimeout(() => {
        lifetime.plainFallback = null;
        if (!lifetime.plainUntil || !lifetime.alive || view.state.readOnly) return;
        const read = navigator.clipboard?.readText?.bind(navigator.clipboard);
        if (!read) return;
        const seq = lifetime.pasteSeq;
        void read()
          .then((text) => {
            // A real paste arrived meanwhile (it was handled as plain text,
            // since the window is still open): don't insert a second copy.
            if (lifetime.pasteSeq !== seq) return;
            if (text && lifetime.alive && !view.state.readOnly) {
              insertLiteral(view, text);
              // If the browser's own paste for this keypress shows up late,
              // swallow it rather than inserting a second copy.
              lifetime.swallowUntil = lifetime.plainUntil;
            }
            lifetime.plainUntil = 0;
          })
          .catch(() => {
            /* clipboard read refused: nothing to paste */
          });
      }, PLAIN_PASTE_FALLBACK_MS);
      return false;
    },

    paste(event, view) {
      if (view.state.readOnly) return false;
      const data = event.clipboardData;
      const lifetime = view.plugin(lifetimePlugin);
      if (lifetime && lifetime.swallowUntil > Date.now()) {
        lifetime.swallowUntil = 0;
        event.preventDefault();
        return true;
      }
      const plainOnly = !!lifetime && lifetime.plainUntil > Date.now();
      if (lifetime) {
        lifetime.pasteSeq++;
        lifetime.plainUntil = 0;
        if (lifetime.plainFallback) {
          clearTimeout(lifetime.plainFallback);
          lifetime.plainFallback = null;
        }
      }
      const rawText = data?.getData("text/plain") ?? "";

      // 0) Paste as plain text, or anywhere inside a code block: the clipboard's
      //    plain text goes in exactly as it is. No HTML conversion, no fencing,
      //    no re-wrapping, so code keeps its indentation.
      const sel0 = view.state.selection.main;
      if (plainOnly || inCodeBlock(view.state, sel0.from)) {
        if (!rawText && !plainOnly) return false;
        // Plain paste of a clipboard with no text (an image): insert nothing,
        // and don't let the browser insert it either.
        event.preventDefault();
        if (!rawText) return true;
        insertLiteral(view, rawText);
        return true;
      }

      // 1) An image on the clipboard → save + embed.
      const img = save ? imageFile(data) : null;
      if (img) {
        event.preventDefault();
        if (lifetime) {
          void embedImage(
            view,
            img,
            save!,
            lifetimePlugin,
            lifetime,
            lifetime.editabilityEpoch,
          );
        }
        return true;
      }

      // 2) A bare URL pasted over a selection → linkify the selection.
      const text = data?.getData("text/plain")?.trim() ?? "";
      const sel = view.state.selection.main;
      if (!sel.empty && URL_RE.test(text)) {
        event.preventDefault();
        const label = view.state.sliceDoc(sel.from, sel.to);
        const insert = `[${label}](${text})`;
        view.dispatch({
          changes: { from: sel.from, to: sel.to, insert },
          selection: EditorSelection.cursor(sel.from + insert.length),
          userEvent: "input.paste",
        });
        return true;
      }

      // 3) Raw HTML *source* → wrap in a ```html fence so live-preview renders
      //    it as an editable preview block. The fence keeps the whole snippet as
      //    one node even with blank lines inside (unfenced HTML splits at blank
      //    lines into several HTMLBlocks that render piecemeal), and stops the
      //    parser folding `<div>` soup into a caret-trapping block widget.
      if (looksLikeHtmlSource(text)) {
        event.preventDefault();
        insertPasted(view, fenceHtml(text), true);
        return true;
      }

      // 4) The plain flavor is already Markdown or code, and the HTML next to
      //    it is only a styled rendering of it (VS Code, a highlighted <pre>):
      //    insert the source itself.
      const html = data?.getData("text/html") ?? "";
      if (
        html.trim() &&
        rawText.trim() &&
        (looksLikeCodeHtml(html) || (looksLikeMarkdown(rawText) && !htmlHasStructure(html)))
      ) {
        event.preventDefault();
        insertPasted(view, rawText);
        return true;
      }

      // 5) Rich content whose plain flavor is prose but that also carries a
      //    `text/html` flavor (Notion, Google Docs, a web selection) → convert
      //    that HTML to clean Markdown. Only intervene when it actually yields
      //    Markdown that differs from the plain text; otherwise fall through to
      //    CodeMirror's plain-text paste.
      if (html.trim()) {
        const md = htmlClipboardToMarkdown(html);
        if (md && md !== text) {
          event.preventDefault();
          const singleCursor = view.state.selection.ranges.length === 1;
          const range = insertPasted(view, md, true);
          // Web images in the paste → stored in the vault, not hotlinked.
          // One range is tracked, so a multi-cursor paste keeps its links.
          const urls = importImage && singleCursor ? remoteImageUrls(md) : [];
          if (urls.length && lifetime) {
            importPastedImages(view, range, urls, importImage!, lifetimePlugin, lifetime);
          }
          return true;
        }
      }

      // 6) Hard-wrapped plain text (a PDF) → whole paragraphs.
      if (!html.trim()) {
        const reflowed = reflowHardWraps(rawText);
        if (reflowed) {
          event.preventDefault();
          insertLiteral(view, reflowed);
          return true;
        }
      }

      // 7) Plain Markdown that starts with a block (a list, heading, quote,
      //    table, fence) pasted mid-line: give it its own lines instead of
      //    gluing its first line onto the text at the caret.
      if (rawText.trim() && planBlockPaste(view.state, rawText)) {
        event.preventDefault();
        insertPasted(view, rawText);
        return true;
      }
      return false;
    },

    drop(event, view) {
      if (view.state.readOnly || !save) return false;
      const img = imageFile(event.dataTransfer);
      if (!img) return false;
      event.preventDefault();
      // Drop the caret where the file landed before inserting.
      const pos = view.posAtCoords({ x: event.clientX, y: event.clientY });
      if (pos != null) {
        view.dispatch({ selection: EditorSelection.cursor(pos) });
      }
      const lifetime = view.plugin(lifetimePlugin);
      if (lifetime) {
        void embedImage(
          view,
          img,
          save,
          lifetimePlugin,
          lifetime,
          lifetime.editabilityEpoch,
        );
      }
      return true;
    },
  });
  return [lifetimePlugin, handlers];
}
