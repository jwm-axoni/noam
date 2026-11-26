// Inline comments in the editor (web Comments panel, picked option B): the
// yellow highlights over commented text and the small toolbar a selection
// gets ("Comment", plus Bold and Link while the note is editable, plus Ask
// when the page offers it: `web/selectionAskModel.ts`).
//
// The highlights are decorations only, never text: a comment lives on the
// server beside the note, so nothing here can reach the Markdown, the Y.Text
// or a teammate. Where each highlight goes is decided outside (LiveNote, via
// the pure `web/commentsModel.ts placeAnchor`) and pushed in with
// `setCommentRanges`; between pushes the ranges follow edits by mapping.

import { EditorState, StateEffect, StateField, type Extension } from "@codemirror/state";
import { Decoration, EditorView, showTooltip, tooltips, type DecorationSet, type Tooltip } from "@codemirror/view";
import { insertLink, toggleInline } from "./formatting";

export interface CommentRange {
  /** A thread id, or {@link DRAFT_COMMENT_ID} for the comment being written. */
  id: string;
  from: number;
  to: number;
}

/** The id the new-comment composer's highlight carries. */
export const DRAFT_COMMENT_ID = "__draft";

export const setCommentRanges = StateEffect.define<{ ranges: readonly CommentRange[]; active: string | null }>();

interface CommentsState {
  ranges: readonly CommentRange[];
  active: string | null;
  decorations: DecorationSet;
}

function build(ranges: readonly CommentRange[], active: string | null, docLength: number): DecorationSet {
  const marks = [];
  for (const r of ranges) {
    const from = Math.max(0, Math.min(r.from, docLength));
    const to = Math.max(0, Math.min(r.to, docLength));
    if (from >= to) continue;
    const isActive = r.id === active || r.id === DRAFT_COMMENT_ID;
    marks.push(
      Decoration.mark({
        class: isActive ? "cm-comment-hl cm-comment-hl-active" : "cm-comment-hl",
        attributes: { "data-thread-id": r.id },
      }).range(from, to),
    );
  }
  return Decoration.set(marks, true);
}

export const commentsField = StateField.define<CommentsState>({
  create: () => ({ ranges: [], active: null, decorations: Decoration.none }),
  update(value, tr) {
    let next = value;
    if (tr.docChanged) {
      // Follow the edit until the next push: an insert inside a highlight
      // grows it, a deleted span shrinks or drops it.
      const ranges = value.ranges
        .map((r) => ({ id: r.id, from: tr.changes.mapPos(r.from, 1), to: tr.changes.mapPos(r.to, -1) }))
        .filter((r) => r.from < r.to);
      next = { ranges, active: value.active, decorations: value.decorations.map(tr.changes) };
    }
    for (const e of tr.effects) {
      if (e.is(setCommentRanges)) {
        next = {
          ranges: e.value.ranges,
          active: e.value.active,
          decorations: build(e.value.ranges, e.value.active, tr.state.doc.length),
        };
      }
    }
    return next;
  },
  provide: (f) => EditorView.decorations.from(f, (v) => v.decorations),
});

/** Where a thread's highlight sits in the view now (it may have moved since the push). */
export function commentRange(state: EditorState, id: string): CommentRange | null {
  return state.field(commentsField, false)?.ranges.find((r) => r.id === id) ?? null;
}

export interface CommentCallbacks {
  /** "Comment" on the selection [from, to). */
  onComment: (from: number, to: number) => void;
  /** A click on a highlight (no text selected): open its thread. */
  onOpenThread: (id: string) => void;
  /**
   * "Ask" on the selection [from, to), at phone width or not. Absent: no Ask
   * button (the page's Ask is off, or not offered for this note).
   */
  onAsk?: (from: number, to: number, phone: boolean) => void;
}

/** Below this width the toolbar is the phone's "Copy | Comment" bar. */
const PHONE_QUERY = "(max-width: 700px)";

function isPhone(): boolean {
  return typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia(PHONE_QUERY).matches;
}

/** The side gutter a tooltip keeps from the window's edges at phone width (the page's own 16 px). */
export const PHONE_TOOLTIP_GUTTER = 16;

/**
 * Where tooltips may sit: the window, as CodeMirror's default, less a 16 px
 * gutter at each side at phone width, so the selection bar never runs flush
 * to the screen's edge (CodeMirror clamps a tooltip into this space).
 */
export function phoneTooltipSpace(view: EditorView): { top: number; left: number; bottom: number; right: number } {
  const doc = view.dom.ownerDocument.documentElement;
  const g = isPhone() ? PHONE_TOOLTIP_GUTTER : 0;
  return { top: 0, left: g, bottom: doc.clientHeight, right: doc.clientWidth - g };
}

const ICON_COMMENT =
  '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 5h14v10H10l-4 4v-4H5z" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/></svg>';
const ICON_SPARKLE =
  '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 4c.6 3.9 2.1 5.4 6 6-3.9.6-5.4 2.1-6 6-.6-3.9-2.1-5.4-6-6 3.9-.6 5.4-2.1 6-6z" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/></svg>';
const ICON_LINK =
  '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>';

function toolbarButton(label: string, html: string, onClick: () => void, extra = ""): HTMLButtonElement {
  const b = document.createElement("button");
  b.type = "button";
  b.className = `cm-comment-tool${extra ? ` ${extra}` : ""}`;
  b.setAttribute("aria-label", label);
  b.title = label;
  b.innerHTML = html;
  // Keep the editor's selection: a toolbar click must not move focus first.
  b.addEventListener("mousedown", (e) => e.preventDefault());
  b.addEventListener("click", (e) => {
    e.preventDefault();
    onClick();
  });
  return b;
}

function selectionToolbar(get: () => CommentCallbacks): Extension {
  const tooltipFor = (state: EditorState): Tooltip | null => {
    const sel = state.selection.main;
    if (sel.empty || state.selection.ranges.length > 1) return null;
    const { from, to } = sel;
    if (state.sliceDoc(from, to).trim().length === 0) return null;
    return {
      pos: from,
      end: to,
      // Below the selection: the highlight colours' bar (coloredHighlight.ts) sits above it.
      above: false,
      strictSide: false,
      arrow: false,
      create: (view) => {
        const dom = document.createElement("div");
        dom.className = "cm-comment-toolbar";
        dom.setAttribute("role", "toolbar");
        dom.setAttribute("aria-label", "Selection");
        const phone = isPhone();
        const editable = view.state.facet(EditorView.editable) && !view.state.readOnly;
        if (phone) {
          dom.classList.add("is-phone");
          dom.append(
            toolbarButton(
              "Copy",
              "Copy",
              () => {
                const s = view.state.selection.main;
                void navigator.clipboard?.writeText(view.state.sliceDoc(s.from, s.to)).catch(() => {});
              },
              "is-text",
            ),
          );
        } else if (editable) {
          dom.append(
            toolbarButton("Bold", "<b>B</b>", () => toggleInline("**")(view), "is-text"),
            toolbarButton("Link", ICON_LINK, () => insertLink(view)),
          );
          const sep = document.createElement("span");
          sep.className = "cm-comment-tool-sep";
          dom.append(sep);
        }
        dom.append(
          toolbarButton(
            "Comment",
            `${phone ? "" : ICON_COMMENT}<span>Comment</span>`,
            () => {
              const s = view.state.selection.main;
              get().onComment(s.from, s.to);
            },
            "is-comment",
          ),
        );
        // Ask sits after Comment (the picked B2 mockup), and only while the page offers it.
        if (get().onAsk) {
          dom.append(
            toolbarButton(
              "Ask",
              `${ICON_SPARKLE}<span>Ask</span>`,
              () => {
                const s = view.state.selection.main;
                get().onAsk?.(s.from, s.to, phone);
              },
              "is-ask",
            ),
          );
        }
        return { dom };
      },
    };
  };
  return StateField.define<Tooltip | null>({
    create: tooltipFor,
    update: (value, tr) => (tr.docChanged || tr.selection ? tooltipFor(tr.state) : value),
    provide: (f) => showTooltip.from(f),
  });
}

/**
 * The comments extension for one view. `get` is read on every event, so the
 * callbacks can change without rebuilding the editor.
 */
export function commentsExtension(get: () => CommentCallbacks): Extension {
  return [
    commentsField,
    selectionToolbar(get),
    tooltips({ tooltipSpace: phoneTooltipSpace }),
    EditorView.domEventHandlers({
      click(event, view) {
        const target = event.target instanceof Element ? event.target.closest(".cm-comment-hl") : null;
        const id = target?.getAttribute("data-thread-id");
        if (!id || id === DRAFT_COMMENT_ID || !view.state.selection.main.empty) return false;
        get().onOpenThread(id);
        return false;
      },
    }),
  ];
}
