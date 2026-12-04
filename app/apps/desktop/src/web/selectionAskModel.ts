// Ask on a selection (picked option B2: highlight text, then edit in place).
// Selecting text adds Ask to the selection toolbar; Ask opens a small box
// right under the text with quick edits and an "Ask about the selection…"
// box. An answer that proposes edits is drawn as tracked changes inside the
// page (struck-through red, underlined green) and only Keep writes it, as ONE
// editor transaction through the rail's Apply path (`AskShared.applyAskTurn`:
// `planAskEdits` plus the revision check). Below 700 px Ask opens the PR 1
// bottom sheet with the selection pinned as a quote instead.
//
// Every decision is here, pure, so it is testable without a DOM: when Ask is
// offered, which chips a note gets, the exact prompt each sends, how a reply
// becomes tracked-change ranges (or a refusal), and what Keep, Discard, Try
// again and closing the box do.

import { ChangeSet } from "@codemirror/state";
import { quoteDisplayText } from "./commentsModel";
import { ASK_MAX_QUESTION_CHARS, applyRefusal, applyRefusalText, type AskStatus, type AskSuggestion, type AskTurn, type TextOp } from "./askModel";
import { askLine, draftText, turnErrorText } from "./askStreamModel";

/** The server's cap on a selection (`ASK_MAX_QUESTION_CHARS`, `selection_too_long`). */
export const SELECTION_MAX_CHARS = ASK_MAX_QUESTION_CHARS;

export const SELECTION_ASK_PLACEHOLDER = "Ask about the selection…";

export type SelectionChipId = "clearer" | "shorter" | "grammar" | "list" | "explain" | "summarize";

export interface SelectionChip {
  id: SelectionChipId;
  label: string;
  /** An edit asks for suggested changes; an answer only explains. */
  kind: "edit" | "answer";
}

const CHIPS: Record<SelectionChipId, SelectionChip> = {
  clearer: { id: "clearer", label: "Rewrite clearer", kind: "edit" },
  shorter: { id: "shorter", label: "Make shorter", kind: "edit" },
  grammar: { id: "grammar", label: "Fix spelling and grammar", kind: "edit" },
  list: { id: "list", label: "Turn into a list", kind: "edit" },
  explain: { id: "explain", label: "Explain this", kind: "answer" },
  summarize: { id: "summarize", label: "Summarize this", kind: "answer" },
};

/**
 * The quick chips the box offers. A note you can edit gets the four quick
 * edits and Explain; a view-only note gets answers only (an edit it could
 * never keep is not offered).
 */
export function selectionChips(editable: boolean): readonly SelectionChip[] {
  return editable
    ? [CHIPS.clearer, CHIPS.shorter, CHIPS.grammar, CHIPS.list, CHIPS.explain]
    : [CHIPS.explain, CHIPS.summarize];
}

/**
 * Is Ask in the selection toolbar? Only while the server's Ask is on and
 * allowed for this org (the toolbar is unchanged otherwise). The web calls
 * it with the status alone when the toolbar is drawn: the toolbar itself
 * (`lib/editor/comments.ts`) only shows for one non-blank range, which the
 * `text` and `ranges` rule here states again for any other caller.
 */
export function selectionAskOffered(input: { status: AskStatus | null; text: string; ranges: number }): boolean {
  if (!input.status?.configured || !input.status.allowed) return false;
  return input.ranges === 1 && input.text.trim().length > 0;
}

/** A selection the server would refuse (`selection_too_long`): the box says so instead of asking. */
export function selectionTooLong(text: string): boolean {
  return text.length > SELECTION_MAX_CHARS;
}

export const SELECTION_TOO_LONG_MESSAGE = `That selection is too long to ask about. Select less text (up to ${SELECTION_MAX_CHARS.toLocaleString("en-US")} characters) and try again.`;

/** The selection as a prompt quotes it: one line, at most 160 characters. */
export function selectionExcerpt(text: string, max = 160): string {
  const one = text.replace(/\s+/g, " ").trim();
  return one.length > max ? `${one.slice(0, max - 1).trimEnd()}…` : one;
}

/**
 * The pinned quote above the phone sheet's box, and the quote a turn shows in the rail:
 * the selection read as plain text (no `**`, `[[ ]]` or `#` markers, like a comment's
 * quote), one cut line. Display only: `selection` still sends the exact text.
 */
export function quoteLabel(text: string): string {
  return selectionExcerpt(quoteDisplayText(text), 280);
}

function quotedName(pageName: string): string {
  const one = pageName.replace(/\s+/g, " ").trim().slice(0, 120);
  return one ? `the page "${one}"` : "this page";
}

/**
 * The question a chip sends. The selection itself goes separately as
 * `selection` (the server checks it is text from the note and tags it); the
 * prompt still quotes its start and names the page, because retrieval
 * searches with the question. Every edit asks for ONE edit that replaces
 * exactly the selected text, which is what makes the server return a
 * suggestion anchored on the selection and nothing else.
 */
export function selectionChipPrompt(id: SelectionChipId, pageName: string, selection: string): string {
  const page = quotedName(pageName);
  const quote = `"${selectionExcerpt(selection)}"`;
  const asEdit =
    "Suggest it as one edit that replaces exactly the selected text, keep its facts, numbers and links, and change nothing else on the page.";
  switch (id) {
    case "clearer":
      return `Rewrite the selected text from ${page} so it reads clearer: ${quote}. ${asEdit}`;
    case "shorter":
      return `Make the selected text from ${page} shorter without losing anything it says: ${quote}. ${asEdit}`;
    case "grammar":
      return `Fix the spelling and grammar of the selected text from ${page}: ${quote}. Change only what is wrong. ${asEdit}`;
    case "list":
      return `Turn the selected text from ${page} into a Markdown bulleted list ("- …"), one item per point: ${quote}. ${asEdit}`;
    case "explain":
      return `Explain the selected text from ${page} in plain words: ${quote}. Use approved pages for context and cite them as [[wikilinks]]. Don't suggest edits.`;
    case "summarize":
      return `Summarize the selected text from ${page} in one or two sentences: ${quote}. Don't suggest edits.`;
  }
}

/** What a selection ask sends, and what its bubble and the box's bar show. */
export interface SelectionRequest {
  question: string;
  /** The bubble's and the bar's text ("Rewrite clearer", or the typed question). */
  label: string;
  /** The selected text, sent as `selection` and shown as the turn's quote. */
  selection: string;
  /** Where it came from, so Try again can rebuild it around the text as it is now. */
  source?: { kind: "chip"; id: SelectionChipId; pageName: string } | { kind: "typed" };
}

export function selectionChipRequest(id: SelectionChipId, pageName: string, selection: string): SelectionRequest {
  return { question: selectionChipPrompt(id, pageName, selection), label: CHIPS[id].label, selection, source: { kind: "chip", id, pageName } };
}

/** A typed question about the selection is sent as typed. */
export function selectionTypedRequest(question: string, selection: string): SelectionRequest {
  const q = question.trim();
  return { question: q, label: q, selection, source: { kind: "typed" } };
}

/** Try again when the selected text is gone (a teammate deleted it, or the box closed). */
export const RESELECT_MESSAGE = "The text you selected is no longer on the page. Select the text again and ask.";

/**
 * Try again re-asks about the selected range AS IT IS NOW, not the text first
 * selected: a teammate's edit inside it would otherwise send a `selection`
 * the server no longer finds in the note (400 `selection_not_in_note`), and
 * every retry would fail the same way. `current` is the editor's text over
 * the range the box tracks (null once the box is closed). An empty or blank
 * range asks for a new selection instead; one now too long says so.
 */
export function retrySelectionRequest(
  request: SelectionRequest,
  current: string | null,
): { kind: "send"; request: SelectionRequest } | { kind: "reselect"; message: string } {
  if (current === null || !current.trim()) return { kind: "reselect", message: RESELECT_MESSAGE };
  if (selectionTooLong(current)) return { kind: "reselect", message: SELECTION_TOO_LONG_MESSAGE };
  if (current === request.selection) return { kind: "send", request };
  const source = request.source;
  if (source?.kind === "chip") return { kind: "send", request: selectionChipRequest(source.id, source.pageName, current) };
  return { kind: "send", request: { ...request, selection: current } };
}

/** A tracked change in the editor's CURRENT text: [from, to) struck through, `insert` drawn after it. */
export interface TrackedRange {
  from: number;
  to: number;
  insert: string;
}

/**
 * Sequential ops (each relative to the text after the previous, as
 * `planAskEdits` returns them) as ranges of the text they were planned
 * against, in order, never overlapping. These are exactly what the tracked
 * decoration draws, and exactly what Keep writes.
 */
export function trackedRanges(docLength: number, ops: readonly TextOp[]): TrackedRange[] {
  let changes = ChangeSet.empty(docLength);
  for (const op of ops) {
    changes = changes.compose(ChangeSet.of({ from: op.index, to: op.index + op.deleteLength, insert: op.insert }, changes.newLength, "\n"));
  }
  const out: TrackedRange[] = [];
  changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
    out.push({ from: fromA, to: toA, insert: inserted.sliceString(0, inserted.length, "\n") });
  });
  return out;
}

export const staleMessage = (name: string) => applyRefusalText("changed", name, "Try again");
export const stoppedMessage = (name: string) => `Stopped before ${name} finished. Nothing was changed.`;
export const READ_ONLY_MESSAGE = "You can read this page but not edit it, so no changes are offered.";

/** How an answered selection ask is shown in the box. */
export type SelectionOutcome =
  | { kind: "asking" }
  | { kind: "failed"; message: string }
  /** Stop pressed while it was written (here, the rail or the card): a quiet line, nothing to keep. */
  | { kind: "stopped"; message: string }
  /** Text in the box (no edits, or a note you can't edit). `note` is a plain line under it. */
  | { kind: "answer"; note: string | null }
  /** Tracked changes in the page, with Keep / Discard / Try again. */
  | { kind: "tracked"; ranges: TrackedRange[] }
  /** Edits that no longer fit the page: no spans are drawn, the refusal is said. */
  | { kind: "stale"; message: string }
  /** Kept or discarded (here, or from the rail or the card): the box closes. */
  | { kind: "settled"; changes: "applied" | "rejected" };

/**
 * What the box shows for `turn`, given the editor right now. Edits are drawn
 * only on a note you can edit, only while the editor's text still hashes to
 * every suggestion's revision, and only when they still plan against it (the
 * same three checks the rail's Apply makes); otherwise they are refused in
 * plain words rather than drawn on the wrong spans.
 */
export function selectionOutcome(input: {
  turn: AskTurn | undefined;
  editable: boolean;
  sameNote: boolean;
  /** sha256 of the editor's text now. */
  liveRevision: string;
  /** The editor's text length now. */
  docLength: number;
  /** `planAskEdits` of the turn's suggestions against the editor's text now. */
  ops: readonly TextOp[] | null;
  /** Who answers (the person's helper), for the box's own lines. */
  name: string;
}): SelectionOutcome {
  const t = input.turn;
  if (!t || t.state === "asking") return { kind: "asking" };
  if (t.state === "failed") return { kind: "failed", message: turnErrorText(t, input.name) || "Something went wrong. Try again." };
  if (t.state === "stopped") return { kind: "stopped", message: stoppedMessage(input.name) };
  if (t.changes === "applied" || t.changes === "rejected") return { kind: "settled", changes: t.changes };
  const suggestions: readonly AskSuggestion[] = t.reply?.suggestions ?? [];
  if (suggestions.length === 0) return { kind: "answer", note: null };
  if (!input.editable) return { kind: "answer", note: READ_ONLY_MESSAGE };
  if (t.changes === "stale" || t.changes === "failed") {
    return { kind: "stale", message: t.refusal ? applyRefusalText(t.refusal, input.name, "Try again") : (t.error ?? staleMessage(input.name)) };
  }
  const refusal = applyRefusal({
    editable: input.editable,
    sameNote: input.sameNote,
    liveRevision: input.liveRevision,
    suggestions,
    planned: input.ops !== null,
  });
  if (refusal || !input.ops) return { kind: "stale", message: applyRefusalText(refusal ?? "changed", input.name, "Try again") };
  return { kind: "tracked", ranges: trackedRanges(input.docLength, input.ops) };
}

/** A button in the box, or a way of closing it. */
export type SelectionBoxAction = "keep" | "discard" | "retry" | "close";

export interface SelectionBoxEffect {
  /** Patch the turn (the shared conversation shows what became of it). */
  patch: Partial<AskTurn> | null;
  /** Write the edits: the rail's Apply (`applyAskTurn`), which may still refuse. */
  apply: boolean;
  /** Send the same request again, as a new turn. */
  resend: boolean;
  /** Remove the tracked decoration now. */
  untrack: boolean;
  /** Close the box (after a successful apply, for Keep). */
  close: boolean;
}

/**
 * What each action does. `pending` is whether tracked changes are drawn (or
 * refused) and not yet kept or discarded.
 * - Keep applies ALL the edits as one transaction; the box closes only if the
 *   apply went through (a refusal stays in the box, in plain words).
 * - Discard drops the decoration and marks the turn rejected; nothing is written.
 * - Try again drops the decoration (the old turn rejected) and re-asks the same request.
 * - Closing (Esc, a click outside) while a change is pending is a Discard.
 */
export function selectionBoxEffect(action: SelectionBoxAction, pending: boolean): SelectionBoxEffect {
  const rejected = pending ? { changes: "rejected" as const, error: undefined, refusal: undefined } : null;
  switch (action) {
    case "keep":
      return { patch: null, apply: pending, resend: false, untrack: false, close: false };
    case "discard":
      return { patch: rejected, apply: false, resend: false, untrack: true, close: true };
    case "retry":
      return { patch: rejected, apply: false, resend: true, untrack: true, close: false };
    case "close":
      return { patch: rejected, apply: false, resend: false, untrack: true, close: true };
  }
}

/** Is there a change waiting on Keep or Discard? */
export function selectionPending(outcome: SelectionOutcome): boolean {
  return outcome.kind === "tracked" || outcome.kind === "stale";
}

/** The notice when another question in this page's conversation is still being answered. */
export const selectionBusyMessage = (name: string) => `${name} is still answering another question on this page. Try again in a moment.`;

/**
 * The box while its answer is read and written (picked option C, #266, mockups
 * + parity list in `docs/design/selection-streaming/`): the request's bar ends
 * in the helper's status ("· reading 3 pages", "· writing", exactly the rail's
 * `askLine`) and Stop, and ONE line of fixed height under it shows the pages it
 * reads, then the newest words of the answer. Whether the answer ends as text
 * or as tracked changes is only known at `done`, so nothing else is drawn
 * until then, and nothing of it reaches the page.
 */
export interface SelectionStreamView {
  /** The status after the helper's name; null before the pages are known (just the name). */
  status: string | null;
  /** The pages' names, the status's tooltip. */
  title: string | null;
  stop: boolean;
  preview: { kind: "waiting" } | { kind: "pages"; text: string } | { kind: "words"; text: string };
}

/**
 * Null when the box looks as it did: this Mac's own route (it does not stream
 * and cannot be stopped), and any settled turn but one that has just been
 * answered. That one keeps the frame, with its final words and no Stop, for
 * the moment its final look (text or tracked changes) is worked out, so the
 * box does not jump in between.
 */
export function selectionStreamView(turn: AskTurn | undefined, pageName: string): SelectionStreamView | null {
  if (!turn || turn.local) return null;
  if (turn.state === "answered") {
    return { status: null, title: null, stop: false, preview: { kind: "words", text: selectionPreviewWords(turn.reply?.answer ?? "") } };
  }
  const line = askLine(turn);
  if (!line) return null;
  const s = turn.stream;
  const preview: SelectionStreamView["preview"] = s?.text
    ? { kind: "words", text: selectionPreviewWords(s.text) }
    : s?.pages.length
      ? { kind: "pages", text: s.pages.join(" · ") }
      : s?.readsOpen && pageName.trim()
        ? { kind: "pages", text: pageName.trim() }
        : { kind: "waiting" };
  return { status: line.status, title: line.title, stop: line.stop, preview };
}

/** At most this much of the answer is kept for the preview line, which shows its end. */
export const SELECTION_PREVIEW_CHARS = 200;

/** How much of the end of the answer the preview reads at all: it only shows its newest words. */
const PREVIEW_READ_CHARS = 1000;

type GraphemeSegmenter = { segment(s: string): Iterable<{ index: number }> };
const Segmenter = (Intl as unknown as { Segmenter?: new (l?: string, o?: { granularity: "grapheme" }) => GraphemeSegmenter }).Segmenter;
const graphemes = Segmenter ? new Segmenter(undefined, { granularity: "grapheme" }) : null;

/**
 * The first character boundary at or after `at`: never inside a surrogate pair or
 * a grapheme cluster (a letter and its accents, a ZWJ emoji, a flag). By
 * `Intl.Segmenter` where the webview has it (Safari 14.1+, not the Safari 13 the
 * Mac build still targets); else at least never on a low surrogate, a mark, a
 * joiner or a variation selector, or just after a joiner.
 */
export function clusterStart(text: string, at: number, segmenter: GraphemeSegmenter | null = graphemes): number {
  if (at <= 0) return 0;
  if (segmenter) {
    const from = Math.max(0, at - 64);
    for (const g of segmenter.segment(text.slice(from))) if (from + g.index >= at) return from + g.index;
    return text.length;
  }
  let i = at;
  while (i < text.length && (/^[\uDC00-\uDFFF\u200D\uFE0E\uFE0F]|^\p{M}/u.test(text.slice(i, i + 1)) || text[i - 1] === "\u200D")) i++;
  return i;
}

/**
 * The newest words of the answer so far, as the preview line shows them: plain
 * text on one line. Only the answer's last `PREVIEW_READ_CHARS` are read (from a
 * line start or a space inside them). A `[[link` or `**bold` still open is not
 * drawn (the rail's `draftText` rule), closed ones become their words, and a
 * line's Markdown marker still being typed (`##`, `-`, a lone `` ` ``) is never
 * drawn, nor a marker the window cut from its pair. Cut to the last
 * `SELECTION_PREVIEW_CHARS`, starting on a whole word, never inside a character.
 */
export function selectionPreviewWords(text: string): string {
  let raw = text;
  if (raw.length > PREVIEW_READ_CHARS) {
    raw = raw.slice(-PREVIEW_READ_CHARS);
    const line = raw.indexOf("\n");
    raw = raw.slice(line !== -1 ? line + 1 : raw.search(/\s/) + 1);
  }
  const draft = draftText(raw);
  if (!draft.trim()) return "";
  let plain = quoteDisplayText(draft)
    .replace(/`|\*\*|\[\[|\]\]/g, "")
    .replace(/(^|\s)[#>*_~=+-]+(?=\s|$)/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
  if (!/[^\s\p{P}]/u.test(plain)) return "";
  if (plain.length > SELECTION_PREVIEW_CHARS) {
    const tail = plain.slice(clusterStart(plain, plain.length - SELECTION_PREVIEW_CHARS));
    const space = tail.indexOf(" ");
    plain = space === -1 ? tail : tail.slice(space + 1);
  }
  return plain;
}
