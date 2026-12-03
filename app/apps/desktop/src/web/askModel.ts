// The web Ask panel (picked option A: a rail panel "on this page"). Every
// decision the panel makes is here, pure, so it is testable without a DOM:
// how a suggestion is drawn, how an Apply is planned against the live text,
// what a refusal says, what history goes back to the server.
//
// The server (`POST /api/orgs/:orgId/ask`) never writes. Its suggestions are
// exact-anchor `edit_note` edits planned together, in order, against the
// note's text at `revision`. The panel applies them in the browser, through
// the open editor, only while the editor's text still hashes to that
// revision: a page that moved on since the ask is refused, never patched.

import type { AskEdit, AskSuggestion, AskCitation, AskReply, AskStatus, AskHistoryTurn } from "../lib/askTypes";
import type { AskStreamProgress } from "./askStreamModel";

export type { AskEdit, AskSuggestion, AskCitation, AskReply, AskStatus, AskHistoryTurn };

/** One question and what came back. */
export interface AskTurn {
  id: number;
  /** What was sent (and goes back as history). */
  question: string;
  /** What the question bubble shows instead, for a page action ("Summarize this page"). */
  label?: string;
  /** The selected text the question is about (sent as `selection`), shown as a quote above the bubble. */
  quote?: string;
  /** Who answers, when it is not the company's Claude (Ask on this Mac: "Claude Code", "Codex"). */
  who?: string;
  /** Answered by this Mac's own tool (the local route): never streamed, no Stop. */
  local?: boolean;
  /** `stopped`: the person pressed Stop while it was written (askStreamModel.ts). */
  state: "asking" | "answered" | "failed" | "stopped";
  reply?: AskReply;
  /** While a streamed answer is read and written (and what a Stop kept): askStreamModel.ts. */
  stream?: AskStreamProgress;
  /** Words of their own (the Mac's local route, an Apply that threw); a server failure is `failure`. */
  error?: string;
  /**
   * Why the server's ask failed, as the server said it. Never words: they name
   * the helper, so they are put together when drawn (`askStreamModel.ts turnErrorText`).
   */
  failure?: { status: number; code?: string; reason?: string };
  /** Why its changes could not be applied (`applyRefusalText` makes the words when drawn). */
  refusal?: ApplyRefusal;
  /** What happened to this turn's suggested changes. */
  changes?: "applied" | "rejected" | "stale" | "failed";
}

/** The server's caps (`ASK_MAX_QUESTION_CHARS`, 12 history turns). */
export const ASK_MAX_QUESTION_CHARS = 4000;
export const ASK_MAX_HISTORY_TURNS = 12;

/**
 * What earlier turns go back as `history`: the answered ones with a non-blank
 * answer only, newest last,
 * at most 12 entries, each cut to the server's per-turn limit, starting with a
 * user turn (the server drops a leading assistant turn anyway).
 */
export function historyFor(turns: readonly AskTurn[]): AskHistoryTurn[] {
  const out: AskHistoryTurn[] = [];
  for (const t of turns) {
    // A blank answer (suggestions only) would be refused as history by the server.
    if (t.state !== "answered" || !t.reply || !t.reply.answer.trim() || !t.question.trim()) continue;
    out.push({ role: "user", content: t.question.slice(0, ASK_MAX_QUESTION_CHARS) });
    out.push({ role: "assistant", content: t.reply.answer.slice(0, ASK_MAX_QUESTION_CHARS) });
  }
  return out.slice(-ASK_MAX_HISTORY_TURNS);
}

/** A text change, relative to the text as left by the ops before it. */
export interface TextOp {
  index: number;
  deleteLength: number;
  insert: string;
}

function anchorOf(edit: AskEdit): string {
  return edit.type === "replace" || edit.type === "delete" ? edit.find : edit.anchor;
}

function occurrences(haystack: string, needle: string): number[] {
  const out: number[] = [];
  let from = 0;
  for (;;) {
    const i = haystack.indexOf(needle, from);
    if (i === -1) return out;
    out.push(i);
    from = i + needle.length;
  }
}

/**
 * The server's `planEdits`, ported: each edit matched in the text as left by
 * the previous ones, an anchor found EXACTLY once unless `all`. Null when any
 * edit no longer fits (the panel then refuses the whole Apply).
 */
export function planAskEdits(current: string, edits: readonly AskEdit[]): TextOp[] | null {
  if (edits.length === 0) return null;
  const ops: TextOp[] = [];
  let text = current;
  for (const edit of edits) {
    const anchor = anchorOf(edit);
    if (typeof anchor !== "string" || anchor.length === 0) return null;
    const hits = occurrences(text, anchor);
    const all = (edit.type === "replace" || edit.type === "delete") && edit.all === true;
    if (hits.length === 0 || (hits.length > 1 && !all)) return null;
    const targets = all ? hits : [hits[0]];
    for (const at of [...targets].reverse()) {
      let op: TextOp;
      switch (edit.type) {
        case "replace":
          op = { index: at, deleteLength: anchor.length, insert: edit.replace };
          break;
        case "delete":
          op = { index: at, deleteLength: anchor.length, insert: "" };
          break;
        case "insert_before":
          op = { index: at, deleteLength: 0, insert: edit.text };
          break;
        case "insert_after":
          op = { index: at + anchor.length, deleteLength: 0, insert: edit.text };
          break;
      }
      ops.push(op);
      text = text.slice(0, op.index) + op.insert + text.slice(op.index + op.deleteLength);
    }
  }
  return ops;
}

/** The text after `ops` (each relative to the text before it). */
export function applyOps(text: string, ops: readonly TextOp[]): string {
  let out = text;
  for (const op of ops) out = out.slice(0, op.index) + op.insert + out.slice(op.index + op.deleteLength);
  return out;
}

/** What one suggestion shows: the text it removes and the text it adds. */
export function suggestionDiff(edit: AskEdit): { before: string; after: string } {
  switch (edit.type) {
    case "replace":
      return { before: edit.find, after: edit.replace };
    case "delete":
      return { before: edit.find, after: "" };
    case "insert_before":
    case "insert_after":
      return { before: "", after: edit.text };
  }
}

/** Why an Apply can't go ahead. */
export type ApplyRefusal = "other_page" | "read_only" | "changed";

/**
 * Why an Apply can't go ahead, or null when it can.
 * `liveRevision` is the sha256 of the editor's text right now.
 */
export function applyRefusal(input: {
  editable: boolean;
  sameNote: boolean;
  liveRevision: string;
  suggestions: readonly AskSuggestion[];
  planned: boolean;
}): ApplyRefusal | null {
  if (!input.sameNote) return "other_page";
  if (!input.editable) return "read_only";
  if (input.suggestions.some((s) => s.revision !== input.liveRevision) || !input.planned) return "changed";
  return null;
}

/**
 * A refused Apply in plain words. `name` (who answered) and `again` (what the
 * surface offers: the rail's "Ask again", the selection box's "Try again") go
 * in as words where the sentence is built, never by replacing text in it.
 */
export function applyRefusalText(r: ApplyRefusal, name: string, again: "Ask again" | "Try again" = "Ask again"): string {
  switch (r) {
    case "other_page":
      return "Open this page again to apply these changes.";
    case "read_only":
      return "You can read this page but not edit it, so these changes can't be applied.";
    case "changed":
      return `This page changed after ${name} read it. ${again} to get changes for the current text.`;
  }
}

/** Why there are no suggestions although the person asked for an edit. */
export function withheldMessage(reason: AskReply["suggestionsWithheld"], name: string): string | null {
  switch (reason) {
    case "managed_taint":
      return `${name} read protected pages from another space for this answer, so it can't suggest edits here.`;
    case "open_note_served_approved_text":
      return `${name} answered from this page's approved version, so it can't suggest edits to the current draft.`;
    default:
      return null;
  }
}

/** A refused or failed ask, in plain words. `code` is the server's `error`; `name` is who answers. */
export function askErrorMessage(status: number, code: string | undefined, reason: string | undefined, name: string): string {
  switch (code) {
    case "rate_limited":
      return "You've asked a lot in the last minute. Wait a moment and try again.";
    case "ask_not_configured":
      return "Ask isn't set up on this server yet.";
    case "egress_blocked":
      return reason === "model_not_approved"
        ? "Your organization's AI rules don't allow the model Ask uses."
        : "This page is in a protected space that Ask's model may not read.";
    case "no_access":
      return "You don't have access to this page.";
    case "stale_hidden":
      return "This page is out of date and hidden from AI answers until someone reviews it.";
    case "note_not_found":
    case "vault_not_found":
      return "This page isn't available any more.";
    case "question_too_long":
      return "That question is too long. Shorten it and try again.";
    case "ask_refused":
      return `${name} declined to answer that.`;
    case "ask_provider_error":
      return `${name} couldn't be reached. Try again in a moment.`;
    case "not_a_member":
      return "You're not a member of this workspace.";
    case "selection_not_in_note":
      return `The selected text isn't in the copy of this page ${name} reads yet. Wait a moment and try again, or select other text.`;
    case "selection_too_long":
      return "That selection is too long to ask about. Select less text and try again.";
  }
  if (status === 0) return "Couldn't reach the server. Check your connection.";
  return "Something went wrong. Try again.";
}

/** The panel's note when Ask can't be used here at all, or null when it can. */
export function statusMessage(status: AskStatus | null): string | null {
  if (!status) return null;
  if (!status.configured) return "Ask isn't set up on this server yet. An administrator turns it on with an Anthropic API key.";
  if (!status.allowed) return "Your organization's AI rules don't allow the model Ask uses.";
  return null;
}

// ---- The quiet drawer (Serenity refresh PR 3a, picked option B) ----

/** Whether a colour theme draws the quiet Ask: Serenity only; every other theme keeps the Ask as it was. */
export function quietAsk(preset: string | null): boolean {
  return preset === "serenity";
}

/** One page an answer read, in the quiet drawer's folded list. */
export interface AnswerSource {
  citation: AskCitation;
  /** The page the ask is on: named, never a link (it is already open). */
  here: boolean;
}

export type AnswerSources =
  | { layout: "folded"; label: string; sources: AnswerSource[] }
  | { layout: "chips"; citations: AskCitation[] };

/**
 * How an answer lists the pages it read, or null when there is nothing to
 * list. Quiet: one folded "N sources" line that opens to every page by name,
 * the open page first (as the picked drawer draws it). Otherwise: chips for
 * the OTHER pages only, exactly as before.
 */
export function answerSources(citations: readonly AskCitation[], docId: string | null, quiet: boolean): AnswerSources | null {
  if (!quiet) {
    const others = citations.filter((c) => c.docId !== docId);
    return others.length > 0 ? { layout: "chips", citations: others } : null;
  }
  const seen = new Set<string>();
  const here: AnswerSource[] = [];
  const rest: AnswerSource[] = [];
  for (const c of citations) {
    if (seen.has(c.docId)) continue;
    seen.add(c.docId);
    (c.docId === docId ? here : rest).push({ citation: c, here: c.docId === docId });
  }
  const sources = [...here, ...rest];
  if (sources.length === 0) return null;
  return { layout: "folded", label: sources.length === 1 ? "1 source" : `${sources.length} sources`, sources };
}

/** The rail's box. The quiet pill keeps to one line, so it leaves "or ask for an edit" to the note above it. */
export function askPlaceholder(onPage: boolean, quiet: boolean): string {
  if (!onPage) return "Ask about this workspace…";
  return quiet ? "Ask about this page…" : "Ask about this page or ask for an edit…";
}

/** Whether a turn names who answered: always, except the company's Claude in the quiet drawer (a CLI on this Mac is still named). */
export function askWhoShown(who: string | undefined, quiet: boolean): boolean {
  return !quiet || !!who;
}

/** `**bold**` in an answer, the one emphasis drawn; everything else stays text. */
export function boldParts(text: string): { text: string; bold: boolean }[] {
  const out: { text: string; bold: boolean }[] = [];
  const re = /\*\*([^*\n]+)\*\*/g;
  let last = 0;
  for (const m of text.matchAll(re)) {
    const at = m.index ?? 0;
    if (at > last) out.push({ text: text.slice(last, at), bold: false });
    out.push({ text: m[1], bold: true });
    last = at + m[0].length;
  }
  if (last < text.length) out.push({ text: text.slice(last), bold: false });
  return out;
}
