// The dock panel for suggestion review. Its source is the Ask panel: every
// edit Claude proposes for the open note lands here as a pending suggestion,
// and a decision here goes through the Ask store's accept/reject (accept is
// one ordinary editor transaction, see `lib/ask/apply.ts`).
//
// With no Ask proposals for the open note, the device-local
// `noam.flags.suggestionsV0` flag still shows the in-memory demo queue, and
// otherwise the empty state says where suggestions come from.

import { useMemo, useState } from "react";
import type { PanelBodyProps } from "../../layout/panelRegistry";
import { useAskStore } from "../../lib/ask/store";
import { DEMO_DIGEST, demoSuggestions } from "../../lib/review/demoSource";
import { suggestionsV0Enabled } from "../../lib/review/flag";
import type { ReviewAuthor, Suggestion } from "../../lib/review/model";
import { useStore } from "../../store";
import { ReviewSurface } from "./ReviewSurface";

export const ASK_HINT = "Edits Claude suggests from the Ask panel show up here.";
const DEMO_DOC_ID = "demo-note";
const NONE: Suggestion[] = [];
const noop = () => {};

/** The open note's Ask proposals, in a stable array while nothing changes. */
export function useAskSuggestions(docId: string | null): Suggestion[] {
  const proposals = useAskStore((s) => s.proposals);
  return useMemo(() => {
    if (!docId) return NONE;
    const mine = proposals.filter((p) => p.docId === docId);
    return mine.length ? mine : NONE;
  }, [proposals, docId]);
}

export function ReviewPanel(_props: PanelBodyProps) {
  const [demo] = useState(suggestionsV0Enabled);
  const docId = useStore((s) => s.openNote?.id ?? null);
  const askSuggestions = useAskSuggestions(docId);
  const live = askSuggestions.length > 0;
  const demoList = useMemo(() => (demo ? demoSuggestions(DEMO_DOC_ID) : NONE), [demo]);
  const suggestions = live ? askSuggestions : demoList;
  const user = useStore((s) => s.session?.user ?? null);
  const me = useMemo<ReviewAuthor>(
    () => ({
      participantId: user?.id ?? "local-user",
      displayName: user?.name || "You",
      color: "",
      kind: "human",
    }),
    [user],
  );
  const accept = useAskStore((s) => s.accept);
  const reject = useAskStore((s) => s.reject);
  const reveal = useAskStore((s) => s.reveal);
  const reviewRequest = useAskStore((s) => s.reviewRequest);
  const acceptFailure = useAskStore((s) => s.acceptFailure);
  const clearNotice = useAskStore((s) => s.clearNotice);
  const surface = (
    <ReviewSurface
      suggestions={suggestions}
      me={me}
      docId={live ? (docId ?? undefined) : DEMO_DOC_ID}
      digest={!live && demo ? DEMO_DIGEST : undefined}
      emptyHint={!live && demo ? undefined : ASK_HINT}
      onDecision={live ? (id, how) => (how === "accept" ? void accept(id) : reject(id)) : noop}
      onReveal={live ? (id) => void reveal(id) : noop}
      onResolveConflict={noop}
      selectRequest={live ? reviewRequest : null}
    />
  );
  if (!acceptFailure) return surface;
  return (
    <div className="review-panel-stack">
      <p className="review-accept-failure" role="alert">
        <span>{acceptFailure}</span>
        <button type="button" className="review-btn review-btn--ghost" onClick={clearNotice}>
          Dismiss
        </button>
      </p>
      {surface}
    </div>
  );
}
