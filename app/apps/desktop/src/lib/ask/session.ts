// One Ask round trip: gather context, stream the answer into the panel, and
// turn any edit tool calls into pending review proposals. Every input is
// injected so the whole flow runs under vitest with a fake backend.

import type { AskBackend } from "./backend";
import { describeAskError } from "./backend";
import type { AskContext, AskMode, Turn } from "./prompt";
import { RESOLVE_ERROR_TEXT, resolveProposal, type AskProposal } from "./proposals";
import { useAskStore, type AskTurn } from "./store";

export interface AskDeps {
  backend: AskBackend;
  /** The note/selection/related notes to send. */
  gatherContext: (question: string) => Promise<AskContext>;
  /** The open note's doc_id and CURRENT text, read at the moment proposals land. */
  liveNote: () => { docId: string; text: string } | null;
  now?: () => number;
}

let turnSeq = 0;
const turnId = () => `turn-${Date.now().toString(36)}-${++turnSeq}`;

let controller: AbortController | null = null;

/** Stop the request in flight, if any. */
export function stopAsking(): void {
  controller?.abort();
}

function historyOf(turns: AskTurn[]): Turn[] {
  return turns.filter((t) => t.status === "done" && t.text.trim()).map((t) => ({ role: t.role, text: t.text }));
}

export async function ask(question: string, mode: AskMode, deps: AskDeps): Promise<void> {
  const store = useAskStore.getState();
  const trimmed = question.trim();
  if (!trimmed || store.busy) return;
  const history = historyOf(store.turns);
  store.setBusy(true);
  store.pushTurn({ id: turnId(), role: "user", text: trimmed, status: "done" });
  const answerId = turnId();
  store.pushTurn({ id: answerId, role: "assistant", text: "", status: "streaming", mode, question: trimmed });
  controller = new AbortController();
  const patch = (p: Partial<AskTurn>) => useAskStore.getState().patchTurn(answerId, p);
  try {
    const context = await deps.gatherContext(trimmed);
    patch({ readCount: context.related.length + (context.note ? 1 : 0) });
    const result = await deps.backend.run(
      { mode, history, question: trimmed, context, signal: controller.signal },
      (snapshot) => patch({ text: snapshot }),
    );
    const proposals: AskProposal[] = [];
    const dropped: string[] = [];
    if (result.proposals.length) {
      const live = deps.liveNote();
      for (const input of result.proposals) {
        if (!live) {
          dropped.push(`"${input.title}" was skipped: no note is open.`);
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
    else if (!text && proposals.length === 0) text = "No answer came back.";
    if (result.stopReason === "max_tokens") text += "\n\n(The answer was cut off.)";
    useAskStore.getState().addProposals(proposals);
    patch({ text, status: "done", proposalIds: proposals.map((p) => p.id), dropped });
  } catch (err) {
    patch({ text: describeAskError(err), status: "error" });
  } finally {
    controller = null;
    useAskStore.getState().setBusy(false);
  }
}
