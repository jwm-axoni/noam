// Ask-panel edit proposals: how a model's "change this text" request becomes a
// review `Suggestion`, and how an accepted one is turned back into one minimal
// editor change.
//
// The model never sees offsets and never writes the note. It names an exact
// ANCHOR (text that occurs once in the note) and what should replace it, or
// what to insert after it. We resolve that against the note as it is right
// now. On accept we resolve it AGAIN against the live document, because
// teammates (or the user) may have typed since: positions are never trusted,
// only the anchor text is. If the anchor no longer occurs exactly once, the
// proposal is stale and is refused instead of guessed at.
//
// Everything here is pure so the whole contract runs under vitest.

import type { ReviewAuthor, Suggestion } from "../review/model";

/** The participant every Ask-panel proposal is attributed to. */
export const ASK_AGENT: ReviewAuthor = {
  participantId: "noam-ask-claude",
  displayName: "Claude",
  // Okabe-Ito bluish green, the same agent hue the review mocks use.
  color: "#009E73",
  kind: "agent",
};

export type ProposalMode = "replace" | "insert_after";

/** What the model sends through the `propose_edit` tool, after validation. */
export interface ProposalInput {
  title: string;
  anchor: string;
  replacement: string;
  mode: ProposalMode;
}

/** A review suggestion plus the anchor it was resolved from. */
export interface AskProposal extends Suggestion {
  anchor: string;
  mode: ProposalMode;
  /** Set when an accept could not be applied (the text moved on). */
  staleReason?: string;
}

export type ResolveError = "anchor_missing" | "anchor_ambiguous" | "empty_anchor" | "no_change";

export const RESOLVE_ERROR_TEXT: Record<ResolveError, string> = {
  anchor_missing: "the text it targets isn't in the note",
  anchor_ambiguous: "the text it targets appears more than once",
  empty_anchor: "it didn't say which text to change",
  no_change: "it wouldn't change anything",
};

/** Every start index of `needle` in `hay` (non-overlapping is not required). */
export function occurrences(hay: string, needle: string, limit = 2): number[] {
  const out: number[] = [];
  if (!needle) return out;
  let at = hay.indexOf(needle);
  while (at !== -1 && out.length < limit) {
    out.push(at);
    at = hay.indexOf(needle, at + 1);
  }
  return out;
}

export interface Located {
  from: number;
  to: number;
}

/** Where `anchor` sits in `doc`, if it sits there exactly once. */
export function locateAnchor(doc: string, anchor: string): Located | ResolveError {
  if (!anchor) return "empty_anchor";
  const hits = occurrences(doc, anchor);
  if (hits.length === 0) return "anchor_missing";
  if (hits.length > 1) return "anchor_ambiguous";
  return { from: hits[0], to: hits[0] + anchor.length };
}

let seq = 0;
function nextId(now: number): string {
  seq += 1;
  return `ask-${now.toString(36)}-${seq}`;
}

/** Turn one tool call into a pending review suggestion against `doc`. */
export function resolveProposal(
  doc: string,
  docId: string,
  input: ProposalInput,
  now = Date.now(),
): AskProposal | ResolveError {
  const at = locateAnchor(doc, input.anchor);
  if (typeof at === "string") return at;
  const base = {
    id: nextId(now),
    docId,
    author: ASK_AGENT,
    createdAt: now,
    title: input.title.trim() || "Suggested edit",
    state: "pending" as const,
    anchor: input.anchor,
    mode: input.mode,
  };
  if (input.mode === "insert_after") {
    if (!input.replacement) return "no_change";
    return { ...base, kind: "insert", from: at.to, to: at.to, before: "", after: input.replacement };
  }
  if (input.replacement === input.anchor) return "no_change";
  return {
    ...base,
    kind: input.replacement ? "replace" : "delete",
    from: at.from,
    to: at.to,
    before: input.anchor,
    after: input.replacement,
  };
}

/** A suggestion for inserting `text` at a caret position (the "Insert" action). */
export function caretProposal(docId: string, pos: number, text: string, now = Date.now()): AskProposal {
  return {
    id: nextId(now),
    docId,
    author: ASK_AGENT,
    kind: "insert",
    from: pos,
    to: pos,
    before: "",
    after: text,
    createdAt: now,
    title: "Insert answer",
    state: "pending",
    anchor: "",
    mode: "insert_after",
  };
}

/**
 * Where the proposal applies in `doc` NOW. The stored range wins when the text
 * there is still what was proposed against; otherwise the anchor is searched
 * for again. Null means stale.
 */
export function locateProposal(doc: string, p: AskProposal): Located | null {
  if (p.mode === "insert_after") {
    if (!p.anchor) {
      // A caret insert has no anchor to re-find; it lands where it was, clamped.
      const pos = Math.min(p.from, doc.length);
      return { from: pos, to: pos };
    }
    if (p.from >= p.anchor.length && doc.slice(p.from - p.anchor.length, p.from) === p.anchor) {
      return { from: p.from, to: p.from };
    }
    const at = locateAnchor(doc, p.anchor);
    return typeof at === "string" ? null : { from: at.to, to: at.to };
  }
  if (doc.slice(p.from, p.to) === p.before) return { from: p.from, to: p.to };
  const at = locateAnchor(doc, p.before);
  return typeof at === "string" ? null : at;
}

export interface AcceptPlan {
  from: number;
  to: number;
  insert: string;
}

/**
 * The single change an accept dispatches, or null when the proposal no longer
 * applies. The change is trimmed to the span that actually differs, so an
 * accepted rewrite touches as few CRDT characters as possible and merges with
 * a teammate typing elsewhere in the same paragraph.
 */
export function planAccept(doc: string, p: AskProposal): AcceptPlan | null {
  const at = locateProposal(doc, p);
  if (!at) return null;
  const before = doc.slice(at.from, at.to);
  const after = p.after;
  let head = 0;
  while (head < before.length && head < after.length && before[head] === after[head]) head++;
  let tail = 0;
  while (
    tail < before.length - head &&
    tail < after.length - head &&
    before[before.length - 1 - tail] === after[after.length - 1 - tail]
  ) {
    tail++;
  }
  return {
    from: at.from + head,
    to: at.to - tail,
    insert: after.slice(head, after.length - tail),
  };
}
