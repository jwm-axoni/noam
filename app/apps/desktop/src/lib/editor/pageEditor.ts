// The visual page editor (S2b) on top of the Markdown editor: block handles in
// the gutter (drag to reorder, "+" to insert), the keyboard move commands, the
// insert actions shared by "/" and "+", hidden `^id` anchors, and the phone's
// tap-to-select handle with its "Insert below" sheet.
//
// The buffer stays Markdown. Every action here is ONE editor transaction of
// plain changes (./pageBlocks.ts plans them), so yCollab turns it into one Yjs
// transaction: one undo step, and it merges with a teammate's edit elsewhere.
// Desktop and web share this file; the host only supplies `saveAttachment`.

import { startCompletion } from "@codemirror/autocomplete";
import { EditorSelection, Facet, type Extension, Prec } from "@codemirror/state";
import {
  Decoration,
  type DecorationSet,
  EditorView,
  keymap,
  ViewPlugin,
  type ViewUpdate,
} from "@codemirror/view";
import { parseBlocks, type Block } from "@noam/contracts/blocks";
import {
  attachmentMarkdown,
  fileExt,
  INSERT_ITEMS,
  insertBelow,
  insertText,
  needsUpload,
  relationsInFrontmatter,
  type InsertKind,
} from "./insertMenu";
import { blockIndexAt, hiddenAnchors, planBlockMove, planKeyboardMove, unitRange } from "./pageBlocks";
import type { SaveAttachment } from "./paste";
import { activeLineChecker, focusMoved, viewModeChanged } from "./reveal";
import { isReading } from "./viewMode";

/** What the host lends the page editor. */
export interface PageHost {
  /** The host's attachment save (the same one image paste uses). */
  saveAttachment?: SaveAttachment;
  /** Pick a file. Defaults to a hidden `<input type=file>`; tests inject one. */
  pickFile?: (kind: "image" | "file") => Promise<File | null>;
}

export const pageHost = Facet.define<PageHost, PageHost>({
  combine: (values) => values[0] ?? {},
});

/** Below this editor width the page editor is the phone one: no hover gutter. */
export const PHONE_MAX_WIDTH = 700;

/** The keyboard move commands (no default binding collides; see docs/STATUS.md). */
export const MOVE_BLOCK_UP_KEY = "Mod-Shift-Alt-ArrowUp";
export const MOVE_BLOCK_DOWN_KEY = "Mod-Shift-Alt-ArrowDown";

function defaultPick(kind: "image" | "file"): Promise<File | null> {
  return new Promise((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    if (kind === "image") input.accept = "image/*";
    input.style.display = "none";
    input.addEventListener("change", () => {
      resolve(input.files?.[0] ?? null);
      input.remove();
    });
    input.addEventListener("cancel", () => {
      resolve(null);
      input.remove();
    });
    document.body.append(input);
    input.click();
  });
}

/** Upload a picked file and insert its embed / link at the caret. */
async function uploadAndInsert(view: EditorView, kind: "image" | "file", below: number | null) {
  const host = view.state.facet(pageHost);
  if (!host.saveAttachment) return;
  const file = await (host.pickFile ?? defaultPick)(kind);
  if (!file || view.state.readOnly) return;
  try {
    const src = await host.saveAttachment(new Uint8Array(await file.arrayBuffer()), fileExt(file.name));
    if (view.state.readOnly) return;
    const md = attachmentMarkdown(kind, file.name, src);
    if (below !== null && below <= view.state.doc.length) {
      const plan = insertBelow(view.state.doc.toString(), below, md);
      view.dispatch({
        changes: { from: plan.from, insert: plan.insert },
        selection: EditorSelection.cursor(plan.bodyAt + md.length),
        userEvent: "input.paste",
        scrollIntoView: true,
      });
    } else {
      view.dispatch(view.state.replaceSelection(md), { userEvent: "input.paste", scrollIntoView: true });
    }
  } catch (err) {
    console.error("attachment insert failed", err);
  }
}

/**
 * Replace [from, to) (the `/query`) with what `kind` inserts. Image and File
 * remove the trigger, then pick + upload + insert at the caret.
 */
export function applyInsert(view: EditorView, kind: InsertKind, from: number, to: number): void {
  if (view.state.readOnly) return;
  if (needsUpload(kind)) {
    view.dispatch({
      changes: { from, to, insert: "" },
      selection: EditorSelection.cursor(from),
      userEvent: "input.complete",
    });
    void uploadAndInsert(view, kind, null);
    return;
  }
  const relation = relationsInFrontmatter(view.state.doc.toString())[0] ?? null;
  const t = insertText(kind, { relation })!;
  view.dispatch({
    changes: { from, to, insert: t.insert },
    selection:
      t.selectTo !== undefined
        ? EditorSelection.range(from + t.caret, from + t.selectTo)
        : EditorSelection.cursor(from + t.caret),
    scrollIntoView: true,
    userEvent: "input.complete",
  });
}

/** Insert `kind` as a new block after the block ending at `blockEnd`. */
export function insertBlockBelow(view: EditorView, kind: InsertKind, blockEnd: number): void {
  if (view.state.readOnly) return;
  if (needsUpload(kind)) {
    void uploadAndInsert(view, kind, blockEnd);
    return;
  }
  const doc = view.state.doc.toString();
  const t = insertText(kind, { relation: relationsInFrontmatter(doc)[0] ?? null })!;
  const plan = insertBelow(doc, blockEnd, t.insert);
  view.dispatch({
    changes: { from: plan.from, insert: plan.insert },
    selection:
      t.selectTo !== undefined
        ? EditorSelection.range(plan.bodyAt + t.caret, plan.bodyAt + t.selectTo)
        : EditorSelection.cursor(plan.bodyAt + t.caret),
    scrollIntoView: true,
    userEvent: "input",
  });
  view.focus();
}

/** Move the block under the caret one step; one transaction. */
export function moveBlock(view: EditorView, dir: "up" | "down"): boolean {
  if (view.state.readOnly || isReading(view.state)) return false;
  const head = view.state.selection.main.head;
  const text = view.state.doc.toString();
  const plan = planKeyboardMove(text, head, dir);
  if (!plan) return false;
  const { blocks } = parseBlocks(text);
  const oldStart = blocks[blockIndexAt(blocks, head)].startOffset;
  view.dispatch({
    changes: plan.changes,
    selection: EditorSelection.cursor(plan.movedFrom + (head - oldStart)),
    scrollIntoView: true,
    userEvent: "move.block",
  });
  return true;
}

// ── `^id` anchors ───────────────────────────────────────────────────────────

const hideAnchor = Decoration.replace({});

function anchorDecorations(view: EditorView): DecorationSet {
  const ranges = hiddenAnchors(view.state.doc.toString(), activeLineChecker(view.state));
  return Decoration.set(ranges.map((r) => hideAnchor.range(r.from, r.to)), true);
}

/** Live preview hides each block's `^id` until the caret is on its line. */
const anchorHiding = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    constructor(view: EditorView) {
      this.decorations = anchorDecorations(view);
    }
    update(u: ViewUpdate) {
      if (u.docChanged || u.selectionSet || focusMoved(u) || viewModeChanged(u)) {
        this.decorations = anchorDecorations(u.view);
      }
    }
  },
  { decorations: (v) => v.decorations },
);

// ── Gutter handles ──────────────────────────────────────────────────────────

const GRIP_SVG =
  '<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><g fill="currentColor"><circle cx="5.5" cy="4" r="1.3"/><circle cx="10.5" cy="4" r="1.3"/><circle cx="5.5" cy="8" r="1.3"/><circle cx="10.5" cy="8" r="1.3"/><circle cx="5.5" cy="12" r="1.3"/><circle cx="10.5" cy="12" r="1.3"/></g></svg>';
const PLUS_SVG =
  '<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path d="M8 3v10M3 8h10" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" fill="none"/></svg>';

function isPhone(view: EditorView): boolean {
  const w = view.dom.clientWidth || window.innerWidth;
  return w < PHONE_MAX_WIDTH;
}

function editable(view: EditorView): boolean {
  return !view.state.readOnly && !isReading(view.state);
}

class BlockHandles {
  private readonly root: HTMLDivElement;
  private readonly plus: HTMLButtonElement;
  private readonly grip: HTMLButtonElement;
  private readonly indicator: HTMLDivElement;
  private readonly outline: HTMLDivElement;
  private sheet: HTMLDivElement | null = null;
  private cache: { doc: unknown; blocks: Block[] } | null = null;
  /** The block the handles currently belong to (a top-level block index). */
  private index: number | null = null;
  private drag: { pointerId: number; startY: number; moved: boolean; to: number | null } | null = null;
  private hideTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly view: EditorView) {
    this.root = document.createElement("div");
    this.root.className = "cm-page-handles";
    this.root.hidden = true;
    this.plus = document.createElement("button");
    this.plus.type = "button";
    this.plus.className = "cm-page-plus";
    this.plus.innerHTML = PLUS_SVG;
    this.plus.setAttribute("aria-label", "Insert block below");
    this.grip = document.createElement("button");
    this.grip.type = "button";
    this.grip.className = "cm-page-grip";
    this.grip.innerHTML = GRIP_SVG;
    this.grip.setAttribute("aria-label", "Drag to move");
    this.grip.dataset.tip = "Drag to move";
    this.root.append(this.plus, this.grip);
    this.indicator = document.createElement("div");
    this.indicator.className = "cm-page-drop";
    this.indicator.hidden = true;
    this.outline = document.createElement("div");
    this.outline.className = "cm-page-selected";
    this.outline.hidden = true;
    view.scrollDOM.append(this.outline, this.root, this.indicator);

    this.plus.addEventListener("mousedown", (e) => e.preventDefault());
    this.plus.addEventListener("click", this.onPlus);
    this.grip.addEventListener("pointerdown", this.onGripDown);
    this.root.addEventListener("mouseenter", () => this.cancelHide());
    this.root.addEventListener("mouseleave", () => this.scheduleHide());
    view.dom.addEventListener("mousemove", this.onMove);
    view.dom.addEventListener("mouseleave", this.onLeave);
  }

  private blocks(): Block[] {
    const doc = this.view.state.doc;
    if (!this.cache || this.cache.doc !== doc) this.cache = { doc, blocks: parseBlocks(doc.toString()).blocks };
    return this.cache.blocks;
  }

  update(u: ViewUpdate) {
    if (!editable(u.view)) {
      this.hide();
      this.closeSheet();
      return;
    }
    if (isPhone(u.view)) {
      // Phone: the handle belongs to the block the caret (a tap) is in.
      if (u.docChanged || u.selectionSet || focusMoved(u) || u.geometryChanged) {
        if (u.view.hasFocus || this.sheet) {
          const i = blockIndexAt(this.blocks(), u.state.selection.main.head);
          if (i >= 0) this.showFor(i, true);
          else this.hide();
        } else if (!this.sheet) {
          this.hide();
        }
      }
      return;
    }
    this.outline.hidden = true;
    if (u.docChanged && !this.drag) this.hide();
    else if (this.index !== null && (u.geometryChanged || u.viewportChanged)) this.position();
  }

  private onMove = (e: MouseEvent) => {
    if (this.drag || isPhone(this.view) || !editable(this.view)) return;
    if (this.root.contains(e.target as Node)) return;
    const content = this.view.contentDOM.getBoundingClientRect();
    if (e.clientY < content.top || e.clientY > content.bottom) return;
    const pos = this.view.posAtCoords({ x: e.clientX, y: e.clientY }, false);
    const i = blockIndexAt(this.blocks(), pos);
    if (i < 0) {
      this.scheduleHide();
      return;
    }
    this.cancelHide();
    if (i !== this.index || this.root.hidden) this.showFor(i, false);
  };

  private onLeave = (e: MouseEvent) => {
    if (this.drag) return;
    if (e.relatedTarget && this.root.contains(e.relatedTarget as Node)) return;
    this.scheduleHide();
  };

  private scheduleHide() {
    // On a phone the handle follows the caret, not the pointer: a synthetic
    // mouseleave after a tap must not take it away.
    if (this.hideTimer || this.drag || isPhone(this.view)) return;
    this.hideTimer = setTimeout(() => {
      this.hideTimer = null;
      this.hide();
    }, 250);
  }

  private cancelHide() {
    if (this.hideTimer) clearTimeout(this.hideTimer);
    this.hideTimer = null;
  }

  private hide() {
    this.cancelHide();
    this.root.hidden = true;
    this.outline.hidden = true;
    this.index = null;
  }

  private showFor(i: number, selected: boolean) {
    this.index = i;
    this.root.hidden = false;
    this.root.classList.toggle("cm-page-handles-phone", selected);
    this.position();
    this.outline.hidden = !selected;
  }

  /** Viewport y → y inside the scroller's content box (where the handles live). */
  private toLocalY(y: number): number {
    const rect = this.view.scrollDOM.getBoundingClientRect();
    return y - rect.top + this.view.scrollDOM.scrollTop;
  }

  /** The prose column's left edge, in the scroller's content box. */
  private textLeft(): number {
    const rect = this.view.scrollDOM.getBoundingClientRect();
    const line = this.view.contentDOM.querySelector(".cm-line") as HTMLElement | null;
    const pad = line ? parseFloat(getComputedStyle(line).paddingLeft) || 0 : 0;
    return this.view.contentDOM.getBoundingClientRect().left - rect.left + this.view.scrollDOM.scrollLeft + pad;
  }

  private blockBox(i: number): { top: number; bottom: number; firstLineHeight: number } | null {
    const blocks = this.blocks();
    const b = blocks[i];
    if (!b) return null;
    const first = this.view.lineBlockAt(b.startOffset);
    const last = this.view.lineBlockAt(b.endOffset);
    const top = this.toLocalY(this.view.documentTop + first.top);
    const bottom = this.toLocalY(this.view.documentTop + last.bottom);
    // Centre on the first line of text, not on a tall widget or wrapped paragraph.
    const coords = this.view.coordsAtPos(b.startOffset, 1);
    const firstLineHeight = coords && coords.bottom > coords.top ? Math.min(coords.bottom - coords.top, first.height) : Math.min(first.height, 28);
    return { top, bottom, firstLineHeight };
  }

  /**
   * Place the handles (and the phone outline) next to the current block. Goes
   * through `requestMeasure`: an update may not read layout, and the handles
   * move on updates (a remote edit above, a reflow).
   */
  private position() {
    this.view.requestMeasure({
      key: this,
      read: () => {
        if (this.index === null) return null;
        const box = this.blockBox(this.index);
        if (!box) return null;
        const left = this.textLeft();
        const contentLeft = this.view.contentDOM.offsetLeft;
        return { box, left, width: Math.max(0, this.view.contentDOM.clientWidth - 2 * (left - contentLeft)) };
      },
      write: (m) => {
        if (!m) {
          this.hide();
          return;
        }
        const { box, left, width } = m;
        const phone = this.root.classList.contains("cm-page-handles-phone");
        const w = phone ? 36 : 52;
        this.root.style.left = `${Math.max(2, left - w - 6)}px`;
        const h = phone ? 76 : 24;
        this.root.style.top = `${phone ? box.top : box.top + Math.max(0, (box.firstLineHeight - h) / 2)}px`;
        this.outline.style.top = `${box.top - 4}px`;
        this.outline.style.height = `${box.bottom - box.top + 8}px`;
        this.outline.style.left = `${left - 8}px`;
        this.outline.style.width = `${width + 16}px`;
      },
    });
  }

  private onPlus = (e: MouseEvent) => {
    e.preventDefault();
    if (this.index === null || !editable(this.view)) return;
    const b = this.blocks()[this.index];
    if (!b) return;
    const [, last] = unitRange(this.blocks(), this.index);
    const end = b.kind === "heading" ? b.endOffset : this.blocks()[last].endOffset;
    if (isPhone(this.view)) {
      this.openSheet(end);
      return;
    }
    // Desktop: a new line below with "/" and the insert menu open on it.
    const plan = insertBelow(this.view.state.doc.toString(), end, "/");
    this.view.dispatch({
      changes: { from: plan.from, insert: plan.insert },
      selection: EditorSelection.cursor(plan.bodyAt + 1),
      scrollIntoView: true,
      userEvent: "input.type",
    });
    this.view.focus();
    this.hide();
    startCompletion(this.view);
  };

  private onGripDown = (e: PointerEvent) => {
    if (this.index === null || !editable(this.view) || e.button > 0) return;
    e.preventDefault();
    this.grip.setPointerCapture?.(e.pointerId);
    this.drag = { pointerId: e.pointerId, startY: e.clientY, moved: false, to: null };
    this.grip.addEventListener("pointermove", this.onGripMove);
    this.grip.addEventListener("pointerup", this.onGripUp);
    this.grip.addEventListener("pointercancel", this.onGripCancel);
    window.addEventListener("keydown", this.onDragKey, true);
  };

  /** The boundary (insert-before index) nearest viewport `y`, outside the dragged unit. */
  private boundaryAt(y: number): number | null {
    if (this.index === null) return null;
    const blocks = this.blocks();
    const [i, j] = unitRange(blocks, this.index);
    const localY = this.toLocalY(y);
    let k = blocks.length;
    for (let n = 0; n < blocks.length; n++) {
      const box = this.blockBox(n);
      if (!box) continue;
      if (localY < (box.top + box.bottom) / 2) {
        k = n;
        break;
      }
    }
    if (k >= i && k <= j + 1) return null;
    return k;
  }

  private onGripMove = (e: PointerEvent) => {
    if (!this.drag || e.pointerId !== this.drag.pointerId) return;
    if (!this.drag.moved && Math.abs(e.clientY - this.drag.startY) < 4) return;
    this.drag.moved = true;
    this.root.classList.add("cm-page-dragging");
    const to = this.boundaryAt(e.clientY);
    this.drag.to = to;
    if (to === null) {
      this.indicator.hidden = true;
      return;
    }
    const blocks = this.blocks();
    const y = to < blocks.length ? this.blockBox(to)!.top - 4 : this.blockBox(blocks.length - 1)!.bottom + 4;
    this.indicator.hidden = false;
    this.indicator.style.top = `${y - 1}px`;
    this.indicator.style.left = `${this.textLeft()}px`;
    this.indicator.style.width = `${Math.max(40, this.view.contentDOM.clientWidth - 2 * (this.textLeft() - this.view.contentDOM.offsetLeft))}px`;
    // Keep the drop target in view while dragging near an edge.
    const rect = this.view.scrollDOM.getBoundingClientRect();
    if (e.clientY < rect.top + 40) this.view.scrollDOM.scrollTop -= 12;
    else if (e.clientY > rect.bottom - 40) this.view.scrollDOM.scrollTop += 12;
  };

  private endDrag() {
    this.grip.removeEventListener("pointermove", this.onGripMove);
    this.grip.removeEventListener("pointerup", this.onGripUp);
    this.grip.removeEventListener("pointercancel", this.onGripCancel);
    window.removeEventListener("keydown", this.onDragKey, true);
    this.root.classList.remove("cm-page-dragging");
    this.indicator.hidden = true;
    this.drag = null;
  }

  private onDragKey = (e: KeyboardEvent) => {
    if (e.key !== "Escape") return;
    e.preventDefault();
    e.stopPropagation();
    this.endDrag();
  };

  private onGripCancel = () => this.endDrag();

  private onGripUp = (e: PointerEvent) => {
    const drag = this.drag;
    if (!drag || e.pointerId !== drag.pointerId) return;
    const from = this.index;
    this.endDrag();
    if (from === null) return;
    if (!drag.moved) {
      // A click (or tap) selects the whole block, ready to cut, copy or retype.
      const blocks = this.blocks();
      const [, last] = unitRange(blocks, from);
      this.view.dispatch({
        selection: EditorSelection.range(blocks[from].startOffset, blocks[last].endOffset),
        userEvent: "select",
      });
      this.view.focus();
      return;
    }
    if (drag.to === null) return;
    const plan = planBlockMove(this.view.state.doc.toString(), from, drag.to);
    if (!plan) return;
    this.view.dispatch({
      changes: plan.changes,
      selection: EditorSelection.cursor(plan.movedFrom),
      userEvent: "move.block",
      scrollIntoView: true,
    });
    this.hide();
  };

  // ── phone sheet ──

  private openSheet(blockEnd: number) {
    this.closeSheet();
    const sheet = document.createElement("div");
    sheet.className = "cm-page-sheet";
    sheet.setAttribute("role", "dialog");
    sheet.setAttribute("aria-label", "Insert below");
    const grabber = document.createElement("span");
    grabber.className = "cm-page-sheet-grabber";
    grabber.setAttribute("aria-hidden", "true");
    const head = document.createElement("div");
    head.className = "cm-page-sheet-head";
    const title = document.createElement("strong");
    title.textContent = "Insert below";
    const hint = document.createElement("span");
    hint.className = "cm-page-sheet-hint";
    hint.textContent = "or type /";
    head.append(title, hint);
    const grid = document.createElement("div");
    grid.className = "cm-page-sheet-grid";
    for (const item of INSERT_ITEMS) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = `cm-page-sheet-item cm-insert-icon-${item.kind}`;
      b.textContent = item.kind === "related" ? "Related" : item.label;
      b.addEventListener("mousedown", (ev) => ev.preventDefault());
      b.addEventListener("click", () => {
        this.closeSheet();
        insertBlockBelow(this.view, item.kind, blockEnd);
      });
      grid.append(b);
    }
    sheet.append(grabber, head, grid);
    const scrim = document.createElement("div");
    scrim.className = "cm-page-sheet-scrim";
    scrim.addEventListener("click", () => this.closeSheet());
    const wrap = document.createElement("div");
    wrap.className = "cm-page-sheet-wrap";
    wrap.append(scrim, sheet);
    wrap.addEventListener("keydown", (ev) => {
      if (ev.key === "Escape") this.closeSheet();
    });
    this.view.dom.append(wrap);
    this.sheet = wrap;
    (grid.firstElementChild as HTMLElement | null)?.focus();
  }

  private closeSheet() {
    this.sheet?.remove();
    this.sheet = null;
  }

  destroy() {
    this.cancelHide();
    if (this.drag) this.endDrag();
    this.closeSheet();
    this.view.dom.removeEventListener("mousemove", this.onMove);
    this.view.dom.removeEventListener("mouseleave", this.onLeave);
    this.root.remove();
    this.indicator.remove();
    this.outline.remove();
  }
}

const blockHandles = ViewPlugin.fromClass(BlockHandles);

/** The keyboard alternative to dragging: move the caret's block (a heading: its section) up / down. */
export const blockMoveKeymap: Extension = Prec.high(
  keymap.of([
    { key: MOVE_BLOCK_UP_KEY, run: (v) => moveBlock(v, "up"), preventDefault: true },
    { key: MOVE_BLOCK_DOWN_KEY, run: (v) => moveBlock(v, "down"), preventDefault: true },
  ]),
);

/** The live-preview half: hidden anchors + gutter handles. */
export const pageEditorPresentation: Extension = [anchorHiding, blockHandles];
