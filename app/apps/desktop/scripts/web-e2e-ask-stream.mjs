// The Ask browser runs answer `POST …/ask` inside the browser (the run has no
// model key). The app asks for the answer as an event stream
// (`Accept: text/event-stream`, server `src/http/routes/ask.ts`), and this
// stand-in turns each scripted JSON answer into one, as the server does:
// `sources` (the citations, plus `extraSources`), the answer in `delta`
// pieces with a visible delay, then `done` (the JSON body, unchanged). A
// refusal (any non-200, or a body with no `answer`) passes through as plain
// status + JSON, as the server answers it before the model.
//
// Controls, on `window.__askStream` (set them with `page.evaluate`):
//   chunkMs, chunkChars   the pace of the deltas (default 30 ms, 14 chars)
//   gate                  "reading": wait after `sources`; "writing": wait after two deltas
//                         (or `writingAfter` + 1), until `window.__askStreamRelease()` (for a still screenshot)
//   writingAfter          the delta index the "writing" gate waits after (default 1)
//   errorAfter            send an `error` event after this many deltas, instead of `done`
//   extraSources          more pages in the `sources` event than the answer cites
//   plain                 answer in one JSON body, as a server that does not stream does
//   streamed, aborted     counters the run reads back
//
//   import { streamAskAnswers } from "./web-e2e-ask-stream.mjs";
//   await streamAskAnswers(page);   // before the first goto

export async function streamAskAnswers(page) {
  await page.addInitScript(() => {
    const ctl = (window.__askStream = {
      chunkMs: 30,
      chunkChars: 14,
      gate: null,
      writingAfter: 1,
      errorAfter: null,
      extraSources: [],
      plain: false,
      streamed: 0,
      aborted: 0,
      release: null,
    });
    window.__askStreamRelease = () => {
      const r = ctl.release;
      ctl.release = null;
      ctl.gate = null;
      r?.();
    };
    const realFetch = window.fetch.bind(window);
    window.fetch = async (input, init) => {
      const url = new URL(typeof input === "string" ? input : input.url, location.href);
      const headers = init?.headers ?? {};
      const accept = (headers instanceof Headers ? headers.get("accept") : (headers.Accept ?? headers.accept)) ?? "";
      if (!/^\/api\/orgs\/[^/]+\/ask$/.test(url.pathname) || !accept.includes("text/event-stream")) return realFetch(input, init);
      const res = await realFetch(input, init);
      const text = await res.text();
      let done = null;
      try {
        done = JSON.parse(text);
      } catch {
        /* not JSON: pass it on */
      }
      if (!res.ok || !done || typeof done.answer !== "string" || ctl.plain) {
        return new Response(text, { status: res.status, headers: { "content-type": res.headers.get("content-type") ?? "application/json" } });
      }
      ctl.streamed++;
      const signal = init?.signal;
      const enc = new TextEncoder();
      const frame = (event, data) => enc.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const wait = (name, ms) => (ctl.gate === name ? new Promise((r) => (ctl.release = r)) : sleep(ms));
      let ended = false;
      const body = new ReadableStream({
        async start(c) {
          const abort = () => {
            if (ended) return;
            ended = true;
            ctl.aborted++;
            c.error(new DOMException("The user aborted a request.", "AbortError"));
          };
          if (signal?.aborted) return abort();
          signal?.addEventListener("abort", abort, { once: true });
          const send = (bytes) => !ended && c.enqueue(bytes);
          const finish = () => {
            if (ended) return;
            ended = true;
            c.close();
          };
          send(frame("sources", { citations: [...(done.citations ?? []), ...ctl.extraSources] }));
          await wait("reading", ctl.chunkMs * 6);
          const pieces = done.answer.match(new RegExp(`[\\s\\S]{1,${ctl.chunkChars}}`, "g")) ?? [];
          for (const [i, p] of pieces.entries()) {
            if (ended) return;
            if (ctl.errorAfter !== null && i === ctl.errorAfter) {
              send(frame("error", { error: "ask_provider_error" }));
              return finish();
            }
            send(frame("delta", { text: p }));
            await (i === (ctl.writingAfter ?? 1) ? wait("writing", ctl.chunkMs) : sleep(ctl.chunkMs));
          }
          send(frame("done", done));
          finish();
        },
      });
      return new Response(body, { status: 200, headers: { "content-type": "text/event-stream; charset=utf-8" } });
    };
  });
}
