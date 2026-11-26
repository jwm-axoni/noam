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
import type {
  BetaContentBlockParam,
  BetaMessage,
  BetaMessageParam,
  BetaMessageStreamParams,
  BetaToolResultBlockParam,
} from "@anthropic-ai/sdk/resources/beta/messages/messages";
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
import { ACTION_TOOLS, ACTION_TOOLS_PROMPT, isActionTool, parseActionInput, type AskActionInput } from "./actions";
import { isVaultTool, MAX_TOOL_ROUNDS, runVaultTool, VAULT_TOOLS, VAULT_TOOLS_PROMPT, type VaultToolHost } from "./vaultTools";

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
  /** Vault actions (create, move, edit another note), for review. */
  actions?: AskActionInput[];
  /** Tool calls that failed validation and were dropped. */
  rejectedCalls: number;
  stopReason: string | null;
  /** What the model looked up in the vault on the way, one short line each. */
  lookups?: string[];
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
    super("The workspace changed while gathering context, so nothing was sent. Ask again.");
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
export function askRequestParams(request: AskRequest, opts: { vaultTools?: boolean } = {}): BetaMessageStreamParams {
  const params: BetaMessageStreamParams = {
    model: ASK_MODEL,
    max_tokens: ASK_MAX_TOKENS,
    betas: [ASK_FALLBACK_BETA],
    fallbacks: "default",
    output_config: { effort: "medium" },
    system: [SYSTEM_PROMPT, opts.vaultTools && VAULT_TOOLS_PROMPT, opts.vaultTools && request.mode === "suggest" && ACTION_TOOLS_PROMPT]
      .filter(Boolean)
      .join("\n\n"),
    messages: buildMessages(request.history, request.question, request.context),
  };
  const tools = [
    ...(opts.vaultTools ? VAULT_TOOLS : []),
    ...(request.mode === "suggest" ? [{ ...PROPOSE_TOOL, eager_input_streaming: true }] : []),
    // Managing the vault needs the lookups (paths come from them), so the
    // actions ride with the vault tools, and only in a turn that may change things.
    ...(opts.vaultTools && request.mode === "suggest" ? ACTION_TOOLS : []),
  ];
  if (tools.length) {
    params.tools = tools;
    params.tool_choice = { type: "auto" };
  }
  return params;
}

/** Pull the answer text and validated proposals out of a finished message. */
export function readResult(message: BetaMessage): AskResult {
  let text = "";
  const proposals: ProposalInput[] = [];
  const actions: AskActionInput[] = [];
  let rejectedCalls = 0;
  const truncated = message.stop_reason === "max_tokens";
  for (const block of message.content) {
    if (block.type === "text") text += block.text;
    else if (block.type === "tool_use" && block.name === PROPOSE_TOOL_NAME) {
      // A call cut off by max_tokens may carry partial input that still parses.
      const parsed = truncated ? null : parseProposalInput(block.input);
      if (parsed) proposals.push(parsed);
      else rejectedCalls++;
    } else if (block.type === "tool_use" && isActionTool(block.name)) {
      const parsed = truncated ? null : parseActionInput(block.name, block.input);
      if (parsed) actions.push(parsed);
      else rejectedCalls++;
    }
  }
  return { text: text.trim(), proposals, actions, rejectedCalls, stopReason: message.stop_reason ?? null };
}

type ClientFactory = (apiKey: string) => Pick<Anthropic, "beta">;

const defaultFactory: ClientFactory = (apiKey) =>
  // A desktop app holding its own user's key is exactly the case this flag
  // exists for: the key never leaves this device except to the API itself.
  new Anthropic({ apiKey, dangerouslyAllowBrowser: true });

/**
 * The answer loop: stream a reply; while the model is calling vault lookups,
 * run them, hand back the results and let it continue. Proposals and text from
 * every round are collected into one result. `propose_edit` calls are answered
 * "recorded" so a turn can mix lookups and suggestions; the person still
 * reviews each suggestion before anything changes.
 *
 * `vaultTools` is created per question (it is pinned to the vault open then);
 * without it the request carries no lookup tools at all.
 */
export function createAnthropicBackend(
  getKey: () => Promise<string | null> = askKey.get,
  factory: ClientFactory = defaultFactory,
  vaultTools?: () => VaultToolHost,
): AskBackend {
  return {
    async run(request, onText) {
      const key = await getKey();
      if (!key) throw new AskKeyMissingError();
      const client = factory(key);
      const host = vaultTools?.();
      const params = askRequestParams(request, { vaultTools: !!host });
      const messages: BetaMessageParam[] = [...params.messages];
      const total: AskResult = { text: "", proposals: [], actions: [], rejectedCalls: 0, stopReason: null, lookups: [] };
      for (let round = 0; ; round++) {
        const before = total.text ? `${total.text}\n\n` : "";
        // The last allowed round may not call lookups again: it has to answer.
        const last = round >= MAX_TOOL_ROUNDS;
        const body: BetaMessageStreamParams = { ...params, messages };
        if (last && params.tools) {
          body.tools = params.tools.filter((t) => !("name" in t) || !isVaultTool(t.name));
          if (!body.tools.length) {
            delete body.tools;
            delete body.tool_choice;
          }
        }
        const stream = client.beta.messages.stream(body, { signal: request.signal });
        stream.on("text", (_delta, snapshot) => onText(before + snapshot));
        const message = await stream.finalMessage();
        const result = readResult(message);
        total.text = before + result.text;
        total.proposals.push(...result.proposals);
        total.actions!.push(...(result.actions ?? []));
        total.rejectedCalls += result.rejectedCalls;
        total.stopReason = result.stopReason;
        const calls = message.content.filter((b) => b.type === "tool_use");
        if (!host || message.stop_reason !== "tool_use" || !calls.some((b) => isVaultTool(b.name)) || last) break;
        const results: BetaToolResultBlockParam[] = [];
        for (const call of calls) {
          if (isVaultTool(call.name)) {
            const out = await runVaultTool(host, call.name, call.input);
            total.lookups!.push(out.summary);
            results.push({ type: "tool_result", tool_use_id: call.id, content: out.content, is_error: out.isError || undefined });
          } else {
            results.push({ type: "tool_result", tool_use_id: call.id, content: "Recorded. The person will review it." });
          }
        }
        messages.push({ role: "assistant", content: message.content as BetaContentBlockParam[] });
        messages.push({ role: "user", content: results });
      }
      total.text = total.text.trim();
      return total;
    },
  };
}
