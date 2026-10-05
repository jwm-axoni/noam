// The Ask panel's model backend: Claude through the Anthropic API, called from
// the desktop app with the person's own API key.
//
// Why here and not through the sync server: Noam had no LLM integration before
// this, a vault can be purely local (no server at all), and the server only
// ever carries binary Yjs updates, never note text. Calling the API from the
// device keeps that true. The key lives in the OS keychain (`keychain.rs`,
// service key below), never in localStorage or a vault file, and the webview
// CSP already allows `https:` connections.
//
// The SDK client is injected so tests drive the request shape without a
// network, and so a server-side proxy can slot in later behind the same
// `AskBackend` interface.

import Anthropic from "@anthropic-ai/sdk";
import type { BetaMessage, BetaMessageStreamParams } from "@anthropic-ai/sdk/resources/beta/messages/messages";
import * as ipc from "../ipc";
import {
  buildMessages,
  parseProposalInput,
  PROPOSE_TOOL,
  PROPOSE_TOOL_NAME,
  SYSTEM_PROMPT,
  type AskContext,
  type AskMode,
  type Turn,
} from "./prompt";
import type { ProposalInput } from "./proposals";
import { LocalAgentError } from "./localAgents";

export const ASK_KEYCHAIN_KEY = "ai:anthropic";
export const ASK_MODEL = "claude-opus-5-5";
export const ASK_MAX_TOKENS = 16_000;
/** Refusals re-run on a fallback model chosen by the API. */
export const ASK_FALLBACK_BETA = "server-side-fallback-2026-07-01";

export interface AskRequest {
  mode: AskMode;
  history: Turn[];
  question: string;
  context: AskContext;
  signal?: AbortSignal;
}

export interface AskResult {
  text: string;
  proposals: ProposalInput[];
  /** Tool calls that failed validation and were dropped. */
  rejectedCalls: number;
  stopReason: string | null;
}

export interface AskBackend {
  run(request: AskRequest, onText: (snapshot: string) => void): Promise<AskResult>;
}

export class AskKeyMissingError extends Error {
  constructor() {
    super("No Claude API key is set on this device.");
  }
}

/** The vault changed while context was being gathered; nothing was sent. */
export class AskVaultChangedError extends Error {
  constructor() {
    super("The vault changed while gathering context, so nothing was sent. Ask again.");
  }
}

/** Plain-language text for a failed request. Never echoes the key. */
export function describeAskError(err: unknown): string {
  if (err instanceof AskKeyMissingError || err instanceof AskVaultChangedError || err instanceof LocalAgentError) return err.message;
  if (err instanceof Anthropic.AuthenticationError) return "Claude rejected the API key. Check it under Change key.";
  if (err instanceof Anthropic.PermissionDeniedError) return "This API key isn't allowed to use that model.";
  if (err instanceof Anthropic.RateLimitError) return "Claude is rate limiting this key. Try again in a moment.";
  if (err instanceof Anthropic.APIUserAbortError) return "Stopped.";
  if (err instanceof Anthropic.APIConnectionError) return "Couldn't reach Claude. Check your connection.";
  if (err instanceof Anthropic.APIError) return `Claude returned an error (${err.status ?? "unknown"}).`;
  return "Something went wrong asking Claude.";
}

export const askKey = {
  get: (): Promise<string | null> => ipc.keychainGet(ASK_KEYCHAIN_KEY),
  set: (value: string): Promise<void> => ipc.keychainSet(ASK_KEYCHAIN_KEY, value.trim()),
  clear: (): Promise<void> => ipc.keychainDelete(ASK_KEYCHAIN_KEY),
};

/** The request body, separated out so tests can pin it. */
export function askRequestParams(request: AskRequest): BetaMessageStreamParams {
  const params: BetaMessageStreamParams = {
    model: ASK_MODEL,
    max_tokens: ASK_MAX_TOKENS,
    betas: [ASK_FALLBACK_BETA],
    fallbacks: "default",
    output_config: { effort: "medium" },
    system: SYSTEM_PROMPT,
    messages: buildMessages(request.history, request.question, request.context),
  };
  if (request.mode === "suggest") {
    params.tools = [{ ...PROPOSE_TOOL, eager_input_streaming: true }];
    params.tool_choice = { type: "auto" };
  }
  return params;
}

/** Pull the answer text and validated proposals out of a finished message. */
export function readResult(message: BetaMessage): AskResult {
  let text = "";
  const proposals: ProposalInput[] = [];
  let rejectedCalls = 0;
  const truncated = message.stop_reason === "max_tokens";
  for (const block of message.content) {
    if (block.type === "text") text += block.text;
    else if (block.type === "tool_use" && block.name === PROPOSE_TOOL_NAME) {
      // A call cut off by max_tokens may carry partial input that still parses.
      const parsed = truncated ? null : parseProposalInput(block.input);
      if (parsed) proposals.push(parsed);
      else rejectedCalls++;
    }
  }
  return { text: text.trim(), proposals, rejectedCalls, stopReason: message.stop_reason ?? null };
}

type ClientFactory = (apiKey: string) => Pick<Anthropic, "beta">;

const defaultFactory: ClientFactory = (apiKey) =>
  // A desktop app holding its own user's key is exactly the case this flag
  // exists for: the key never leaves this device except to the API itself.
  new Anthropic({ apiKey, dangerouslyAllowBrowser: true });

export function createAnthropicBackend(
  getKey: () => Promise<string | null> = askKey.get,
  factory: ClientFactory = defaultFactory,
): AskBackend {
  return {
    async run(request, onText) {
      const key = await getKey();
      if (!key) throw new AskKeyMissingError();
      const client = factory(key);
      const stream = client.beta.messages.stream(askRequestParams(request), { signal: request.signal });
      stream.on("text", (_delta, snapshot) => onText(snapshot));
      const message = await stream.finalMessage();
      return readResult(message);
    },
  };
}
