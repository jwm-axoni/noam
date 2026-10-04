// Pending Ask-panel proposals drawn inside the note: the text a proposal would
// remove is struck through, the text it would add is shown in green after it,
// and a small Accept / Reject / Review pill sits at the end.
//
// Decoration only. Nothing here edits the document: the pill's buttons call
// the handlers the Editor passes in, and those go through the Ask store's
// accept/reject, which is the single place an accepted proposal becomes an
// editor transaction. Positions are re-derived from each proposal's anchor
// text on every document change (`locateProposal`), so a proposal follows its
// text while teammates type, and disappears from the page when that text is
// gone instead of pointing at the wrong place.
//
// Proposal strings come from a model and are UNTRUSTED: they only ever reach
// the DOM through `textContent`.

import { StateEffect, StateField, type Extension, type Range } from "@codemirror/state";
import { Decoration, EditorView, WidgetType, type DecorationSet } from "@codemirror/view";
import { locateProposal, type AskProposal } from "../ask/proposals";

export interface AiSuggestionHandlers {
  accept: (id: string) => void;
  reject: (id: string) => void;
  review: (id: string) => void;
}

export const setAiProposals = StateEffect.define<AskProposal[]>();

class InsertedText extends WidgetType {
  constructor(readonly id: string, readonly text: string) {
    super();
  }
  eq(other: InsertedText) {
    return other.id === this.id && other.text === this.text;
  }
  toDOM() {
    const el = document.createElement("span");
    el.className = "cm-ai-ins";
    el.dataset.proposalId = this.id;
    const sr = document.createElement("span");
    sr.className = "cm-ai-sr";
    sr.textContent = "Suggested addition: ";
    el.append(sr, document.createTextNode(this.text));
    return el;
  }
  ignoreEvent() {
    return false;
  }
}

function pillButton(label: string, glyph: string, onClick: () => void): HTMLButtonElement {
  const b = document.createElement("button");
  b.type = "button";
  b.className = "cm-ai-pill-btn";
  b.setAttribute("aria-label", label);
  b.title = label;
  b.textContent = glyph;
  // Keep the editor's selection where it is: the click is about the pill.
  b.addEventListener("mousedown", (e) => e.preventDefault());
  b.addEventListener("click", (e) => {
    e.preventDefault();
    e.stopPropagation();
    onClick();
  });
  return b;
}

class ProposalPill extends WidgetType {
  constructor(readonly proposal: AskProposal, readonly handlers: AiSuggestionHandlers, readonly editable: boolean) {
    super();
  }
  eq(other: ProposalPill) {
    return other.proposal.id === this.proposal.id && other.editable === this.editable;
  }
  toDOM() {
    const el = document.createElement("span");
    el.className = "cm-ai-pill";
    el.setAttribute("role", "group");
    el.setAttribute("aria-label", `Suggestion from ${this.proposal.author.displayName}: ${this.proposal.title}`);
    const who = document.createElement("span");
    who.className = "cm-ai-pill-who";
    who.textContent = this.proposal.author.displayName;
    el.append(who);
    const id = this.proposal.id;
    if (this.editable) {
      el.append(
        pillButton("Accept suggestion", "✓", () => this.handlers.accept(id)),
        pillButton("Reject suggestion", "✕", () => this.handlers.reject(id)),
      );
    }
    el.append(pillButton("Open in Review", "↗", () => this.handlers.review(id)));
    return el;
  }
  ignoreEvent() {
    return true;
  }
}

const deleted = Decoration.mark({ class: "cm-ai-del" });

function build(state: { doc: { toString(): string }; readOnly: boolean }, list: AskProposal[], handlers: AiSuggestionHandlers): DecorationSet {
  if (list.length === 0) return Decoration.none;
  const doc = state.doc.toString();
  const ranges: Range<Decoration>[] = [];
  const taken: { from: number; to: number }[] = [];
  for (const p of list) {
    const at = locateProposal(doc, p);
    if (!at) continue;
    // Two proposals over the same text would draw on top of each other; the
    // first one wins on the page and the other stays reachable from Review.
    if (taken.some((t) => at.from < t.to && at.to > t.from) || taken.some((t) => at.from === at.to && t.from === at.from)) continue;
    taken.push(at);
    if (at.to > at.from) ranges.push(deleted.range(at.from, at.to));
    if (p.after) ranges.push(Decoration.widget({ widget: new InsertedText(p.id, p.after), side: 1 }).range(at.to));
    ranges.push(Decoration.widget({ widget: new ProposalPill(p, handlers, !state.readOnly), side: 2 }).range(at.to));
  }
  return Decoration.set(ranges, true);
}

export function aiSuggestions(handlers: AiSuggestionHandlers): Extension {
  const field = StateField.define<{ list: AskProposal[]; decorations: DecorationSet }>({
    create: () => ({ list: [], decorations: Decoration.none }),
    update(value, tr) {
      let list = value.list;
      let dirty = tr.docChanged || tr.startState.readOnly !== tr.state.readOnly;
      for (const e of tr.effects) {
        if (e.is(setAiProposals)) {
          list = e.value;
          dirty = true;
        }
      }
      if (!dirty) return value;
      return { list, decorations: build(tr.state, list, handlers) };
    },
    provide: (f) => EditorView.decorations.from(f, (v) => v.decorations),
  });
  return [field, aiSuggestionTheme];
}

/** Bring a proposal's text into view and put the caret at its end. */
export function revealProposalIn(view: EditorView, p: AskProposal): boolean {
  const at = locateProposal(view.state.doc.toString(), p);
  if (!at) return false;
  view.dispatch({ selection: { anchor: at.to }, effects: EditorView.scrollIntoView(at.to, { y: "center" }) });
  view.focus();
  return true;
}

const aiSuggestionTheme = EditorView.baseTheme({
  ".cm-ai-del": {
    textDecoration: "line-through",
    textDecorationColor: "var(--suggest-delete-line)",
    color: "var(--suggest-delete-fg)",
  },
  ".cm-ai-ins": {
    background: "var(--suggest-insert-bg)",
    color: "var(--suggest-insert-fg)",
    borderRadius: "2px",
    whiteSpace: "pre-wrap",
  },
  ".cm-ai-sr": {
    position: "absolute",
    width: "1px",
    height: "1px",
    overflow: "hidden",
    clip: "rect(0 0 0 0)",
    whiteSpace: "nowrap",
  },
  ".cm-ai-pill": {
    display: "inline-flex",
    alignItems: "center",
    gap: "2px",
    marginLeft: "6px",
    padding: "1px 3px",
    verticalAlign: "1px",
    borderRadius: "var(--radius-md)",
    border: "1px solid var(--border)",
    background: "var(--bg-surface)",
    boxShadow: "var(--shadow-md)",
    fontFamily: "var(--font-body)",
    fontSize: "var(--fs-xs)",
    lineHeight: "1",
  },
  ".cm-ai-pill-who": { color: "var(--text-tertiary)", padding: "0 6px 0 4px" },
  ".cm-ai-pill-btn": {
    minWidth: "22px",
    height: "22px",
    border: "0",
    borderRadius: "var(--radius-sm)",
    background: "transparent",
    color: "var(--text-secondary)",
    cursor: "pointer",
    font: "inherit",
  },
  ".cm-ai-pill-btn:hover, .cm-ai-pill-btn:focus-visible": {
    background: "var(--bg-hover)",
    color: "var(--text-primary)",
  },
});
