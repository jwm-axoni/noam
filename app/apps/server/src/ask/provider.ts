import Anthropic from "@anthropic-ai/sdk";

/**
 * The model behind the web Ask, behind one small interface so tests inject a
 * fake (no network) and a later provider can replace this one.
 *
 * The contract a provider keeps:
 *   - `model` is the exact name the egress allowlist is checked against. It
 *     is what the notes are sent to, so it must be the model that runs: no
 *     server-side fallback to another model (that would be an unapproved
 *     destination the allowlist never saw).
 *   - It sees only what the Ask service hands it, already read AS THE CALLER
 *     through the MCP read layer. It never reads notes itself.
 *   - It returns the model's raw text (JSON per {@link ASK_OUTPUT_SCHEMA});
 *     the service parses and validates it. It writes nothing anywhere.
 *   - `stream` (optional) is the same request, streamed: each chunk of that
 *     raw text goes to `onText` as it arrives (the service passes on only the
 *     answer's characters, `answer-stream.ts`), and it resolves to the same
 *     reply `complete` would. Aborting `signal` cancels the upstream call and
 *     rejects with code `aborted`. A provider without it answers a streamed
 *     ask in one piece.
 *   - Its errors carry a code, never the upstream message: an SDK error can
 *     quote the request, and nothing upstream says reaches a client.
 */

export interface AskModelMessage {
  role: "user" | "assistant";
  content: string;
}

export interface AskModelRequest {
  system: string;
  messages: AskModelMessage[];
  maxTokens: number;
}

export interface AskModelReply {
  text: string;
  usage?: { inputTokens: number; outputTokens: number };
}

export interface AskStreamOptions {
  signal: AbortSignal;
  onText: (chunk: string) => void;
}

export interface AskProvider {
  readonly model: string;
  /** `signal` (a streamed ask's client) aborts the call; the JSON route passes none. */
  complete(req: AskModelRequest, opts?: { signal?: AbortSignal }): Promise<AskModelReply>;
  stream?(req: AskModelRequest, opts: AskStreamOptions): Promise<AskModelReply>;
}

export type AskProviderErrorCode = "provider_error" | "refused" | "truncated" | "aborted" | "timeout";

export class AskProviderError extends Error {
  constructor(
    readonly code: AskProviderErrorCode,
    /** Upstream HTTP status, when there was one. Logged, never returned. */
    readonly status?: number,
  ) {
    super(`ask provider: ${code}${status ? ` (${status})` : ""}`);
  }
}

/** The default `ASK_MODEL`: the current Sonnet. */
export const DEFAULT_ASK_MODEL = "claude-sonnet-5-5";

/**
 * What the model must return. Every field required and no extras, so the
 * structured-output constraint leaves nothing to guess. A suggestion is one
 * exact-anchor edit in `edit_note`'s vocabulary: `target` is the `find` text
 * (replace/delete) or the `anchor` (insert_*), `text` the replacement or the
 * inserted text ("" for delete).
 */
export const ASK_OUTPUT_SCHEMA = {
  type: "object",
  properties: {
    answer: { type: "string" },
    cited: { type: "array", items: { type: "string" } },
    suggestions: {
      type: "array",
      items: {
        type: "object",
        properties: {
          description: { type: "string" },
          type: { type: "string", enum: ["replace", "insert_before", "insert_after", "delete"] },
          target: { type: "string" },
          text: { type: "string" },
        },
        required: ["description", "type", "target", "text"],
        additionalProperties: false,
      },
    },
  },
  required: ["answer", "cited", "suggestions"],
  additionalProperties: false,
} as const;

/** Options for the Anthropic provider. `fetch` exists for tests (no network). */
export interface AnthropicAskOptions {
  apiKey: string;
  model: string;
  baseURL?: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
  maxRetries?: number;
}

export function createAnthropicAskProvider(opts: AnthropicAskOptions): AskProvider {
  const timeoutMs = opts.timeoutMs ?? 120_000;
  const client = new Anthropic({
    apiKey: opts.apiKey,
    // Pinned, never read from the SDK's own env vars (ANTHROPIC_BASE_URL,
    // ANTHROPIC_AUTH_TOKEN): where notes are sent, and with which credential,
    // is decided by the ASK_* settings alone, not by whatever else the host
    // process happens to have in its environment.
    authToken: null,
    baseURL: opts.baseURL ?? "https://api.anthropic.com",
    ...(opts.fetch ? { fetch: opts.fetch } : {}),
    timeout: timeoutMs,
    maxRetries: opts.maxRetries ?? 2,
    // Explicit, never `ANTHROPIC_LOG`: at debug/info the SDK logs requests,
    // and a request here is note text. `warn` logs no bodies.
    logLevel: "warn",
    // No traces: the SDK's OpenTelemetry hooks (ANTHROPIC_OPEN_TELEMETRY*)
    // could export the request elsewhere. `ANTHROPIC_CUSTOM_HEADERS` is still
    // merged by the SDK (documented in CLAUDE.md); it adds headers, never a
    // destination or a body.
    openTelemetry: false,
  });
  const params = (req: AskModelRequest) => ({
    model: opts.model,
    max_tokens: req.maxTokens,
    system: req.system,
    messages: req.messages,
    output_config: { format: { type: "json_schema" as const, schema: ASK_OUTPUT_SCHEMA } },
  });
  const failed = (err: unknown, signal?: AbortSignal): AskProviderError => {
    if (err instanceof Anthropic.APIUserAbortError || signal?.aborted) return new AskProviderError("aborted");
    if (err instanceof Anthropic.APIError) {
      return new AskProviderError("provider_error", typeof err.status === "number" ? err.status : undefined);
    }
    return new AskProviderError("provider_error");
  };
  const replyOf = (response: Anthropic.Message): AskModelReply => {
    if (response.stop_reason === "refusal") throw new AskProviderError("refused");
    if (response.stop_reason === "max_tokens") throw new AskProviderError("truncated");
    const text = response.content
      .filter((b): b is Anthropic.TextBlock => b.type === "text")
      .map((b) => b.text)
      .join("");
    return {
      text,
      usage: { inputTokens: response.usage.input_tokens, outputTokens: response.usage.output_tokens },
    };
  };
  return {
    model: opts.model,
    async complete(req, callOpts) {
      let response: Anthropic.Message;
      try {
        response = await client.messages.create(
          params(req),
          callOpts?.signal ? { signal: callOpts.signal } : undefined,
        );
      } catch (err) {
        throw failed(err, callOpts?.signal);
      }
      return replyOf(response);
    },
    async stream(req, { signal, onText }) {
      // The SDK's `timeout` stops counting once the response headers arrive,
      // so an upstream that then sends only pings would hold the ask (and the
      // asker's slot) forever. The whole streamed call gets the same budget
      // the JSON call has, from the first byte sent to the last received.
      const upstream = new AbortController();
      const forward = () => upstream.abort();
      if (signal.aborted) upstream.abort();
      else signal.addEventListener("abort", forward, { once: true });
      let timedOut = false;
      const deadline = setTimeout(() => {
        timedOut = true;
        upstream.abort();
      }, timeoutMs);
      let response: Anthropic.Message;
      try {
        // The same request as `complete`, streamed. The SDK's raw-schema
        // structured output is not parsed here (no `parse` on the format), so
        // the final message is exactly what `create` would have returned.
        const s = client.messages.stream(params(req), { signal: upstream.signal });
        // A text block may open with text of its own (`content_block_start`),
        // which the final message keeps but the SDK's `text` event never
        // fires for: without it a reply in two blocks loses the second's
        // first characters and ends in `stream_mismatch` (#262).
        s.on("streamEvent", (event) => {
          if (event.type === "content_block_start" && event.content_block.type === "text" && event.content_block.text) {
            onText(event.content_block.text);
          }
        });
        s.on("text", (delta) => onText(delta));
        response = await s.finalMessage();
      } catch (err) {
        if (timedOut && !signal.aborted) throw new AskProviderError("timeout");
        throw failed(err, signal);
      } finally {
        clearTimeout(deadline);
        signal.removeEventListener("abort", forward);
      }
      return replyOf(response);
    },
  };
}

/**
 * The provider this server is configured with, or null (Ask off, 503).
 * `ASK_ANTHROPIC_API_KEY` is read here and only here; it is held by the SDK
 * client and never stored on any object a route can return.
 */
export function askProviderFromEnv(env: NodeJS.ProcessEnv = process.env): AskProvider | null {
  const apiKey = env.ASK_ANTHROPIC_API_KEY?.trim();
  if (!apiKey) return null;
  const model = env.ASK_MODEL?.trim() || DEFAULT_ASK_MODEL;
  return createAnthropicAskProvider({ apiKey, model });
}
