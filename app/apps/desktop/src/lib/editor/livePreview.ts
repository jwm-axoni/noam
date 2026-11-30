// Live-preview inline rendering — inline-rendered markdown while you edit, built
// on CodeMirror decorations only (the buffer stays raw markdown, so files still
// round-trip losslessly and the CRDT is untouched — spec 01 §1).
//
// While the cursor is off a line, that line's markdown *markers* are hidden and
// the content is left styled by the syntax highlighter (theme.ts):
//   #, ##            → hidden; the heading text keeps its heading size
//   **b** *i* ~~s~~  → markers hidden; text stays bold / italic / struck
//   `code`           → backticks hidden; text keeps the mono chip
//   >                → blockquote marker hidden (the bar comes from blocks.ts)
//   - * +            → replaced with a • bullet
//   [text](url)      → shows just `text`, underlined + clickable
//   ```lang … ```    → fence text hidden; the empty lines pad the code well
// Put the caret ON a construct and its raw markers reappear, so editing is
// direct. "On" is measured two different ways, and the difference is the whole
// feel of the editor (see ./reveal.ts):
//   LINE scope   — structure markers (#, >, the task dash, code fences) and
//                  the block widgets. Editing a heading is editing the whole
//                  line; a code fence reveals while any line of its block is.
//   TOKEN scope  — inline markers (**, *, ~~, ==, %%, `, [](), ![]()). Only
//                  the span the selection touches unfolds, so `# Head **bold**`
//                  with the caret at the end of the line shows its `#` and
//                  keeps the `**` hidden.
// Blur the editor and NOTHING is active: click into the sidebar and the note
// reads as a finished page.
//
// Raw HTML *blocks* embedded in a note render in place (never execute — see
// HtmlEmbedWidget) unless the cursor is inside them, in which case the source
// shows for editing.
//
// GFM tables are the exception to that rule: they are ALWAYS the rendered
// table, because their widget is editable (./table/TableWidget). Clicking a
// cell types into the cell, so there is no source to fall back to.

import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import { type EditorState, StateField } from "@codemirror/state";
import {
  Decoration,
  type DecorationSet,
  EditorView,
  ViewPlugin,
  type ViewUpdate,
  WidgetType,
} from "@codemirror/view";
import type { SyntaxNodeRef } from "@lezer/common";
import { createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { ImageViewer } from "../../components/filePreview/ImageViewer";
import { LazyPdfViewer as PdfViewer } from "../../components/filePreview/LazyPdfViewer";
import { previewKind } from "../preview";
import { frontmatterField } from "./frontmatter";
import { CALLOUT_RE } from "./ofm/callout";
import { columnsRangesFor, columnsSpansFor } from "./ofm/columns";
import { isReading } from "./viewMode";
import {
  activeLineChecker,
  focusMoved,
  isFocused,
  lineSpanChecker,
  selectionTouches,
  setFocused,
  tokenOwner,
} from "./reveal";
import { assetLoadable, fileCardFor, FileCardWidget } from "./fileCard";
import { RELATED_FENCE_LANG, relationEntriesInFrontmatter } from "./insertMenu";

/** How far into the note the related view looks for its frontmatter. */
const FRONTMATTER_SCAN = 64 * 1024;
import { RelatedRecordsWidget, type RelatedSource } from "./relatedRecords";
import { TableWidget } from "./table/TableWidget";
import { TASK_RE } from "./tasks";
import { wikilinkRe } from "./wikilinks";

/** Turns an image `src` into a webview-loadable URL (see CreateEditorOptions). */
type ResolveAsset = (src: string) => string;

/** What the host knows about an attachment for THIS viewer (a file card's size). */
export type AssetInfo = (src: string) => { size?: number | null } | null;

const identityAsset: ResolveAsset = (src) => src;

/** The dot that stands in for a `-`/`*`/`+` list marker (and the space after it). */
class BulletWidget extends WidgetType {
  eq() {
    return true;
  }
  toDOM() {
    const s = document.createElement("span");
    s.className = "cm-bullet";
    s.setAttribute("aria-hidden", "true");
    const dot = document.createElement("span");
    dot.className = "cm-bullet-dot";
    s.append(dot);
    return s;
  }
}

/** Tags that could execute code or leak styles — dropped entirely. */
const BLOCKED_HTML_TAGS = new Set([
  "SCRIPT",
  "STYLE",
  "LINK",
  "IFRAME",
  "OBJECT",
  "EMBED",
  "META",
  "BASE",
]);

/**
 * Render an embedded HTML fragment into `target` as real DOM so it flows inline
 * with the surrounding Markdown — a heading, an image, a paragraph, all in the
 * one note. It's a *render, never a run*: `<script>`/`<style>`/frames are
 * dropped, every `on*` handler and `javascript:` URL is stripped, and anchors
 * are rewired to open externally (a raw `<a href>` would otherwise navigate the
 * whole app away). `DOMParser` splits head/body even for a full-document paste,
 * so `<!DOCTYPE html>…<body>…` renders just its body content.
 */
/**
 * Is a URL attribute value dangerous to keep? Browsers ignore ASCII whitespace
 * and control chars inside a scheme, so `java\tscript:` executes — strip those
 * before checking, then block script-y schemes and non-image `data:` (which can
 * carry `data:text/html`). A tab/newline no longer defeats the check.
 */
function isDangerousUrl(raw: string): boolean {
  const v = raw.replace(/[\u0000-\u0020]+/g, "").toLowerCase();
  if (v.startsWith("data:")) return !v.startsWith("data:image/");
  return v.startsWith("javascript:") || v.startsWith("vbscript:");
}

function renderEmbeddedHtml(target: HTMLElement, html: string, resolveAsset: ResolveAsset) {
  const parsed = new DOMParser().parseFromString(html, "text/html");
  parsed.querySelectorAll("*").forEach((el) => {
    // Uppercase so a foreign-content (SVG/MathML) <script> — whose tagName is
    // lowercase — is caught by the same blocklist as an HTML one.
    if (BLOCKED_HTML_TAGS.has(el.tagName.toUpperCase())) {
      el.remove();
      return;
    }
    for (const attr of Array.from(el.attributes)) {
      const name = attr.name.toLowerCase();
      const isUrlAttr = name === "href" || name === "src" || name === "xlink:href";
      if (name.startsWith("on")) {
        // Inline event handlers.
        el.removeAttribute(attr.name);
      } else if (name === "style") {
        // Inline styles enable full-screen fixed overlays / UI spoofing.
        el.removeAttribute(attr.name);
      } else if (isUrlAttr && isDangerousUrl(attr.value)) {
        el.removeAttribute(attr.name);
      }
    }
    // Point <img> at a loadable URL so vault-local images actually display.
    if (el.tagName === "IMG") {
      const src = el.getAttribute("src");
      if (src) el.setAttribute("src", resolveAsset(src));
    }
    // Rewire links so a click opens externally instead of hijacking the window.
    if (el.tagName === "A") {
      const href = el.getAttribute("href") ?? "";
      el.removeAttribute("href");
      if (/^(https?:|mailto:)/i.test(href)) {
        el.setAttribute("data-href", href);
        el.classList.add("cm-md-link");
      }
    }
  });
  target.innerHTML = parsed.body.innerHTML;
}

/** A block of raw HTML rendered inline (see {@link renderEmbeddedHtml}). */
class HtmlEmbedWidget extends WidgetType {
  constructor(readonly html: string, readonly resolveAsset: ResolveAsset) {
    super();
  }
  eq(other: HtmlEmbedWidget) {
    // The resolver is part of the rendering: its `<img>` srcs are resolved at
    // `toDOM` time. A host whose assets resolve asynchronously (the browser
    // build's blob index) hands in a NEW resolver once they arrive, and the
    // embed must redraw then. The desktop keeps one resolver per view, so this
    // never invalidates there.
    return other.html === this.html && other.resolveAsset === this.resolveAsset;
  }
  toDOM() {
    const el = document.createElement("div");
    el.className = `cm-md-html ${BLOCK_INSET_CLASS}`;
    renderEmbeddedHtml(el, this.html, this.resolveAsset);
    return el;
  }
  // Let clicks through so rewired anchors (cm-md-link) reach the mousedown handler.
  ignoreEvent() {
    return false;
  }
}

/** A Markdown `![alt](src)` image rendered inline. */
class ImageWidget extends WidgetType {
  private root: Root | null = null;
  constructor(readonly src: string, readonly alt: string) {
    super();
  }
  eq(other: ImageWidget) {
    return other.src === this.src && other.alt === this.alt;
  }
  toDOM() {
    const host = document.createElement("span");
    host.className = "cm-md-img-host";
    this.root = createRoot(host);
    this.root.render(createElement(ImageViewer, {
      src: this.src,
      name: this.alt || "Image",
      alt: this.alt,
      compact: true,
    }));
    return host;
  }
  destroy() {
    this.root?.unmount();
    this.root = null;
  }
  ignoreEvent() {
    return false;
  }
}

/**
 * A `![alt](src.pdf)` embed rendered with the shared PDF.js viewer. The wrapper
 * flows as a block even though CodeMirror owns it as an inline widget.
 */
class PdfEmbedWidget extends WidgetType {
  private root: Root | null = null;
  constructor(readonly src: string, readonly name: string) {
    super();
  }
  eq(other: PdfEmbedWidget) {
    return other.src === this.src;
  }
  toDOM() {
    const wrap = document.createElement("div");
    wrap.className = "cm-md-pdf";
    this.root = createRoot(wrap);
    this.root.render(createElement(PdfViewer, {
      src: this.src,
      name: this.name || "PDF",
      compact: true,
    }));
    return wrap;
  }
  destroy() {
    this.root?.unmount();
    this.root = null;
  }
  ignoreEvent() {
    return true; // let the embedded viewer own its clicks/scroll
  }
}

class MediaEmbedWidget extends WidgetType {
  constructor(
    readonly src: string,
    readonly name: string,
    readonly kind: "audio" | "video",
  ) {
    super();
  }
  eq(other: MediaEmbedWidget) {
    return other.src === this.src && other.name === this.name && other.kind === this.kind;
  }
  toDOM() {
    const wrap = document.createElement("span");
    wrap.className = `cm-md-media cm-md-media-${this.kind}`;
    const media = document.createElement(this.kind);
    media.src = this.src;
    media.controls = true;
    media.preload = "metadata";
    media.setAttribute("aria-label", this.name || this.kind);
    const error = document.createElement("span");
    error.className = "cm-md-media-error";
    media.addEventListener("error", () => {
      error.textContent = `Can't play ${this.name || "this file"}. Use its file tab to open it externally.`;
    });
    wrap.append(media, error);
    return wrap;
  }
  ignoreEvent() {
    return true;
  }
}

const bullet = Decoration.replace({ widget: new BulletWidget() });
const hidden = Decoration.replace({});
/**
 * The box an ordered marker of `digits` digits gets: a generous figure width
 * per digit plus the `.`/`)`. Shared with ./indentGuides' hanging indent.
 */
export function listNumberWidth(digits: number): string {
  return `${(digits * 0.6 + 0.4).toFixed(2)}em`;
}

/**
 * Block replace widgets are direct children of `.cm-content`, siblings of
 * `.cm-line` — so they miss the `.cm-line` horizontal inset that keeps the prose
 * column centred (see `--editor-pad-x` in tokens.css). This class hands them the
 * same one. INLINE replace widgets (images, PDF embeds) live inside a line and
 * must NOT carry it.
 */
export const BLOCK_INSET_CLASS = "cm-block-inset";

/**
 * "Is this node inside the YAML frontmatter?" — the region decorates itself
 * (frontmatter.ts), so every other source skips it. Containment, not overlap:
 * the syntax tree's root node starts at 0 as well, and skipping that would skip
 * the whole document.
 */
function frontmatterChecker(state: EditorState): (from: number, to: number) => boolean {
  const fm = state.field(frontmatterField, false) ?? null;
  if (!fm) return () => false;
  return (from, to) => from < fm.to && to <= fm.to;
}

/**
 * Block-level widgets (raw HTML blocks, ```html fences, GFM tables). These use
 * `Decoration.replace({block: true})` over multiple lines, which CodeMirror
 * only accepts from a StateField — a view plugin providing them throws
 * `RangeError: Block decorations may not be specified via plugins`. So they
 * live here, computed over the whole document, while the inline marker work
 * stays in the (viewport-scoped) plugin below.
 */
/**
 * The block field's value: the decorations, plus every block whose rendering
 * DEPENDS ON THE SELECTION — an HTML block or a fenced block, which show source
 * while you edit them. (A table is not among them: it is always the editable
 * widget, so no caret move can change its decoration.)
 *
 * Those ranges are what makes the memoisation below safe. On a selection-only
 * transaction the only thing that can change is whether one of them is being
 * edited, so when no caret is near one on EITHER side of the move, the previous
 * set is still correct. Without this, every arrow key re-parsed the whole
 * document (`ensureSyntaxTree` over `doc.length`) before the cursor moved.
 */
interface BlockDecorations {
  deco: DecorationSet;
  blocks: Array<[number, number]>;
}

function buildBlockDecorations(
  state: EditorState,
  resolveAsset: ResolveAsset,
  onNavigate?: (target: string) => void,
  onOpenLink?: (href: string) => void,
  related?: RelatedSource,
): BlockDecorations {
  const doc = state.doc;
  const decos: ReturnType<Decoration["range"]>[] = [];
  const blocks: Array<[number, number]> = [];
  const isActive = activeLineChecker(state);
  const inFrontmatter = frontmatterChecker(state);
  // A `::: columns` fence drawn as one widget (ofm/columns.ts) owns its lines:
  // a second block replace touching any of them would overlap that one. (The
  // field already leaves a fence that a block node crosses undrawn; the
  // overlap test keeps this side safe on its own.)
  const columnRanges = columnsRangesFor(state);
  const inColumns = (from: number, to: number) => columnRanges.some(([f, t]) => from < t && to > f);
  // Whether a fence is drawn depends on the selection, so every fence is a
  // selection-dependent block for the memo below.
  blocks.push(...columnsSpansFor(state));

  // Force-parse the whole doc if the background parse hasn't caught up yet —
  // notes are small, and a partially-parsed tree would silently drop widgets.
  const tree = ensureSyntaxTree(state, doc.length, 100) ?? syntaxTree(state);
  tree.iterate({
    enter: (node) => {
      // Nothing decorates inside the frontmatter region (see frontmatter.ts).
      if (inFrontmatter(node.from, node.to)) return false;
      // The root contains every fence; skipping it would skip the whole note.
      if (node.name !== "Document" && inColumns(node.from, node.to)) return false;
      // Record the selection-dependent candidates for the memo before the
      // branches decide anything, so the bookkeeping stays out of the rendering
      // logic. Over-recording (a non-html fence) only costs a rebuild.
      if (node.name === "HTMLBlock" || node.name === "FencedCode") {
        blocks.push([node.from, node.to]);
      }
      if (node.name === "HTMLBlock") {
        if (!isActive(node.from, node.to)) {
          const html = doc.sliceString(node.from, node.to);
          decos.push(
            Decoration.replace({
              widget: new HtmlEmbedWidget(html, resolveAsset),
              block: true,
            }).range(node.from, node.to)
          );
        }
        return false;
      }

      // A ```html fenced block → render its HTML as an inline preview (the
      // same sanitized render as a bare HTML block). The fence is what a
      // pasted HTML snippet lands in (see paste.ts): it survives blank lines
      // inside the markup, and shows raw source for editing when the cursor
      // is inside it.
      if (node.name === "FencedCode") {
        const info = node.node.getChild("CodeInfo");
        const lang = info ? (doc.sliceString(info.from, info.to).trim().split(/\s/)[0] ?? "").toLowerCase() : "";
        // A related-records view (S2b): resolved per viewer, never written back.
        if (lang === RELATED_FENCE_LANG && !isActive(node.from, node.to)) {
          const codeNode = node.node.getChild("CodeText");
          const body = codeNode ? doc.sliceString(codeNode.from, codeNode.to) : "";
          decos.push(
            Decoration.replace({
              widget: new RelatedRecordsWidget(
                body,
                related,
                onNavigate,
                BLOCK_INSET_CLASS,
                // The note's own relationships: editing them rebuilds the table.
                relationEntriesInFrontmatter(doc.sliceString(0, Math.min(doc.length, FRONTMATTER_SCAN))).join("\n"),
              ),
              block: true,
            }).range(node.from, node.to)
          );
          return false;
        }
        if ((lang === "html" || lang === "htm") && !isActive(node.from, node.to)) {
          const codeNode = node.node.getChild("CodeText");
          const html = codeNode ? doc.sliceString(codeNode.from, codeNode.to) : "";
          if (html.trim()) {
            decos.push(
              Decoration.replace({
                widget: new HtmlEmbedWidget(html, resolveAsset),
                block: true,
              }).range(node.from, node.to)
            );
          }
        }
        return false;
      }

      // GFM table → an EDITABLE rendered table (./table/TableWidget). Alone
      // among the widgets here it is not conditioned on the active line:
      // clicking a table must not flip it to `| a | b |` source, so the cells
      // are the editing surface and the source is never shown in its place.
      if (node.name === "Table") {
        const src = doc.sliceString(node.from, node.to);
        decos.push(
          Decoration.replace({
            widget: new TableWidget(src, {
              onNavigate,
              onOpenLink,
              readOnly: state.readOnly,
            }),
            block: true,
          }).range(node.from, node.to)
        );
        return false;
      }
      return undefined;
    },
  });

  return { deco: Decoration.set(decos, true), blocks };
}

/** Is any selection-dependent block on a line this state's selection touches? */
function blocksTouched(blocks: Array<[number, number]>, state: EditorState): boolean {
  if (blocks.length === 0) return false;
  const onLine = lineSpanChecker(state);
  return blocks.some(([from, to]) => onLine(from, to));
}

function buildDecorations(
  view: EditorView,
  resolveAsset: ResolveAsset,
  onOpenLink?: (href: string) => void,
  assetInfo?: AssetInfo,
): DecorationSet {
  const { state } = view;
  const doc = state.doc;
  const decos: ReturnType<Decoration["range"]>[] = [];
  const isActive = activeLineChecker(state);
  const touches = selectionTouches(state);
  const inFrontmatter = frontmatterChecker(state);

  /**
   * TOKEN scope: is the inline construct this marker belongs to being edited?
   * A marker with no inline owner answers for itself.
   */
  const isActiveToken = (node: SyntaxNodeRef): boolean => {
    const owner = tokenOwner(node.node);
    return owner ? touches(owner.from, owner.to) : touches(node.from, node.to);
  };

  /**
   * The `[!type]` head of a callout marker, if `pos` sits inside one.
   *
   * lezer reads `[!warning]` as a shortcut-reference Link, so its `[` and `]`
   * would otherwise fold away TOKEN-scoped and leave `> !warning Careful` on
   * screen the moment you tried to edit the marker. The marker is STRUCTURE:
   * ofm/callout.ts replaces the whole span with an icon off the line, and on the
   * line it must read exactly as it was typed.
   */
  const inCalloutMarker = (from: number, to: number): boolean => {
    const line = doc.lineAt(from);
    if (!CALLOUT_RE.test(line.text)) return false;
    const open = line.text.indexOf("[!");
    const close = line.text.indexOf("]", open);
    // The node must lie WHOLLY inside `[!type]`. A Paragraph that merely starts
    // there runs on into the callout's body lines, and skipping it would leave
    // every later line's `> ` on screen.
    return open >= 0 && close > open && from >= line.from + open && to <= line.from + close + 1;
  };

  // `[[wiki-links]]` are owned by the wikilinks plugin; never touch their marks.
  // (`wikilinkRe()` mints a fresh regex per call — the `g` flag carries
  // `lastIndex` state, so one shared instance silently skips matches.)
  const wikiRanges: Array<[number, number]> = [];
  for (const { from, to } of view.visibleRanges) {
    const text = doc.sliceString(from, to);
    const re = wikilinkRe();
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      wikiRanges.push([from + m.index, from + m.index + m[0].length]);
    }
  }
  const inWiki = (pos: number) => wikiRanges.some(([a, b]) => pos >= a && pos < b);

  const hide = (from: number, to: number) => {
    if (to > from) decos.push(hidden.range(from, to));
  };

  /**
   * A link (or a non-embeddable `![]()`) alone on its line that names an
   * attachment THIS viewer can load → a file card over the link (S2b). An
   * unloadable one stays the plain link text.
   */
  const revealing = isFocused(state) && !isReading(state);
  const inside = (from: number, to: number) =>
    revealing && state.selection.ranges.some((r) => r.from > from && r.to < to);
  const fileCard = (node: SyntaxNodeRef): boolean => {
    // A card unfolds only for a selection INSIDE its link: a click or tap on
    // the card lands the caret at its edge, which selects the block (the
    // phone's handle) without turning the card back into source.
    if (inside(node.from, node.to)) return false;
    const line = doc.lineAt(node.from);
    const text = node.name === "Image" ? line.text.replace(/^( {0,3})!/, "$1") : line.text;
    const card = fileCardFor(text);
    if (!card) return false;
    // The node must BE the line's link (an Image node starts at its `!`, which
    // the stripped text dropped, so the offsets line up the same way).
    if (line.from + card.from !== node.from) return false;
    if (!assetLoadable(resolveAsset(card.src))) return false;
    const size = assetInfo?.(card.src)?.size ?? null;
    decos.push(
      Decoration.replace({ widget: new FileCardWidget(card, size, onOpenLink) }).range(node.from, node.to),
    );
    return true;
  };

  for (const { from, to } of view.visibleRanges) {
    syntaxTree(state).iterate({
      from,
      to,
      enter: (node) => {
        // Frontmatter owns its own look: without this, lezer's reading of
        // `key: v\n---` as a SetextHeading2 would hide the region's HeaderMark
        // and render the YAML as a giant bold heading (see frontmatter.ts).
        if (inFrontmatter(node.from, node.to)) return false;
        // Block HTML is rendered by the block-widget StateField; never style
        // its children here.
        if (node.name === "HTMLBlock") {
          return false;
        }

        // A non-active ```html fence is replaced by the StateField; skip its
        // children. Any other fence keeps its code on screen, but its fence
        // TEXT folds away while no selection touches the block: the two lines
        // stay as the well's top and bottom padding and codeFence.ts labels
        // the language. LINE scope over the whole block, so the caret landing
        // on any line of it brings both fences back for editing.
        if (node.name === "FencedCode") {
          const info = node.node.getChild("CodeInfo");
          const lang = info
            ? (doc.sliceString(info.from, info.to).trim().split(/\s/)[0] ?? "").toLowerCase()
            : "";
          const active = isActive(node.from, node.to);
          if ((lang === "html" || lang === "htm" || lang === RELATED_FENCE_LANG) && !active) {
            return false;
          }
          if (!active) {
            const marks = node.node.getChildren("CodeMark");
            // From the first backtick, never the line start: a fence inside a
            // quote or list has a QuoteMark/indent before it that is not ours.
            if (marks[0]) hide(marks[0].from, doc.lineAt(marks[0].from).to);
            // An unclosed fence has one mark; its last line is code.
            if (marks.length > 1) {
              const close = marks[marks.length - 1];
              hide(close.from, close.to);
            }
          }
          return;
        }

        // A table is ALWAYS replaced by the StateField's editable widget, so
        // nothing underneath one is ever on screen — never style its children.
        if (node.name === "Table") return false;

        // Wiki-links are the wikilinks plugin's territory, marks and all.
        if (inWiki(node.from)) return;
        // …and so is a callout's `[!type]`, which belongs to ofm/callout.ts.
        if (inCalloutMarker(node.from, node.to)) return false;

        switch (node.name) {
          // ---- LINE scope: the markers that give a LINE its shape ----------
          case "HeaderMark": {
            if (isActive(node.from, node.to)) break;
            // Swallow the single space between the marker and the heading text.
            let end = node.to;
            if (doc.sliceString(end, end + 1) === " ") end += 1;
            hide(node.from, end);
            break;
          }
          case "QuoteMark":
            if (!isActive(node.from, node.to)) hide(node.from, node.to);
            break;
          case "Escape":
            // `\*` — hide the backslash, keep the character it protects. Put
            // the caret on the line and the backslash returns for editing.
            if (!isActive(node.from, node.to)) hide(node.from, node.from + 1);
            break;
          case "ListMark": {
            if (!/^[-*+]$/.test(doc.sliceString(node.from, node.to))) {
              // `1.` / `1)` stays text; it only gets a class (theme.ts).
              const digits = node.to - node.from - 1;
              decos.push(
                Decoration.mark({
                  class: "cm-list-number",
                  attributes: { style: `--list-number-width:${listNumberWidth(digits)}` },
                }).range(node.from, node.to),
              );
              break;
            }
            const line = doc.lineAt(node.from);
            const task = TASK_RE.exec(line.text);
            if (task) {
              // Task item (`- [ ]`) → hide the dash so the checkbox (rendered
              // by ./tasks) stands alone. LINE-scoped, because the raw `- [ ]`
              // has to come back for editing and ./tasks drops the checkbox on
              // exactly the same rule.
              if (isActive(node.from, node.to)) break;
              const boxFrom = line.from + line.text.indexOf(task[1]);
              hide(node.from, boxFrom);
            } else {
              // A plain bullet is a • even while you type on the line: a marker
              // that changes shape under the caret is the flicker this stage
              // exists to remove. Backspace still deletes the real `-`
              // (deleteMarkupBackward) — the decoration never touches the doc.
              // The widget also covers ONE following space, so the marker is a
              // fixed-width box the hanging indent can count on (theme.ts).
              const end = doc.sliceString(node.to, node.to + 1) === " " ? node.to + 1 : node.to;
              decos.push(bullet.range(node.from, end));
            }
            break;
          }
          // ---- TOKEN scope: inline markers unfold one span at a time -------
          case "EmphasisMark":
          case "StrikethroughMark":
          case "HighlightMark":
          case "OfmCommentMark":
          case "LinkMark":
            if (!isActiveToken(node)) hide(node.from, node.to);
            break;
          case "CodeMark":
            // Only inline-code backticks; the FencedCode branch owns fences.
            if (node.node.parent?.name === "InlineCode" && !isActiveToken(node)) {
              hide(node.from, node.to);
            }
            break;
          case "URL":
          case "LinkTitle":
            // Hide the (url "title") of a real link; leave autolinks as-is.
            if (node.node.parent?.name === "Link" && !isActiveToken(node)) {
              hide(node.from, node.to);
            }
            break;
          case "Image": {
            {
              const urlNode = node.node.getChild("URL");
              const src = urlNode ? doc.sliceString(urlNode.from, urlNode.to) : "";
              const kind = src ? previewKind(src) : null;
              if (kind !== "image" && kind !== "pdf" && kind !== "audio" && kind !== "video" && fileCard(node)) {
                return false;
              }
            }
            if (isActiveToken(node)) break;
            // Render `![alt](src)` in place; skip its child marks. Images become
            // an inline <img>; PDFs become a framed preview block. (Both embed
            // the same way — the file type picks the widget.)
            const urlNode = node.node.getChild("URL");
            const src = urlNode ? doc.sliceString(urlNode.from, urlNode.to) : "";
            if (src) {
              const raw = doc.sliceString(node.from, node.to);
              const alt = /^!\[([^\]]*)\]/.exec(raw)?.[1] ?? "";
              const kind = previewKind(src);
              const resolved = resolveAsset(src);
              const widget = kind === "pdf"
                ? new PdfEmbedWidget(resolved, alt)
                : kind === "audio" || kind === "video"
                  ? new MediaEmbedWidget(resolved, alt, kind)
                  : new ImageWidget(resolved, alt);
              decos.push(
                Decoration.replace({ widget }).range(node.from, node.to)
              );
              return false;
            }
            break;
          }
          case "Link": {
            if (fileCard(node)) return false;
            // Underline + make the visible text clickable; the URL is opened
            // externally on click (see the mousedown handler below). Dropped
            // while the link is being edited, or a click meant to place the
            // caret in the link text would navigate away instead.
            if (isActiveToken(node)) break;
            const urlNode = node.node.getChild("URL");
            const url = urlNode ? doc.sliceString(urlNode.from, urlNode.to) : "";
            if (url) {
              decos.push(
                Decoration.mark({
                  class: "cm-md-link",
                  attributes: { "data-href": url },
                }).range(node.from, node.to)
              );
            }
            break;
          }
        }
      },
    });
  }

  return Decoration.set(decos, true);
}

/**
 * Live preview = two cooperating extensions:
 *  - a StateField for the block widgets (HTML blocks, ```html fences, tables) —
 *    the only place CodeMirror accepts block/multi-line replace decorations;
 *  - a view plugin for the inline marker work, rebuilt on edits, scroll, and
 *    cursor moves.
 */
export function livePreview(
  opts: {
    resolveAsset?: ResolveAsset;
    onNavigate?: (target: string) => void;
    onOpenLink?: (href: string) => void;
    related?: RelatedSource;
    assetInfo?: AssetInfo;
  } = {}
) {
  const resolveAsset = opts.resolveAsset ?? identityAsset;
  const onNavigate = opts.onNavigate;
  const onOpenLink = opts.onOpenLink;
  const related = opts.related;
  const assetInfo = opts.assetInfo;

  const blockWidgets = StateField.define<BlockDecorations>({
    create: (state) =>
      buildBlockDecorations(state, resolveAsset, onNavigate, onOpenLink, related),
    update(value, tr) {
      if (tr.docChanged || tr.startState.readOnly !== tr.state.readOnly) {
        return buildBlockDecorations(
          tr.state,
          resolveAsset,
          onNavigate,
          onOpenLink,
          related,
        );
      }
      const selectionMoved = !tr.startState.selection.eq(tr.state.selection);
      const focusMovedHere = tr.effects.some((e) => e.is(setFocused));
      if (!selectionMoved && !focusMovedHere) return value;
      // Nothing near a selection-dependent block changed hands → the previous
      // set still holds. (The table widget is selection-independent, so it is
      // never a reason to rebuild.)
      if (
        !blocksTouched(value.blocks, tr.startState) &&
        !blocksTouched(value.blocks, tr.state)
      ) {
        return value;
      }
      return buildBlockDecorations(
        tr.state,
        resolveAsset,
        onNavigate,
        onOpenLink,
        related,
      );
    },
    provide: (f) => EditorView.decorations.from(f, (v) => v.deco),
  });

  const inlinePlugin = ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;
      constructor(view: EditorView) {
        this.decorations = buildDecorations(view, resolveAsset, onOpenLink, assetInfo);
      }
      update(u: ViewUpdate) {
        // `focusMoved`: blurring hides every marker, so the set goes stale the
        // moment focus moves even though neither doc nor selection did.
        if (u.docChanged || u.viewportChanged || u.selectionSet || focusMoved(u)) {
          this.decorations = buildDecorations(u.view, resolveAsset, onOpenLink, assetInfo);
        }
      }
    },
    {
      decorations: (v) => v.decorations,
      eventHandlers: {
        mousedown(event) {
          const el = (event.target as HTMLElement).closest(".cm-md-link");
          const href = el?.getAttribute("data-href");
          if (!href || !onOpenLink) return false;
          event.preventDefault();
          onOpenLink(href);
          return true;
        },
      },
    }
  );

  return [blockWidgets, inlinePlugin];
}
