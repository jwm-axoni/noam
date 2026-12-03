// Reading a streamed web Ask (`POST /api/orgs/:orgId/ask` with
// `Accept: text/event-stream`, server `src/http/routes/ask.ts`). The server
// sends `sources {citations}`, then `delta {text}` pieces of the answer, then
// ONE `done` (exactly the JSON route's body, the source of truth) or one
// `error {error, ...}` in its place. Pure apart from reading the body, so it
// runs under vitest in Node. No dependency: `fetch`'s streamed body and a
// small decoder.

import { ApiError } from "./api";
import type { AskCitation, AskReply } from "./askTypes";

export interface SseEvent {
  event: string;
  data: string;
}

/**
 * An event-stream decoder (the WHATWG `text/event-stream` rules the server's
 * frames need): lines end in LF, CRLF or CR, `event:` names the frame,
 * `data:` lines join with LF, a `:` line is a comment and a blank line ends
 * the frame. A frame cut off before its blank line is dropped.
 */
export function createSseDecoder(): { push(chunk: string): SseEvent[]; end(): SseEvent[] } {
  let buffer = "";
  let event = "";
  let data: string[] = [];
  const line = (l: string, out: SseEvent[]) => {
    if (l === "") {
      if (data.length) out.push({ event: event || "message", data: data.join("\n") });
      event = "";
      data = [];
      return;
    }
    if (l.startsWith(":")) return;
    const colon = l.indexOf(":");
    const field = colon === -1 ? l : l.slice(0, colon);
    let value = colon === -1 ? "" : l.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "event") event = value;
    else if (field === "data") data.push(value);
  };
  return {
    push(chunk) {
      buffer += chunk;
      const out: SseEvent[] = [];
      for (;;) {
        const m = /\r\n|\n|\r/.exec(buffer);
        // A lone CR at the end may be the first half of a CRLF: wait for more.
        if (!m || (m[0] === "\r" && m.index === buffer.length - 1)) break;
        line(buffer.slice(0, m.index), out);
        buffer = buffer.slice(m.index + m[0].length);
      }
      return out;
    },
    end() {
      const out: SseEvent[] = [];
      // A CR held back as a possible CRLF was a line end after all (#263 review).
      if (buffer.endsWith("\r")) line(buffer.slice(0, -1), out);
      buffer = "";
      event = "";
      data = [];
      return out;
    },
  };
}

/** Did the server answer as an event stream (rather than JSON: a refusal, or a server that never streams)? */
export function isEventStream(contentType: string | null): boolean {
  return !!contentType && contentType.split(";")[0].trim().toLowerCase() === "text/event-stream";
}

/** The stream ended without `done` or `error`: the text so far is void. */
export class AskStreamBroken extends Error {
  constructor() {
    super("ask stream ended without an answer");
  }
}

/** Today's JSON answer, read defensively (what `ApiClient.ask` returns). */
export function askReplyOf(data: Partial<AskReply> | undefined): AskReply {
  return {
    answer: typeof data?.answer === "string" ? data.answer : "",
    model: data?.model ?? "",
    citations: Array.isArray(data?.citations) ? data.citations : [],
    ...(Array.isArray(data?.suggestions) ? { suggestions: data.suggestions } : {}),
    ...(data?.suggestionsWithheld ? { suggestionsWithheld: data.suggestionsWithheld } : {}),
    ...(data?.changes && typeof data.changes === "object" ? { changes: data.changes } : {}),
  };
}

export interface AskStreamHooks {
  onSources: (citations: AskCitation[]) => void;
  onDelta: (text: string) => void;
}

/**
 * Read a streamed answer to its end. Resolves to the `done` body; an `error`
 * event throws an `ApiError` carrying the server's code (as the JSON route's
 * refusal would), and a body that ends or breaks before either throws, so a
 * half-written answer never stands as one.
 */
export async function readAskStream(res: Response, hooks: AskStreamHooks): Promise<AskReply> {
  if (!res.body) throw new AskStreamBroken();
  const reader = res.body.getReader();
  const text = new TextDecoder();
  const decoder = createSseDecoder();
  try {
    for (;;) {
      const { value, done } = await reader.read();
      const events = done ? [...decoder.push(text.decode()), ...decoder.end()] : decoder.push(text.decode(value, { stream: true }));
      for (const e of events) {
        let data: unknown;
        try {
          data = JSON.parse(e.data);
        } catch {
          continue;
        }
        const d = data as Record<string, unknown> | null;
        if (e.event === "sources") hooks.onSources(Array.isArray(d?.citations) ? (d.citations as AskCitation[]) : []);
        else if (e.event === "delta" && typeof d?.text === "string") hooks.onDelta(d.text);
        else if (e.event === "done") return askReplyOf(d as Partial<AskReply>);
        else if (e.event === "error") {
          const code = typeof d?.error === "string" ? d.error : "internal_error";
          throw new ApiError(res.status, code, d);
        }
      }
      if (done) throw new AskStreamBroken();
    }
  } finally {
    reader.cancel().catch(() => {});
  }
}
