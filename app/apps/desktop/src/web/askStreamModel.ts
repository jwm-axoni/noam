// A streamed Ask answer on screen (picked option B, "a quiet status line",
// mockups + parity list in `docs/design/streaming-answers/`). Every decision
// is here, pure: what the turn's Claude line says while the answer is being
// read and written, how the text so far is drawn, and what Stop, an error and
// the final `done` leave behind. The finished turn is exactly today's turn:
// the reply comes from `done` only, and nothing streamed survives it.

import { askErrorMessage, type AskCitation, type AskReply, type AskTurn } from "./askModel";
import { sourceName } from "./askCitationsModel";
import { HELPER_NAME_DEFAULT, helperDisplayName, type HelperLoadStatus } from "./helperModel";

/** What a streamed turn has so far: the pages the answer is read from, and its text. */
export interface AskStreamProgress {
  /** The names of the pages sent to the model, the open page left out (the chips leave it out too). */
  pages: string[];
  /** Whether the open page was among them. */
  readsOpen: boolean;
  /** The answer's text as written so far. */
  text: string;
}

/** The `sources` event: the turn now reads "reading N pages". */
export function streamStarted(citations: readonly AskCitation[], openDocId: string | null): AskStreamProgress {
  const others = citations.filter((c) => c.docId !== openDocId);
  return { pages: others.map(sourceName), readsOpen: others.length < citations.length, text: "" };
}

/** A `delta`: more of the answer. */
export function streamWrote(p: AskStreamProgress, text: string): AskStreamProgress {
  return { ...p, text: p.text + text };
}

/** `done`: today's answered turn; the streamed text goes (the reply is the source of truth). */
export function streamDone(reply: AskReply): Partial<AskTurn> {
  return { state: "answered", reply, stream: undefined };
}

/**
 * The request ended without `done`. A Stop keeps what was written, marked
 * stopped (no chips, no changes, never history). Anything else (an `error`
 * event, a broken stream, a refusal) discards it and fails with the words a
 * failed ask shows today.
 */
export function streamFailed(e: { stopped: boolean; status: number; code?: string; reason?: string }): Partial<AskTurn> {
  if (e.stopped) return { state: "stopped" };
  // What the server said, never words: those name the helper and are made when drawn.
  const failure = { status: e.status, ...(e.code ? { code: e.code } : {}), ...(e.reason ? { reason: e.reason } : {}) };
  return { state: "failed", failure, error: undefined, stream: undefined };
}

/** A failed turn's line, with the name the person's helper has NOW (`answererName`). */
export function turnErrorText(turn: Pick<AskTurn, "failure" | "error">, name: string): string {
  if (turn.failure) return askErrorMessage(turn.failure.status, turn.failure.code, turn.failure.reason, name);
  return turn.error ?? "";
}

/**
 * A stream's event lands on its turn only while that turn is still being
 * answered: whichever of Stop, an error and `done` lands first settles it, and
 * nothing that arrives later changes it.
 */
export function landStream(turn: AskTurn, patch: Partial<AskTurn>): AskTurn {
  return turn.state === "asking" ? { ...turn, ...patch } : turn;
}

/**
 * Who answers, as the turn's line and its messages name them (the owner's call
 * in PR #263): the person's helper ("Peekaboo" unless they renamed it, and the
 * default while their prefs load or failed), or this Mac's own tool on the
 * local route, which keeps its own name.
 */
export function answererName(turn: Pick<AskTurn, "who" | "local">, helper: { name: string; status: HelperLoadStatus }): string {
  if (turn.local && turn.who) return turn.who;
  return helper.status === "ready" ? helperDisplayName(helper.name) : HELPER_NAME_DEFAULT;
}

/** Start over is offered whenever there is a conversation; while an answer is written it stops it too. */
export function startOverOffered(turns: readonly AskTurn[]): boolean {
  return turns.length > 0;
}

/**
 * …except while this Mac's own tool answers: its run cannot be stopped, so
 * Start over waits for it, as before streaming (#263 review A).
 */
export function startOverEnabled(turns: readonly AskTurn[]): boolean {
  return !turns.some((t) => t.state === "asking" && t.local);
}

/**
 * Following the text as it is written: the list keeps the newest text in view
 * only while the reader is at its end (its bottom within this many pixels of
 * the visible bottom). Someone who scrolled up to read is left there.
 */
export const FOLLOW_SLACK_PX = 48;

export function readerFollows(m: { endBottom: number; viewBottom: number }): boolean {
  return m.endBottom <= m.viewBottom + FOLLOW_SLACK_PX;
}

/**
 * Text can land after the reader scrolled up but before the browser reports
 * the scroll: a list that moved up since the last pass means they left the
 * end, whatever the scroll event will say.
 */
export function stillFollowing(m: { following: boolean; lastTop: number | null; nowTop: number }): boolean {
  return m.following && !(m.lastTop !== null && m.nowTop < m.lastTop - 1);
}

/**
 * When an answer settles (`done`, an error, Stop) its last words, chips or
 * changes come in under the text. The list goes to its end only for a reader
 * who was there; one who scrolled up stays put (#263 review B). A new question
 * always goes to the end, as before.
 */
export function scrollOnSettle(m: { following: boolean; lastTop: number | null; nowTop: number }): boolean {
  return stillFollowing(m);
}

/** How far to scroll so the newest text is in view again: what is hidden below the view, only while following. */
export function followScrollBy(m: { endBottom: number; viewBottom: number; following: boolean }): number {
  return m.following && m.endBottom > m.viewBottom ? Math.ceil(m.endBottom - m.viewBottom) : 0;
}

/** The answerer's line's extra words while a turn is in flight, its tooltip, and whether Stop is offered. */
export interface AskLine {
  status: string | null;
  title: string | null;
  stop: boolean;
}

const pagesWord = (n: number) => `${n} ${n === 1 ? "page" : "pages"}`;

/** Null once the turn has settled: the line reads just the answerer's name again, as today. */
export function askLine(turn: Pick<AskTurn, "state" | "stream" | "local">): AskLine | null {
  // This Mac's own tool answers in one piece and cannot be stopped: its turn looks as it always has.
  if (turn.state !== "asking" || turn.local) return null;
  const s = turn.stream;
  if (!s) return { status: null, title: null, stop: true };
  const title = s.pages.length ? s.pages.join(", ") : null;
  if (s.text) return { status: "writing", title, stop: true };
  const status = s.pages.length ? `reading ${pagesWord(s.pages.length)}` : s.readsOpen ? "reading this page" : "reading";
  return { status, title, stop: true };
}

/**
 * The text so far as it is drawn: a `[[link` or a `**bold` that has not
 * closed yet is not drawn as raw markup. The link appears once its `]]`
 * arrives; an open `**` is dropped, so its words show plain until it closes.
 */
export function draftText(text: string): string {
  let out = text;
  const open = out.lastIndexOf("[[");
  if (open !== -1 && out.indexOf("]]", open) === -1) out = out.slice(0, open);
  out = out.replace(/\[$/, "");
  const marks = out.match(/\*\*/g)?.length ?? 0;
  if (marks % 2 === 1) {
    const at = out.lastIndexOf("**");
    out = out.slice(0, at) + out.slice(at + 2);
  }
  // Half of a `**` that is still arriving.
  return out.endsWith("**") ? out : out.replace(/\*$/, "");
}
