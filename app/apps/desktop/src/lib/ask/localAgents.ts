// The Ask panel's local-agent backends: Claude Code, Codex and Pi, run as the
// person's own installed CLIs (src-tauri/src/agents.rs) so they answer on that
// person's subscription login rather than an API key.
//
// A CLI has no `propose_edit` tool to call, and Rust runs every agent with its
// tools removed, so edits come back in the text: a `<noam_edits>` JSON block at
// the end of the reply. The block goes through the same `parseProposalInput`
// as the API backend's tool calls and becomes the same reviewable suggestions.
// Nothing an agent says ever writes the note.
//
// The runner is injected so the whole flow, including each CLI's event stream,
// runs under vitest without a process.

import * as ipc from "../ipc";
import type { LocalAgentExit, LocalAgentId } from "../ipc";
import type { AskBackend, AskRequest, AskResult } from "./backend";
import { contextBlock, parseProposalInput, SYSTEM_PROMPT_BASE, type AskMode, type Turn } from "./prompt";
import type { ProposalInput } from "./proposals";

export const LOCAL_AGENT_NAMES: Record<LocalAgentId, string> = {
  claude: "Claude Code",
  codex: "Codex",
  pi: "Pi",
};

/** The command a person runs once in a terminal to sign the CLI in. */
export const SIGN_IN_HINT: Record<LocalAgentId, string> = {
  claude: "claude",
  codex: "codex login",
  pi: "pi, then /login",
};

export const EDITS_OPEN = "<noam_edits>";
export const EDITS_CLOSE = "</noam_edits>";

const EDIT_PROTOCOL = `You have no tools and cannot edit notes or files yourself. To propose changes to the open note, end your reply with one block in exactly this form:

${EDITS_OPEN}
[{"title": "Tighter intro", "anchor": "exact text from the open note", "replacement": "the new text", "mode": "replace"}]
${EDITS_CLOSE}

The block holds a JSON array with one object per change. mode "replace" swaps the anchor for the replacement (an empty replacement deletes the anchor); mode "insert_after" adds the replacement directly after the anchor (start it with a newline to add a new line or list item). Nothing is written until the person accepts each change. Keep each one small and self-contained: one sentence, one list item or one paragraph. The anchor must be copied character for character from the open note and must occur exactly once in it; include a few surrounding words when a short phrase could repeat. Do not paste the changed text into your reply as well; a one-line note on what you proposed is enough. Leave the block out when you have nothing to change.`;

const ANSWER_ONLY = "You have no tools and cannot edit notes or files. Answer in text only; this turn does not propose edits.";

export function agentSystemPrompt(mode: AskMode): string {
  return `${SYSTEM_PROMPT_BASE}\n\n${mode === "suggest" ? EDIT_PROTOCOL : ANSWER_ONLY}`;
}

/**
 * The whole request as one prompt: a CLI takes a single message, so earlier
 * turns ride along as a transcript ahead of the vault context and question.
 */
export function agentPrompt(history: Turn[], question: string, request: Pick<AskRequest, "context">): string {
  const parts: string[] = [];
  const turns = history.filter((t) => t.text.trim());
  if (turns.length) {
    const lines = turns.map((t) => (t.role === "user" ? `<person>\n${t.text}\n</person>` : `<you>\n${t.text}\n</you>`));
    parts.push(`<earlier_conversation>\n${lines.join("\n")}\n</earlier_conversation>`);
  }
  parts.push(contextBlock(request.context));
  parts.push(question);
  return parts.join("\n\n");
}

/** What the reader sees while streaming: everything before the edits block. */
export function visibleText(raw: string): string {
  const at = raw.indexOf(EDITS_OPEN);
  if (at >= 0) return raw.slice(0, at).trimEnd();
  // Hide a tag still arriving one character at a time ("<noam_ed").
  for (let n = Math.min(EDITS_OPEN.length - 1, raw.length); n > 0; n--) {
    if (raw.endsWith(EDITS_OPEN.slice(0, n))) return raw.slice(0, raw.length - n).trimEnd();
  }
  return raw;
}

/** Split a finished reply into its prose and its validated proposals. */
export function splitEdits(raw: string): { text: string; proposals: ProposalInput[]; rejectedCalls: number } {
  const start = raw.lastIndexOf(EDITS_OPEN);
  if (start < 0) return { text: raw.trim(), proposals: [], rejectedCalls: 0 };
  const text = raw.slice(0, start).trim();
  const end = raw.indexOf(EDITS_CLOSE, start);
  let body = raw.slice(start + EDITS_OPEN.length, end < 0 ? undefined : end).trim();
  // Models sometimes fence the JSON even when told not to.
  body = body.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  let items: unknown;
  try {
    items = JSON.parse(body);
  } catch {
    return { text, proposals: [], rejectedCalls: 1 };
  }
  const list = Array.isArray(items) ? items : [items];
  const proposals: ProposalInput[] = [];
  let rejectedCalls = 0;
  for (const item of list) {
    const parsed = parseProposalInput(item);
    if (parsed) proposals.push(parsed);
    else rejectedCalls++;
  }
  return { text, proposals, rejectedCalls };
}

/** Reads one CLI's stdout, a line of JSON at a time. */
export interface AgentStream {
  /** Feed a line; returns true when the visible answer changed. */
  line(raw: string): boolean;
  /** The answer so far (raw, edits block included). */
  text(): string;
  /** The CLI's own failure message, when it reported one. */
  error(): string | null;
}

type Json = Record<string, unknown>;
const obj = (v: unknown): Json | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : null);
const str = (v: unknown): string | null => (typeof v === "string" ? v : null);

function parseLine(raw: string): Json | null {
  try {
    return obj(JSON.parse(raw));
  } catch {
    return null; // banners, warnings: not events
  }
}

/** Text parts of a message's `content` array. */
function contentText(message: Json | null): string {
  const content = message?.content;
  if (!Array.isArray(content)) return "";
  return content
    .map((c) => obj(c))
    .filter((c): c is Json => c?.type === "text")
    .map((c) => str(c.text) ?? "")
    .join("");
}

/** `claude -p --output-format stream-json --include-partial-messages`. */
function claudeStream(): AgentStream {
  let text = "";
  let err: string | null = null;
  return {
    line(raw) {
      const ev = parseLine(raw);
      if (!ev) return false;
      if (ev.type === "stream_event") {
        const inner = obj(ev.event);
        const delta = obj(inner?.delta);
        if (inner?.type === "content_block_delta" && delta?.type === "text_delta") {
          text += str(delta.text) ?? "";
          return true;
        }
        return false;
      }
      if (ev.type === "result") {
        const result = str(ev.result);
        if (ev.is_error === true) {
          err = result || "Claude Code reported an error.";
          return false;
        }
        if (result != null && result !== text) {
          text = result;
          return true;
        }
      }
      return false;
    },
    text: () => text,
    error: () => err,
  };
}

/** `codex exec --json`: whole agent messages, no token deltas. */
function codexStream(): AgentStream {
  let text = "";
  let err: string | null = null;
  return {
    line(raw) {
      const ev = parseLine(raw);
      if (!ev) return false;
      const item = obj(ev.item);
      if ((ev.type === "item.completed" || ev.type === "item.updated") && item?.type === "agent_message") {
        text = str(item.text) ?? text;
        return true;
      }
      if (ev.type === "turn.failed") err = str(obj(ev.error)?.message) ?? "Codex reported an error.";
      // Plain `error` events are mostly reconnect notices; keep the latest in
      // case the run ends without an answer.
      else if (ev.type === "error" && !err) err = str(ev.message);
      return false;
    },
    text: () => text,
    error: () => (text ? null : err),
  };
}

/** `pi -p --mode json`: each update carries the whole partial message. */
function piStream(): AgentStream {
  let text = "";
  let err: string | null = null;
  return {
    line(raw) {
      const ev = parseLine(raw);
      if (!ev || (ev.type !== "message_update" && ev.type !== "message_end")) return false;
      const message = obj(ev.message);
      if (message?.role !== "assistant") return false;
      if (ev.type === "message_end" && (message.stopReason === "error" || message.stopReason === "aborted")) {
        err = str(message.errorMessage) ?? "Pi reported an error.";
      }
      const next = contentText(message);
      if (next && next !== text) {
        text = next;
        return true;
      }
      return false;
    },
    text: () => text,
    error: () => err,
  };
}

export function streamFor(agent: LocalAgentId): AgentStream {
  if (agent === "claude") return claudeStream();
  if (agent === "codex") return codexStream();
  return piStream();
}

/** A local agent run that failed; the message is already plain language. */
export class LocalAgentError extends Error {}

/** The last meaningful stderr line, short enough for a card. */
export function stderrSummary(stderr: string): string | null {
  const lines = stderr
    .split(/\r?\n/)
    .map((l) => l.replace(/\x1b\[[0-9;]*m/g, "").trim())
    .filter(Boolean);
  const last = lines[lines.length - 1];
  return last ? last.slice(0, 240) : null;
}

export function failureText(agent: LocalAgentId, detail: string | null): string {
  const name = LOCAL_AGENT_NAMES[agent];
  const why = detail ? `${name} said: ${detail}` : `${name} stopped without an answer.`;
  return `${why} If it isn't signed in, run \`${SIGN_IN_HINT[agent]}\` in a terminal once.`;
}

export type AgentRunner = (
  runId: string,
  agent: LocalAgentId,
  system: string,
  prompt: string,
  onLine: (line: string) => void,
) => Promise<LocalAgentExit>;

let runSeq = 0;
const nextRunId = () => `ask-${Date.now().toString(36)}-${++runSeq}`;

export function createLocalAgentBackend(
  agent: LocalAgentId,
  runner: AgentRunner = ipc.runLocalAgent,
  cancel: (runId: string) => Promise<void> = ipc.cancelLocalAgent,
): AskBackend {
  return {
    async run(request, onText): Promise<AskResult> {
      if (request.signal?.aborted) throw new LocalAgentError("Stopped.");
      const runId = nextRunId();
      const stream = streamFor(agent);
      const onAbort = () => void cancel(runId).catch(() => {});
      request.signal?.addEventListener("abort", onAbort, { once: true });
      let exit: LocalAgentExit;
      try {
        exit = await runner(runId, agent, agentSystemPrompt(request.mode), agentPrompt(request.history, request.question, request), (line) => {
          if (stream.line(line)) onText(visibleText(stream.text()));
        });
      } catch (err) {
        throw new LocalAgentError(failureText(agent, err instanceof Error ? err.message : typeof err === "string" ? err : null));
      } finally {
        request.signal?.removeEventListener("abort", onAbort);
      }
      if (exit.cancelled || request.signal?.aborted) throw new LocalAgentError("Stopped.");
      const raw = exit.lastMessage?.trim() || stream.text();
      if (!raw.trim()) {
        throw new LocalAgentError(failureText(agent, stream.error() ?? stderrSummary(exit.stderr)));
      }
      const { text, proposals, rejectedCalls } = splitEdits(raw);
      // An Ask-mode turn never proposes, even if the agent wrote a block anyway.
      const suggest = request.mode === "suggest";
      return { text, proposals: suggest ? proposals : [], rejectedCalls: suggest ? rejectedCalls : 0, stopReason: "end_turn" };
    },
  };
}
