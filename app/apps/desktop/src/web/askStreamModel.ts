// A streamed Ask answer on screen (picked option B, "a quiet status line",
// mockups + parity list in `docs/design/streaming-answers/`). Every decision
// is here, pure: what the turn's Claude line says while the answer is being
// read and written, how the text so far is drawn, and what Stop, an error and
// the final `done` leave behind. The finished turn is exactly today's turn:
// the reply comes from `done` only, and nothing streamed survives it.

import { askErrorMessage, type AskCitation, type AskReply, type AskTurn } from "./askModel";
import { sourceName } from "./askCitationsModel";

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
  return { state: "failed", error: askErrorMessage(e.status, e.code, e.reason), stream: undefined };
}

/** The Claude line's extra words while a turn is in flight, its tooltip, and whether Stop is offered. */
export interface AskLine {
  status: string | null;
  title: string | null;
  stop: boolean;
}

const pagesWord = (n: number) => `${n} ${n === 1 ? "page" : "pages"}`;

/** Null once the turn has settled: the line reads just "Claude" again, as today. */
export function askLine(turn: Pick<AskTurn, "state" | "stream">): AskLine | null {
  if (turn.state !== "asking") return null;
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
