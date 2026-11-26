// The floating "Ask about this page" pill and its pop-up card (picked option
// B1: a floating Ask button on every page, like Notion). Every decision the
// pill and the card make is here, pure: when the pill shows, the shortcut, the
// page actions and the exact prompt each one sends, the "N edits" meta, and
// the mascot's mood.
//
// A page action is only a question: it goes through the same
// `POST /api/orgs/:orgId/ask` with the open `docId` as a typed one, under the
// same gates and approved-first answers. "What changed since I last read it"
// adds `since: "last_read"`, so the server measures the change against the
// caller's previous visit (`POST /api/notes/:id/reads`).

import type { AskTurn } from "./askModel";
import type { DrawerTab } from "./drawer";

export type PageActionId = "summarize" | "changes" | "related" | "checklist" | "check";

export interface PageAction {
  id: PageActionId;
  /** The row's text, and what the question bubble shows once it is asked. */
  label: string;
  icon: "lines" | "history" | "related" | "checklist" | "shield";
}

/** The card's actions, in the mockup's order. */
export const PAGE_ACTIONS: readonly PageAction[] = [
  { id: "summarize", label: "Summarize this page", icon: "lines" },
  { id: "changes", label: "What changed since I last read it", icon: "history" },
  { id: "related", label: "Find related pages", icon: "related" },
  { id: "checklist", label: "Turn it into a checklist", icon: "checklist" },
  { id: "check", label: "Check it against approved pages", icon: "shield" },
];

export const PAGE_ASK_GREETING = "What can I help with on this page?";
export const PAGE_ASK_PLACEHOLDER = "Ask anything…";
export const PAGE_ASK_PILL_LABEL = "Ask about this page";
/** The speech bubble beside the floating mascot, on hover or keyboard focus (the button has no visible text). */
export const PAGE_ASK_BUBBLE_TEXT = "Ask me anything";

/** The bubble's shortcut hint: ⌘J on Apple platforms, Ctrl J everywhere else (both work everywhere). */
export function pageAskShortcutHint(platform: string): string {
  return /Mac|iPhone|iPad|iPod/i.test(platform) ? "⌘J" : "Ctrl J";
}

/** The page's name as a prompt quotes it: one line, at most 120 characters. */
function quotedName(pageName: string): string {
  const one = pageName.replace(/\s+/g, " ").trim().slice(0, 120);
  return one ? `"${one}"` : "this page";
}

/**
 * The question a page action sends. Each names the page, because retrieval
 * searches with the question: "related" and "check" need the page's own words
 * to find its neighbours. The checklist asks for edits, which is what makes
 * the server return suggestions (it only suggests when asked to change the
 * page).
 */
export function pageActionPrompt(id: PageActionId, pageName: string): string {
  const page = quotedName(pageName);
  switch (id) {
    case "summarize":
      return `Summarize the page ${page} in a few short bullet points: what it is for and the facts someone needs from it. Use only this page.`;
    case "changes":
      return `What changed on the page ${page} since I last read it? List the changes in plain words, most important first. If nothing changed, say so.`;
    case "related":
      return `Find other pages in this workspace related to ${page}. Name each one as a [[wikilink]] with one line on how it relates. Leave out the page itself, and say so if there are none.`;
    case "checklist":
      return `Turn the page ${page} into a checklist: suggest edits to this page that rewrite its steps, rules and requirements as Markdown task items ("- [ ] …"), keeping its headings. Say in one line what the checklist covers.`;
    case "check":
      return `Check the page ${page} against the approved pages in this workspace. List every statement on it that conflicts with an approved page, quoting both and citing the approved page as a [[wikilink]]. If nothing conflicts, say so plainly.`;
  }
}

/** What a page action sends: its prompt, its label for the bubble, and `since` for the changes one. */
export function pageActionRequest(id: PageActionId, pageName: string): { question: string; label: string; since?: "last_read" } {
  const action = PAGE_ACTIONS.find((a) => a.id === id)!;
  return {
    question: pageActionPrompt(id, pageName),
    label: action.label,
    ...(id === "changes" ? { since: "last_read" as const } : {}),
  };
}

/** "3 edits" beside "What changed since I last read it"; nothing when 0 or unknown. */
export function editsMeta(edits: number | null | undefined): string | null {
  if (typeof edits !== "number" || !Number.isFinite(edits) || edits <= 0) return null;
  return edits === 1 ? "1 edit" : `${Math.floor(edits)} edits`;
}

/**
 * The pill shows on a note (never on Home, settings or the inbox), and never
 * while the rail's Ask panel is open: one Ask on screen at a time.
 */
export function pageAskVisible(input: { hasNote: boolean; isPage: boolean; drawer: DrawerTab | null }): boolean {
  return input.hasNote && !input.isPage && input.drawer !== "ask";
}

/** Ctrl/⌘ + J with no other modifier. */
export function isAskShortcut(e: { key: string; metaKey: boolean; ctrlKey: boolean; altKey: boolean; shiftKey: boolean }): boolean {
  return e.key.toLowerCase() === "j" && (e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey;
}

export type MascotState = "idle" | "think" | "happy";

/** How long the mascot looks pleased after an answer lands. */
export const MASCOT_HAPPY_MS = 1600;

/** `think` while a question is in flight, `happy` briefly after an answer, else `idle`. */
export function mascotState(turns: readonly AskTurn[], happyUntil: number, now: number): MascotState {
  if (turns.some((t) => t.state === "asking")) return "think";
  return now < happyUntil ? "happy" : "idle";
}

/** Has a turn just gone from asking to answered (the moment the mascot cheers)? */
export function justAnswered(before: readonly AskTurn[], after: readonly AskTurn[]): boolean {
  return after.some((t) => t.state === "answered" && before.some((b) => b.id === t.id && b.state === "asking"));
}
