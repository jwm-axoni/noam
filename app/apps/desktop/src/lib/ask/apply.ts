// The one place an accepted Ask proposal touches the note: a single minimal
// change dispatched on the live CodeMirror view, exactly like typing. From
// there y-codemirror turns it into Y.Text ops (so it merges with teammates and
// lands in Yjs undo), and the bridge egests it to the `.md` file.
//
// Only the Editor imports this (it is CodeMirror-bound), and it binds the
// result into the Ask store for as long as its view lives.

import type { EditorView } from "@codemirror/view";
import { revealProposalIn } from "../editor/aiSuggestions";
import { planAccept, type AskProposal } from "./proposals";
import type { ApplyOutcome, ProposalApplier, ProposalRevealer } from "./store";

/** userEvent tag on accepted proposals, so history/analytics can tell them apart. */
export const ACCEPT_USER_EVENT = "input.ai.accept";

export function applyProposalTo(view: EditorView, docId: string, p: AskProposal): ApplyOutcome {
  if (p.docId !== docId || view.state.readOnly) return "unavailable";
  const plan = planAccept(view.state.doc.toString(), p);
  if (!plan) return "stale";
  if (plan.from !== plan.to || plan.insert) {
    view.dispatch({
      changes: { from: plan.from, to: plan.to, insert: plan.insert },
      userEvent: ACCEPT_USER_EVENT,
      scrollIntoView: true,
    });
  }
  return "applied";
}

export function editorBinding(view: EditorView, docId: string): { applier: ProposalApplier; revealer: ProposalRevealer } {
  return {
    applier: (p) => applyProposalTo(view, docId, p),
    revealer: (p) => p.docId === docId && revealProposalIn(view, p),
  };
}
