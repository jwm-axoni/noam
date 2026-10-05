// What the Ask panel sends: the system prompt, the note context block and the
// one tool a "Suggest edits" turn may call. Pure and dependency-free so the
// request shape is pinned by tests rather than by reading network logs.

import type { ProposalInput, ProposalMode } from "./proposals";

export type AskMode = "ask" | "suggest";

/** Per-note cap on what goes into a request (characters, not tokens). */
export const NOTE_CHAR_CAP = 60_000;
/** Related notes are context, not the subject: they get a smaller cap each. */
export const RELATED_CHAR_CAP = 8_000;
export const MAX_RELATED_NOTES = 4;

export const PROPOSE_TOOL_NAME = "propose_edit";

/** What every backend's assistant is told, before how it may propose edits. */
export const SYSTEM_PROMPT_BASE = `You are the assistant inside Noam, a markdown notes app. People ask you about the note they have open and the notes around it.

Answer plainly and briefly. Refer to other notes as [[Note name]] wikilinks so the reader can open them. When the vault material you were given doesn't answer something, say so rather than guessing.`;

export const SYSTEM_PROMPT = `${SYSTEM_PROMPT_BASE}

You cannot edit notes directly. In a turn where the ${PROPOSE_TOOL_NAME} tool is available, every change you want made to the open note goes through it as a proposal the person reviews and accepts or rejects. Keep each proposal small and self-contained: one sentence, one list item or one paragraph. The anchor must be copied character for character from the open note and must occur exactly once in it; include a few surrounding words when a short phrase could repeat. Do not paste the changed text into your reply as well; a one-line note on what you proposed is enough.`;

export const PROPOSE_TOOL = {
  name: PROPOSE_TOOL_NAME,
  description:
    "Propose one edit to the open note. Nothing is written until the person accepts it. " +
    "mode 'replace' swaps the anchor for the replacement (an empty replacement deletes the anchor); " +
    "mode 'insert_after' adds the replacement text directly after the anchor (start it with a newline to add a new line or list item).",
  strict: true,
  input_schema: {
    type: "object" as const,
    additionalProperties: false,
    required: ["title", "anchor", "replacement", "mode"],
    properties: {
      title: { type: "string", description: "A short label for the change, e.g. 'Tighter intro'." },
      anchor: { type: "string", description: "Exact text from the open note that occurs exactly once." },
      replacement: { type: "string", description: "The new text (replace) or the text to add (insert_after)." },
      mode: { type: "string", enum: ["replace", "insert_after"] },
    },
  },
};

export interface ContextNote {
  path: string;
  text: string;
}

export interface AskContext {
  /** The open note. Absent when no markdown note is open. */
  note?: ContextNote;
  /** What is selected in the open note, if anything. */
  selection?: string;
  /** Backlinks and search hits, already read from disk. */
  related: ContextNote[];
}

function cap(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}\n[... truncated, ${text.length - max} more characters]`;
}

/**
 * The context block that opens every user turn. Notes are wrapped in tags so
 * the model can tell the subject from the reference material; the attribute
 * value is the vault-relative path, which the user chose, so quotes in it are
 * neutralised rather than trusted.
 */
export function contextBlock(ctx: AskContext): string {
  const attr = (s: string) => s.replace(/["<>]/g, "_");
  const parts: string[] = [];
  if (ctx.note) {
    parts.push(`<open_note path="${attr(ctx.note.path)}">\n${cap(ctx.note.text, NOTE_CHAR_CAP)}\n</open_note>`);
  } else {
    parts.push("<open_note>(no note is open)</open_note>");
  }
  if (ctx.selection) parts.push(`<selection>\n${cap(ctx.selection, RELATED_CHAR_CAP)}\n</selection>`);
  for (const n of ctx.related.slice(0, MAX_RELATED_NOTES)) {
    parts.push(`<related_note path="${attr(n.path)}">\n${cap(n.text, RELATED_CHAR_CAP)}\n</related_note>`);
  }
  return parts.join("\n\n");
}

/** One chat turn as the panel stores it. Only text travels back to the model. */
export interface Turn {
  role: "user" | "assistant";
  text: string;
}

/**
 * The messages array for a request. Earlier turns carry their text only; the
 * vault context rides on the LAST user turn, so it always reflects the note as
 * it is now rather than as it was when the conversation started.
 */
export function buildMessages(history: Turn[], question: string, ctx: AskContext) {
  const messages: { role: "user" | "assistant"; content: string }[] = [];
  for (const t of history) {
    if (!t.text.trim()) continue;
    const last = messages[messages.length - 1];
    // The API wants alternating roles; merge any accidental repeats.
    if (last && last.role === t.role) last.content += `\n\n${t.text}`;
    else messages.push({ role: t.role, content: t.text });
  }
  if (messages[0]?.role === "assistant") messages.shift();
  const content = `${contextBlock(ctx)}\n\n${question}`;
  const last = messages[messages.length - 1];
  if (last && last.role === "user") last.content += `\n\n${content}`;
  else messages.push({ role: "user", content });
  return messages;
}

const MODES: readonly ProposalMode[] = ["replace", "insert_after"];

/**
 * Validate a tool call's input. The tool is `strict`, but input is still
 * untrusted (a truncated stream, a future schema change), so it is checked
 * field by field and refused rather than coerced.
 */
export function parseProposalInput(raw: unknown): ProposalInput | null {
  if (raw == null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.title !== "string" || typeof r.anchor !== "string" || typeof r.replacement !== "string") return null;
  if (typeof r.mode !== "string" || !(MODES as readonly string[]).includes(r.mode)) return null;
  return { title: r.title.slice(0, 120), anchor: r.anchor, replacement: r.replacement, mode: r.mode as ProposalMode };
}

/** Split answer text into plain runs and [[wikilinks]] for safe rendering. */
export type AnswerPiece = { type: "text"; text: string } | { type: "link"; target: string; label: string };

export function splitWikilinks(text: string): AnswerPiece[] {
  const out: AnswerPiece[] = [];
  const re = /\[\[([^\[\]\n|]+)(?:\|([^\[\]\n]+))?\]\]/g;
  let last = 0;
  for (const m of text.matchAll(re)) {
    if (m.index > last) out.push({ type: "text", text: text.slice(last, m.index) });
    const target = m[1].trim();
    out.push({ type: "link", target, label: (m[2] ?? m[1]).trim() });
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push({ type: "text", text: text.slice(last) });
  return out;
}
