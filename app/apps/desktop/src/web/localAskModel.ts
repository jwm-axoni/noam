// "Ask on this Mac" (picked option B, the third card of Your settings ›
// Connections, docs/design/connections/): who answers a note's Ask in the Mac
// app. The company's Claude is the server's `POST …/ask`; Claude Code or Codex
// is the person's own CLI on this Mac (src-tauri/src/agents.rs, run through
// lib/ask/localAgents.ts), answering on their own subscription.
//
// The workspace's AI policy (`ownToolsAllowed`, Vault settings › Connections)
// beats the person's choice: under "company AI only" every Ask goes to the
// company's Claude whatever this Mac says. Every decision is here, pure.

import type { LocalAgentId } from "../lib/ipc";
import type { ProposalInput } from "../lib/ask/proposals";
import type { AskEdit, AskHistoryTurn, AskReply, AskStatus, AskSuggestion } from "../lib/askTypes";
import type { AskBackend } from "../lib/ask/backend";
import { sha256Text } from "../lib/workflows/packages/bytes";
import { LocalAgentError } from "../lib/ask/localAgents";
import { planAskEdits } from "./askModel";

/** Who answers: the server's Ask, or one of the two CLIs the card offers. */
export type AskWith = "company" | "claude" | "codex";
export type LocalAskAgent = Exclude<AskWith, "company">;

export const ASK_WITH_KEY = "noam.mac.askWith";

export const ASK_WITH_NAMES: Record<AskWith, string> = {
  company: "The company's Claude",
  claude: "Claude Code",
  codex: "Codex",
};

/** A stored value read back: anything unknown is the company's Claude. */
export function parseAskWith(raw: string | null | undefined): AskWith {
  return raw === "claude" || raw === "codex" ? raw : "company";
}

/** What decides the route, as the Ask surfaces know it. */
export interface LocalAskFacts {
  choice: AskWith;
  /** The workspace's policy; null while it loads. */
  ownToolsAllowed: boolean | null;
  /** The CLIs found on this Mac; null while it looks. */
  installed: readonly LocalAgentId[] | null;
}

export type LocalAskRoute =
  /** The server's Ask (no Mac, the company's Claude chosen, the policy says so, or the CLI is missing). */
  | { kind: "company" }
  /** A local CLI was chosen and the facts are still loading: nothing may be sent yet. */
  | { kind: "pending" }
  | { kind: "local"; agent: LocalAskAgent };

export function localAskRoute(f: LocalAskFacts): LocalAskRoute {
  if (f.choice === "company") return { kind: "company" };
  if (f.ownToolsAllowed === false) return { kind: "company" };
  if (f.installed === null || f.ownToolsAllowed === null) return { kind: "pending" };
  return f.installed.includes(f.choice) ? { kind: "local", agent: f.choice } : { kind: "company" };
}

/** What the Ask surfaces draw while a local CLI answers: set up, allowed, named. */
export function localAskStatus(agent: LocalAskAgent): AskStatus {
  return { configured: true, allowed: true, model: ASK_WITH_NAMES[agent], onThisMac: true };
}

/** The Ask panel's footer: who answers and where it runs. */
export function askFootText(status: AskStatus, workspaceName: string): string {
  return status.onThisMac ? `${status.model} · runs on this Mac` : `${status.model} · runs through ${workspaceName}'s server`;
}

export interface AskWithOption {
  value: AskWith;
  label: string;
  disabled: boolean;
  /** Why it is off, for the tooltip and screen readers. */
  why: string | null;
}

/** The three choices of the card, with the ones that can't be used switched off. */
export function askWithOptions(f: Pick<LocalAskFacts, "ownToolsAllowed" | "installed">): AskWithOption[] {
  const locked = f.ownToolsAllowed === false;
  return (["company", "claude", "codex"] as const).map((value) => {
    if (value === "company") return { value, label: ASK_WITH_NAMES[value], disabled: false, why: null };
    const missing = f.installed !== null && !f.installed.includes(value);
    const why = locked ? "Your workspace uses company AI only" : missing ? `${ASK_WITH_NAMES[value]} isn't installed on this Mac` : null;
    return { value, label: ASK_WITH_NAMES[value], disabled: locked || missing, why };
  });
}

/** Which choice the card marks: the saved one, unless it is switched off, then the company's Claude. */
export function askWithShown(f: LocalAskFacts): AskWith {
  const opt = askWithOptions(f).find((o) => o.value === f.choice);
  return opt && !opt.disabled ? f.choice : "company";
}

/** The line under the card's choice: what happens now, in plain words. */
export function askWithNote(f: LocalAskFacts, workspaceName: string): string | null {
  const ws = workspaceName.trim() || "This workspace";
  if (f.ownToolsAllowed === false) return `${ws} uses company AI only, so Ask uses the company's Claude.`;
  if (f.choice === "company" || f.installed === null) return null;
  if (!f.installed.includes(f.choice)) {
    return `${ASK_WITH_NAMES[f.choice]} isn't installed on this Mac, so Ask uses the company's Claude. Install it, sign in once in a terminal, then come back.`;
  }
  return null;
}

/** One proposal as the web's edit: an empty replacement is a delete. */
export function proposalEdit(p: ProposalInput): AskEdit {
  if (p.mode === "insert_after") return { type: "insert_after", anchor: p.anchor, text: p.replacement };
  return p.replacement === "" ? { type: "delete", find: p.anchor } : { type: "replace", find: p.anchor, replace: p.replacement };
}

/**
 * A local answer as the reply the Ask surfaces draw. Proposals are kept in
 * order only while they still plan against the text after the ones kept, as
 * the server re-plans its own (a missing, ambiguous or already-consumed anchor
 * is dropped), so Apply sees the same set it was shown. `revision` is the
 * sha256 of the exact text the CLI read, which is what makes Apply refuse once
 * the page moves on.
 */
export function localReply(input: {
  agent: LocalAskAgent;
  text: string;
  proposals: readonly ProposalInput[];
  docId: string;
  noteText: string;
  revision: string;
  now?: number;
}): AskReply {
  const kept: AskEdit[] = [];
  const suggestions: AskSuggestion[] = [];
  const stamp = (input.now ?? Date.now()).toString(36);
  for (const p of input.proposals) {
    const edit = proposalEdit(p);
    if (planAskEdits(input.noteText, [...kept, edit]) === null) continue;
    kept.push(edit);
    suggestions.push({ id: `local-${stamp}-${suggestions.length + 1}`, docId: input.docId, revision: input.revision, description: p.title, edit });
  }
  return { answer: input.text, model: ASK_WITH_NAMES[input.agent], citations: [], ...(suggestions.length ? { suggestions } : {}) };
}

/**
 * A failed local run in plain words. The runner's own errors are already plain
 * (`LocalAgentError`, which names the CLI and how to sign it in); anything
 * else gets one line naming the CLI.
 */
export function localAskError(agent: LocalAskAgent, err: unknown): string {
  if (err instanceof LocalAskTimeout) return `${ASK_WITH_NAMES[agent]} didn't answer within five minutes, so the question was dropped. Ask again, or check it in a terminal.`;
  if (err instanceof LocalAgentError && err.message) return err.message;
  return `Something went wrong asking ${ASK_WITH_NAMES[agent]} on this Mac.`;
}

/**
 * One question to a CLI on this Mac, about the open note as the editor holds
 * it. Nothing but that note (and the selection, the question and the earlier
 * turns) goes to the CLI, and nothing comes back but text: its edits are
 * suggestions the person applies, exactly like the server's.
 */
/** How long a CLI may take before the question is given up on, so a stalled run never holds the thread. */
export const LOCAL_ASK_DEADLINE_MS = 5 * 60_000;

export class LocalAskTimeout extends Error {}

export async function runLocalAsk(
  runner: { agent: LocalAskAgent; backend: AskBackend },
  note: { docId: string; path: string; text: string },
  ask: { question: string; history: readonly AskHistoryTurn[]; selection?: string },
  deadlineMs = LOCAL_ASK_DEADLINE_MS,
  /** A page read as its published text (no editor holds it): answers only, no suggested changes. */
  answerOnly = false,
): Promise<AskReply> {
  const revision = await sha256Text(note.text);
  // Past the deadline the run is cancelled (the runner stops the CLI), not just ignored.
  const abort = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      abort.abort();
      reject(new LocalAskTimeout());
    }, deadlineMs);
  });
  const run = runner.backend.run(
    {
      mode: "suggest",
      history: ask.history.map((h) => ({ role: h.role, text: h.content })),
      question: ask.question,
      context: { note: { path: note.path, text: note.text }, ...(ask.selection ? { selection: ask.selection } : {}), related: [] },
      signal: abort.signal,
    },
    () => {},
  );
  const result = await Promise.race([run, late]).finally(() => clearTimeout(timer));
  return localReply({ agent: runner.agent, text: result.text, proposals: answerOnly ? [] : result.proposals, docId: note.docId, noteText: note.text, revision });
}
