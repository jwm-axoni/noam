// Ask-panel state: the conversation and the proposals it produced.
//
// Proposals live here, OUTSIDE the note. Nothing in this store writes the
// note; an accept asks the injected `applier` to turn one proposal into one
// ordinary editor transaction (see `apply.ts`), which is how it reaches Yjs,
// the `.md` file and teammates like any keystroke. A rejected or stale
// proposal simply never leaves this store.
//
// Device-local and in-memory on purpose: a conversation with a model is not
// vault content, so it is neither synced nor written to disk.

import { create } from "zustand";
import type { AskMode } from "./prompt";
import type { AskProposal } from "./proposals";
import type { AskAction } from "./actions";

export type TurnStatus = "streaming" | "done" | "error";

export interface AskTurn {
  id: string;
  role: "user" | "assistant";
  text: string;
  status: TurnStatus;
  /** Assistant turns: the mode the question was asked in. */
  mode?: AskMode;
  /** Assistant turns: how many vault notes went in as context. */
  readCount?: number;
  /** Assistant turns: vault actions this answer proposed, by id. */
  actionIds?: string[];
  /** Assistant turns: proposals this answer produced, by id. */
  proposalIds?: string[];
  /** Assistant turns: why some proposals were dropped, one line each. */
  dropped?: string[];
  /** The question this answer is for, so Retry can ask it again. */
  question?: string;
  /** Assistant turns: what it looked up in the vault, one line each. */
  lookups?: string[];
  /** Assistant turns: who answered ("Claude Code", "Codex"), for the card. */
  via?: string;
}

export type ApplyOutcome = "applied" | "stale" | "unavailable";

/** Applies an accepted proposal to the live editor. Injected (see `apply.ts`). */
export type ProposalApplier = (p: AskProposal) => ApplyOutcome;

/** Carries out an accepted vault action; resolves null or why it failed. Injected. */
export type ActionRunner = (a: AskAction) => Promise<string | null>;

/** Scrolls the editor to a proposal. Injected alongside the applier. */
export type ProposalRevealer = (p: AskProposal) => boolean;

/** Device-local: whether Ask's suggestions apply themselves as they arrive. */
export const AUTO_APPLY_STORAGE_KEY = "noam.ask.autoApply";

function loadAutoApply(): boolean {
  try {
    return localStorage.getItem(AUTO_APPLY_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

export const STALE_TEXT = "The text it targets changed, so it was not applied.";
export const UNAVAILABLE_TEXT = "Open the note it belongs to (and make sure it is editable) to accept it.";

interface AskStore {
  turns: AskTurn[];
  proposals: AskProposal[];
  actions: AskAction[];
  /** Ids of actions being applied right now, so a double click can't run one twice. */
  applying: string[];
  actionRunner: ActionRunner;
  mode: AskMode;
  busy: boolean;
  /** The composer's text. */
  draft: string;
  /** Bumped when something outside the panel wants the composer focused. */
  focusTick: number;
  applier: ProposalApplier;
  revealer: ProposalRevealer;
  /** A line for the panel when the last accept could not go through. */
  notice: string | null;
  /**
   * Why the last accept did NOT change the note. Review shows it as an alert,
   * because its own surface has already settled and announced the card as
   * accepted by the time the outcome is known.
   */
  acceptFailure: string | null;
  /** Bumped by `reset`, so an answer still in flight from before is dropped. */
  generation: number;
  /** The proposal Review should make active ("Open in Review" on one pill). */
  reviewRequest: { id: string; tick: number } | null;
  /**
   * Accept every suggestion the moment it arrives. Off by default and per
   * device. An accept is still an ordinary editor transaction, so it stays
   * undoable and reaches teammates exactly like typing.
   */
  autoApply: boolean;

  setMode: (mode: AskMode) => void;
  setDraft: (draft: string) => void;
  requestFocus: () => void;
  requestReview: (id: string) => void;
  /** The live editor binds both; passing null unbinds. */
  bindEditor: (binding: { applier: ProposalApplier; revealer: ProposalRevealer } | null) => void;
  reveal: (id: string) => boolean;
  pushTurn: (turn: AskTurn) => void;
  patchTurn: (id: string, patch: Partial<AskTurn>) => void;
  setBusy: (busy: boolean) => void;
  addProposals: (proposals: AskProposal[]) => void;
  addActions: (actions: AskAction[]) => void;
  setActionRunner: (runner: ActionRunner) => void;
  acceptAction: (id: string) => Promise<void>;
  rejectAction: (id: string) => void;
  accept: (id: string) => ApplyOutcome | null;
  reject: (id: string) => void;
  /** Accept these in order (suggestions or vault actions); the ones that can't
   *  apply say why, as one accept does. */
  acceptAll: (ids: readonly string[]) => Promise<void>;
  rejectAll: (ids: readonly string[]) => void;
  setAutoApply: (on: boolean) => void;
  clearNotice: () => void;
  reset: () => void;
  /** Another vault opened: reset AND drop the unsent draft, which may quote the old vault. */
  resetForVault: () => void;
}

const unavailable: ProposalApplier = () => "unavailable";
const noReveal: ProposalRevealer = () => false;

export const useAskStore = create<AskStore>((set, get) => ({
  turns: [],
  proposals: [],
  actions: [],
  applying: [],
  actionRunner: async () => "Workspace actions aren't available here.",
  mode: "ask",
  busy: false,
  draft: "",
  focusTick: 0,
  applier: unavailable,
  revealer: noReveal,
  notice: null,
  acceptFailure: null,
  generation: 0,
  reviewRequest: null,
  autoApply: loadAutoApply(),

  setMode: (mode) => set({ mode }),
  setDraft: (draft) => set({ draft }),
  requestFocus: () => set((s) => ({ focusTick: s.focusTick + 1 })),
  requestReview: (id) => set((s) => ({ reviewRequest: { id, tick: (s.reviewRequest?.tick ?? 0) + 1 } })),
  bindEditor: (binding) =>
    set(binding ? { applier: binding.applier, revealer: binding.revealer } : { applier: unavailable, revealer: noReveal }),
  reveal: (id) => {
    const p = get().proposals.find((x) => x.id === id);
    return p ? get().revealer(p) : false;
  },
  pushTurn: (turn) => set((s) => ({ turns: [...s.turns, turn] })),
  patchTurn: (id, patch) =>
    set((s) => ({ turns: s.turns.map((t) => (t.id === id ? { ...t, ...patch } : t)) })),
  setBusy: (busy) => set({ busy }),
  addProposals: (proposals) => set((s) => ({ proposals: [...s.proposals, ...proposals] })),
  addActions: (actions) => set((s) => ({ actions: [...s.actions, ...actions] })),
  setActionRunner: (actionRunner) => set({ actionRunner }),
  acceptAction: async (id) => {
    const a = get().actions.find((x) => x.id === id);
    if (!a || a.state !== "pending" || get().applying.includes(id)) return;
    const generation = get().generation;
    set((s) => ({ applying: [...s.applying, id] }));
    const error = await get().actionRunner(a);
    set((s) => ({ applying: s.applying.filter((x) => x !== id) }));
    // A reset while it ran (Clear chat, another vault) dropped this action.
    if (get().generation !== generation) return;
    set((s) => ({
      actions: s.actions.map((x) => (x.id !== id ? x : error ? { ...x, error } : { ...x, state: "accepted", error: undefined })),
    }));
  },
  rejectAction: (id) =>
    set((s) => ({ actions: s.actions.map((x) => (x.id === id && x.state === "pending" ? { ...x, state: "rejected" } : x)) })),

  accept: (id) => {
    const p = get().proposals.find((x) => x.id === id);
    if (!p || p.state !== "pending") return null;
    const outcome = get().applier(p);
    if (outcome === "unavailable") {
      // A fresh array so a surface that optimistically marked it decided
      // (the review reducer does) reloads and shows it pending again.
      set((s) => ({ notice: UNAVAILABLE_TEXT, acceptFailure: `Not applied. ${UNAVAILABLE_TEXT}`, proposals: [...s.proposals] }));
      return outcome;
    }
    // Accepted inserts after one anchor must keep their reviewed order: a
    // sibling still pending after the same anchor now follows the text just
    // inserted, so it lands after it instead of in front of it.
    const follow = (x: AskProposal): AskProposal =>
      outcome === "applied" && p.mode === "insert_after" && x.id !== id && x.state === "pending" &&
      x.docId === p.docId && x.mode === "insert_after" && x.anchor === p.anchor && (x.anchor !== "" || x.from === p.from)
        ? { ...x, anchor: p.anchor + p.after }
        : x;
    set((s) => ({
      notice: outcome === "stale" ? STALE_TEXT : null,
      acceptFailure: outcome === "stale" ? `Not applied. ${STALE_TEXT}` : null,
      proposals: s.proposals.map((x) =>
        x.id !== id
          ? follow(x)
          : outcome === "applied"
            ? { ...x, state: "accepted" }
            : { ...x, state: "rejected", staleReason: STALE_TEXT },
      ),
    }));
    return outcome;
  },

  reject: (id) =>
    set((s) => ({
      proposals: s.proposals.map((x) => (x.id === id && x.state === "pending" ? { ...x, state: "rejected" } : x)),
    })),

  acceptAll: async (ids) => {
    // One at a time, in the order they were proposed: an insert's siblings
    // keep following it, a folder exists before the note created inside it,
    // and whatever can't apply is reported rather than silently skipped.
    for (const id of ids) {
      if (get().actions.some((a) => a.id === id)) await get().acceptAction(id);
      else get().accept(id);
    }
  },
  rejectAll: (ids) => {
    for (const id of ids) {
      get().reject(id);
      get().rejectAction(id);
    }
  },
  setAutoApply: (on) => {
    try {
      localStorage.setItem(AUTO_APPLY_STORAGE_KEY, on ? "1" : "0");
    } catch {
      // A private window: the switch still holds for this session.
    }
    set({ autoApply: on });
  },

  clearNotice: () => set({ notice: null, acceptFailure: null }),
  reset: () =>
    set((s) => ({ turns: [], proposals: [], actions: [], applying: [], busy: false, notice: null, acceptFailure: null, reviewRequest: null, generation: s.generation + 1 })),
  resetForVault: () => {
    get().reset();
    set({ draft: "" });
  },
}));

/** Pending proposals for one note, in the order they were made. */
export function pendingFor(proposals: AskProposal[], docId: string | null): AskProposal[] {
  if (!docId) return [];
  return proposals.filter((p) => p.docId === docId && p.state === "pending");
}
