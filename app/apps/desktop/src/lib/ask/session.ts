// One Ask round trip: gather context, stream the answer into the panel, and
// turn any edit tool calls into pending review proposals. Every input is
// injected so the whole flow runs under vitest with a fake backend.

import type { AskBackend } from "./backend";
import { describeAskError } from "./backend";
import type { AskContext, AskMode, Turn } from "./prompt";
import { RESOLVE_ERROR_TEXT, resolveProposal, type AskProposal } from "./proposals";
import { useAskStore, type AskTurn } from "./store";
import type { AskAction, AskActionInput } from "./actions";

export interface AskDeps {
  backend: AskBackend;
  /** The note/selection/related notes to send. */
  gatherContext: (question: string) => Promise<AskContext>;
  /** The open note's doc_id and CURRENT text, read at the moment proposals land. */
  liveNote: () => { docId: string; text: string } | null;
  /** Who answers, shown on the card ("Claude Code"). Defaults to Claude. */
  label?: string;
  now?: () => number;
}

/**
 * Characters of earlier conversation resent with each question (roughly 30k
 * tokens), on top of the capped note and related-note context.
 */
export const HISTORY_CHAR_BUDGET = 120_000;

let turnSeq = 0;
let actionSeq = 0;
const actionId = () => `action-${Date.now().toString(36)}-${++actionSeq}`;
const turnId = () => `turn-${Date.now().toString(36)}-${++turnSeq}`;

let controller: AbortController | null = null;

/** Stop the request in flight, if any. */
export function stopAsking(): void {
  controller?.abort();
}

/**
 * The conversation so far as COMPLETE exchanges only: a question whose answer
 * failed or was stopped is left out with its answer, so it is never resent
 * (and answered again) glued to the next question.
 */
export function historyOf(turns: AskTurn[], budget = HISTORY_CHAR_BUDGET): Turn[] {
  const out: Turn[] = [];
  for (let i = 0; i < turns.length - 1; i++) {
    const q = turns[i];
    const a = turns[i + 1];
    if (q.role !== "user" || a.role !== "assistant" || a.status !== "done" || !q.text.trim()) continue;
    const n = (a.proposalIds?.length ?? 0) + (a.actionIds?.length ?? 0);
    const answer = a.text.trim() || (n ? `(Proposed ${n} change${n === 1 ? "" : "s"}.)` : "");
    if (!answer) continue;
    out.push({ role: "user", text: q.text }, { role: "assistant", text: answer });
    i++;
  }
  // Oldest exchanges go first, a whole pair at a time, so a long chat never
  // grows past what fits beside the note context and the answer.
  let size = out.reduce((n, t) => n + t.text.length, 0);
  while (size > budget && out.length) {
    size -= out[0].text.length + out[1].text.length;
    out.splice(0, 2);
  }
  return out;
}

export async function ask(question: string, mode: AskMode, deps: AskDeps): Promise<void> {
  const store = useAskStore.getState();
  const trimmed = question.trim();
  if (!trimmed || store.busy) return;
  const history = historyOf(store.turns);
  // The note the question is about, captured before anything awaits: proposals
  // are resolved only against THIS note, never whatever is open when they land.
  const subject = deps.liveNote()?.docId ?? null;
  store.setBusy(true);
  store.pushTurn({ id: turnId(), role: "user", text: trimmed, status: "done" });
  const answerId = turnId();
  store.pushTurn({ id: answerId, role: "assistant", text: "", status: "streaming", mode, question: trimmed, via: deps.label });
  const own = new AbortController();
  controller = own;
  // A reset (Clear chat, or another vault opening) while this request is in
  // flight bumps the generation: whatever comes back afterwards is dropped.
  const generation = useAskStore.getState().generation;
  const current = () => useAskStore.getState().generation === generation;
  const patch = (p: Partial<AskTurn>) => current() && useAskStore.getState().patchTurn(answerId, p);
  try {
    const context = await deps.gatherContext(trimmed);
    if (!current()) return;
    patch({ readCount: context.related.length + (context.note ? 1 : 0) });
    const result = await deps.backend.run(
      { mode, history, question: trimmed, context, signal: own.signal },
      (snapshot) => patch({ text: snapshot }),
    );
    if (!current()) return;
    const proposals: AskProposal[] = [];
    const dropped: string[] = [];
    // An edit_note aimed at the open note is an ordinary suggestion, reviewed
    // and applied in the live editor; every other vault action waits as its own
    // row until the person accepts it.
    const openPath = context.note?.path ?? null;
    const proposalInputs = [...result.proposals];
    const actionInputs: AskActionInput[] = [];
    for (const a of result.actions ?? []) {
      if (a.kind === "edit_note" && openPath && a.path === openPath) {
        proposalInputs.push({ title: a.title, anchor: a.anchor, replacement: a.replacement, mode: a.mode });
      } else actionInputs.push(a);
    }
    if (proposalInputs.length) {
      const live = deps.liveNote();
      for (const input of proposalInputs) {
        if (!live) {
          dropped.push(`"${input.title}" was skipped: no note is open.`);
          continue;
        }
        if (live.docId !== subject) {
          dropped.push(`"${input.title}" was skipped: it was written for a note that is no longer open.`);
          continue;
        }
        const resolved = resolveProposal(live.text, live.docId, input, deps.now?.() ?? Date.now());
        if (typeof resolved === "string") dropped.push(`"${input.title}" was skipped: ${RESOLVE_ERROR_TEXT[resolved]}.`);
        else proposals.push(resolved);
      }
    }
    if (result.rejectedCalls) dropped.push(`${result.rejectedCalls} malformed suggestion${result.rejectedCalls === 1 ? " was" : "s were"} skipped.`);
    let text = result.text;
    if (result.stopReason === "refusal") text = text || "Claude declined to answer this one.";
    else if (!text && proposals.length === 0 && actionInputs.length === 0) text = "No answer came back.";
    if (result.stopReason === "max_tokens") text += "\n\n(The answer was cut off.)";
    const actions: AskAction[] = actionInputs.map((a) => ({ ...a, id: actionId(), state: "pending" }));
    useAskStore.getState().addProposals(proposals);
    useAskStore.getState().addActions(actions);
    patch({ text, status: "done", proposalIds: proposals.map((p) => p.id), actionIds: actions.map((a) => a.id), dropped, lookups: result.lookups });
    if (useAskStore.getState().autoApply) await useAskStore.getState().acceptAll([...proposals.map((p) => p.id), ...actions.map((a) => a.id)]);
  } catch (err) {
    patch({ text: describeAskError(err), status: "error" });
  } finally {
    if (controller === own) controller = null;
    if (current()) useAskStore.getState().setBusy(false);
  }
}
