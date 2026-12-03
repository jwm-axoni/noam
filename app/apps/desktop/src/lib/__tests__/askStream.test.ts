import { describe, expect, it } from "vitest";
import { ApiClient, ApiError } from "../api";
import { AskStreamBroken, createSseDecoder, isEventStream, readAskStream } from "../askStream";
import type { AskCitation } from "../askTypes";

const cite = (docId: string): AskCitation => ({ docId, title: docId, relPath: `HR/${docId}.md`, revision: "r", approved: false });
const frame = (event: string, data: unknown) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

/** A streamed Response whose body arrives in the given pieces. */
function streamed(pieces: string[], opts: { status?: number; type?: string; breakAfter?: boolean } = {}): Response {
  const enc = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(ctrl) {
      for (const p of pieces) ctrl.enqueue(enc.encode(p));
      if (opts.breakAfter) ctrl.error(new TypeError("network error"));
      else ctrl.close();
    },
  });
  return new Response(body, { status: opts.status ?? 200, headers: { "content-type": opts.type ?? "text/event-stream; charset=utf-8" } });
}

describe("the Ask's event-stream decoder", () => {
  it("splits frames across any chunk boundary, CRLF included, and joins multi-line data", () => {
    const d = createSseDecoder();
    const all = "event: sources\r\ndata: {\"a\":1}\r\n\r\n: a comment\n\nevent: delta\ndata: one\ndata: two\n\ndata: plain\n\n";
    const out = [];
    for (const ch of all) out.push(...d.push(ch));
    out.push(...d.end());
    expect(out).toEqual([
      { event: "sources", data: '{"a":1}' },
      { event: "delta", data: "one\ntwo" },
      { event: "message", data: "plain" },
    ]);
  });

  it("dispatches a last frame that ends exactly at the end of the stream, with CR, CRLF or LF line ends", async () => {
    const done = { answer: "a", model: "m", citations: [] };
    for (const eol of ["\r", "\r\n", "\n"]) {
      const body = `event: sources${eol}data: {"citations":[]}${eol}${eol}event: done${eol}data: ${JSON.stringify(done)}${eol}${eol}`;
      const d = createSseDecoder();
      const events = [...d.push(body), ...d.end()];
      expect(events.map((e) => e.event), JSON.stringify(eol)).toEqual(["sources", "done"]);
      // Over the network, in one piece and one character at a time.
      expect(await readAskStream(streamed([body]), { onSources: () => {}, onDelta: () => {} }), JSON.stringify(eol)).toEqual(done);
      expect(await readAskStream(streamed([...body]), { onSources: () => {}, onDelta: () => {} }), JSON.stringify(eol)).toEqual(done);
    }
  });

  it("drops a frame cut off before its blank line", () => {
    const d = createSseDecoder();
    expect(d.push("event: done\ndata: {")).toEqual([]);
    expect(d.end()).toEqual([]);
  });

  it("knows an event stream by its content type only", () => {
    expect(isEventStream("text/event-stream; charset=utf-8")).toBe(true);
    expect(isEventStream("Text/Event-Stream")).toBe(true);
    expect(isEventStream("application/json")).toBe(false);
    expect(isEventStream(null)).toBe(false);
  });
});

describe("reading a streamed answer", () => {
  const done = { answer: "one two", model: "m", citations: [cite("a")], suggestions: [] };

  it("hands on sources, then each delta, and resolves to the done body", async () => {
    const seen: string[] = [];
    const reply = await readAskStream(
      streamed([frame("sources", { citations: [cite("a"), cite("b")] }), frame("delta", { text: "one " }).slice(0, 9), frame("delta", { text: "one " }).slice(9), frame("delta", { text: "two" }), frame("done", done)]),
      { onSources: (c) => seen.push(`sources:${c.map((x) => x.docId).join(",")}`), onDelta: (t) => seen.push(`delta:${t}`) },
    );
    expect(seen).toEqual(["sources:a,b", "delta:one ", "delta:two"]);
    expect(reply).toEqual({ answer: "one two", model: "m", citations: [cite("a")], suggestions: [] });
  });

  it("an error event is the JSON route's refusal: an ApiError with the server's code", async () => {
    const err = await readAskStream(streamed([frame("sources", { citations: [] }), frame("delta", { text: "half" }), frame("error", { error: "ask_provider_error" })]), {
      onSources: () => {},
      onDelta: () => {},
    }).catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err.body).toEqual({ error: "ask_provider_error" });
  });

  it("a stream that ends or breaks without done is broken, never an answer", async () => {
    const hooks = { onSources: () => {}, onDelta: () => {} };
    expect(await readAskStream(streamed([frame("delta", { text: "half" })]), hooks).catch((e) => e)).toBeInstanceOf(AskStreamBroken);
    expect(await readAskStream(streamed([frame("delta", { text: "half" })], { breakAfter: true }), hooks).catch((e) => e)).toBeInstanceOf(TypeError);
  });
});

describe("ApiClient.askStreamed", () => {
  const body = { question: "q", vaultId: "v" };

  it("asks for the stream and passes the pieces on", async () => {
    const seen: Array<{ accept: string }> = [];
    const api = new ApiClient({
      baseUrl: "http://s",
      token: "t",
      fetchImpl: (async (_url: string, init: RequestInit) => {
        seen.push({ accept: (init.headers as Record<string, string>).Accept });
        return streamed([frame("sources", { citations: [] }), frame("delta", { text: "hi" }), frame("done", { answer: "hi", model: "m", citations: [] })]);
      }) as unknown as typeof fetch,
    });
    const deltas: string[] = [];
    const reply = await api.askStreamed("o", body, { onSources: () => {}, onDelta: (t) => deltas.push(t) });
    expect(seen[0].accept).toBe("text/event-stream");
    expect(deltas).toEqual(["hi"]);
    expect(reply.answer).toBe("hi");
  });

  it("a refusal before the model is a plain status + JSON, thrown as today", async () => {
    const api = new ApiClient({
      baseUrl: "http://s",
      fetchImpl: (async () => new Response(JSON.stringify({ error: "rate_limited" }), { status: 429, headers: { "content-type": "application/json" } })) as unknown as typeof fetch,
    });
    const err = await api.askStreamed("o", body, { onSources: () => {}, onDelta: () => {} }).catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err.status).toBe(429);
    expect(err.body).toEqual({ error: "rate_limited" });
  });

  it("a server that answers JSON anyway is read as today's answer", async () => {
    const api = new ApiClient({
      baseUrl: "http://s",
      fetchImpl: (async () =>
        new Response(JSON.stringify({ answer: "whole", model: "m", citations: [], suggestionsWithheld: "managed_taint" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        })) as unknown as typeof fetch,
    });
    const deltas: string[] = [];
    const reply = await api.askStreamed("o", body, { onSources: () => {}, onDelta: (t) => deltas.push(t) });
    expect(deltas).toEqual([]);
    expect(reply).toEqual({ answer: "whole", model: "m", citations: [], suggestionsWithheld: "managed_taint" });
  });

  it("aborting the signal ends the request", async () => {
    let seenSignal: AbortSignal | undefined;
    const api = new ApiClient({
      baseUrl: "http://s",
      fetchImpl: (async (_url: string, init: RequestInit) => {
        seenSignal = init.signal ?? undefined;
        return new Promise<Response>((_, reject) => init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError"))));
      }) as unknown as typeof fetch,
    });
    const stop = new AbortController();
    const pending = api.askStreamed("o", body, { signal: stop.signal, onSources: () => {}, onDelta: () => {} }).catch((e) => e);
    stop.abort();
    expect((await pending).name).toBe("AbortError");
    expect(seenSignal?.aborted).toBe(true);
  });
});
