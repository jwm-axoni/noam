// The Ask conversations, one per (vault, page), shared by every Ask surface
// on a note: the rail's Ask panel and the floating "Ask about this page"
// card. Both read and write the same thread, so "Open in panel" continues the
// conversation the card started instead of starting a second one. Pure, so
// the rules are testable without a DOM; `useAskThreads` (AskShared.tsx) holds
// it in React state for the whole signed-in app.

import type { AskTurn } from "./askModel";
import { landStream } from "./askStreamModel";

/** Every conversation, by {@link threadKey}. */
export type AskThreads = Readonly<Record<string, readonly AskTurn[]>>;

/** One conversation per page, and one for the vault with no page open. */
export function threadKey(vaultId: string, docId: string | null): string {
  return `${vaultId}:${docId ?? ""}`;
}

export type AskThreadAction =
  /** A question goes out: appended to its thread as `asking`. */
  | { type: "start"; key: string; turn: AskTurn }
  /** An answer, a failure or an Apply lands on one turn. A turn no longer in its thread (cleared since) is ignored. */
  | { type: "patch"; key: string; id: number; patch: Partial<AskTurn> }
  /** A streamed answer's event: lands only while its turn is still being answered (askStreamModel.ts landStream). */
  | { type: "stream"; key: string; id: number; patch: Partial<AskTurn> }
  /** Start over: the thread is emptied, and anything still in flight for it lands nowhere. */
  | { type: "clear"; key: string };

export function askThreadsReducer(state: AskThreads, action: AskThreadAction): AskThreads {
  switch (action.type) {
    case "start":
      return { ...state, [action.key]: [...(state[action.key] ?? []), action.turn] };
    case "patch": {
      const thread = state[action.key];
      if (!thread || !thread.some((t) => t.id === action.id)) return state;
      return { ...state, [action.key]: thread.map((t) => (t.id === action.id ? { ...t, ...action.patch } : t)) };
    }
    case "stream": {
      const thread = state[action.key];
      const turn = thread?.find((t) => t.id === action.id);
      if (!thread || !turn) return state;
      const next = landStream(turn, action.patch);
      if (next === turn) return state;
      return { ...state, [action.key]: thread.map((t) => (t.id === action.id ? next : t)) };
    }
    case "clear": {
      if (!(action.key in state)) return state;
      const next = { ...state };
      delete next[action.key];
      return next;
    }
  }
}

/** Is a question in flight in this thread? Only one at a time per thread. */
export function threadBusy(turns: readonly AskTurn[] | undefined): boolean {
  return !!turns?.some((t) => t.state === "asking");
}
