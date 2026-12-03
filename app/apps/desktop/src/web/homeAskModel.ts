// The Ask bar in Home's welcome card (Serenity refresh, option A: a pill box
// with an "Ask" button, the answer opening in a soft card under it with its
// sources by name). Every decision the box makes is here, pure: what the box
// and the notice say, which suggested questions show, how the card changes
// while a conversation is open, how an answer's links and bold are drawn (no
// source numbers in the text, the owner's pick), the answer's byline, and how
// each source row reads.
//
// It uses the same server Ask as the note rail (`GET …/ask/status`,
// `POST …/ask`), with NO docId: Home has no open note, so the ask is about the
// vault. Answers are approved-first on the server; a citation's `approved`
// says whether approved text was what Claude read.

import { splitWikilinks } from "../lib/ask/prompt";
import { noteLabel } from "../lib/notePath";
import { boldParts, statusMessage, type AskCitation, type AskStatus, type AskTurn } from "./askModel";
import { resolveWikilink } from "./links";
import { citedSections, type CitedSection } from "./askCitationsModel";

/** A note the box can resolve a link or a source against (the open vault's tree). */
export interface HomeAskNote {
  docId: string;
  path: string;
}

/**
 * The suggested questions under the empty box. Generic on purpose: they fit
 * any vault and name nothing that might not exist in it. Questions written
 * for one vault (the mockup's) would need an admin-set list on the server.
 */
export const HOME_ASK_SUGGESTIONS: readonly string[] = [
  "What changed this week?",
  "Where do I start as a new joiner?",
  "Who do I ask for help?",
];

export function homeAskPlaceholder(vaultName: string): string {
  const name = vaultName.trim();
  return name ? `Ask a question about ${name}…` : "Ask a question…";
}

export const FOLLOW_UP_PLACEHOLDER = "Ask a follow-up…";

/**
 * What the box can do now. `loading` until the status answers; `blocked`
 * (with the plain notice) when Ask is not set up, its model is not allowed,
 * or the status could not be read; else `ready`.
 */
export type HomeAskAvailability =
  | { kind: "loading" }
  | { kind: "blocked"; notice: string }
  | { kind: "ready" };

export function homeAskAvailability(status: AskStatus | null | undefined, failed = false): HomeAskAvailability {
  if (failed) return { kind: "blocked", notice: "Couldn't check whether Ask is set up. Reload to try again." };
  if (!status) return { kind: "loading" };
  const notice = statusMessage(status);
  return notice ? { kind: "blocked", notice } : { kind: "ready" };
}

/** Can a question go now? Not while blocked, loading, blank, or another is in flight. */
export function canSend(availability: HomeAskAvailability, question: string, turns: readonly AskTurn[]): boolean {
  return availability.kind === "ready" && question.trim() !== "" && !turns.some((t) => t.state === "asking");
}

/** Suggestions show only on an empty, usable box with no conversation open. */
export function showSuggestions(availability: HomeAskAvailability, turns: readonly AskTurn[]): boolean {
  return availability.kind === "ready" && turns.length === 0;
}

/**
 * How the welcome card reads around the box. The picked mockup keeps the
 * greeting's line over an open answer, and Edit home lives in the top bar
 * now, so both stay; only the quiet "Shown to everyone" footnote steps aside
 * while a conversation is open.
 */
export function bannerChrome(conversationOpen: boolean): { body: boolean; foot: boolean; edit: boolean } {
  return { body: true, foot: !conversationOpen, edit: true };
}

/** One source row under the answer, by name. */
export interface SourceCard {
  docId: string;
  title: string;
  /** The folders it sits in ("HR · Policies"), or null at the root or when unknown. */
  place: string | null;
  badge: { label: string; tone: "approved" | "approved-text" | "live" };
  /** The sections the answer used (#204): shown beside the card on hover, under it on a tap. Empty for a page cited whole. */
  sections: CitedSection[];
}

/** A cited note's approval as `GET /api/notes/:id/approval` gave it (only `status` is read). */
export type LiveApproval = "approved" | "draft" | "none";

/** At most this many approval look-ups per answer, one per approved card. */
export const APPROVAL_LOOKUP_CAP = 8;

/**
 * Which cards need their live approval looked up for THIS answer: approved
 * ones not already asked about for it, in order, and never more than the cap
 * across the whole answer (`asked` is every id already looked up for it, so a
 * second pass fills only what room is left). A card read as live text needs
 * none. Statuses never carry over from an earlier answer: the note may have
 * been approved or edited since.
 */
export function approvalLookups(cards: readonly SourceCard[], asked: ReadonlySet<string>): string[] {
  const room = APPROVAL_LOOKUP_CAP - asked.size;
  if (room <= 0) return [];
  return cards
    .filter((c) => c.badge.tone !== "live" && !asked.has(c.docId))
    .slice(0, room)
    .map((c) => c.docId);
}

/** The id of the turn whose sources are shown (the newest answered one), or null. */
export function latestAnswerId(turns: readonly AskTurn[]): number | null {
  for (let i = turns.length - 1; i >= 0; i--) {
    const t = turns[i];
    if (t.state === "answered" && t.reply) return t.id;
  }
  return null;
}

/**
 * The cards, numbered in the server's order. A page shows by its filename
 * stem, as everywhere in the UI (from the vault's tree, else the citation's
 * `relPath`; never the server's `title`); its folders come from the same path.
 * Approved text read → "Approved", or "Approved text used" once the note's
 * own approval says its live text has moved on since (`draft`), so the
 * answer came from the older approved version; a note with no approval was
 * read as it stands → "Not approved".
 */
export function sourceCards(
  citations: readonly AskCitation[],
  notes: readonly HomeAskNote[],
  live: Readonly<Record<string, LiveApproval>> = {},
): SourceCard[] {
  const seen = new Set<string>();
  const out: SourceCard[] = [];
  for (const c of citations) {
    if (!c || typeof c.docId !== "string" || seen.has(c.docId)) continue;
    seen.add(c.docId);
    const path = notes.find((n) => n.docId === c.docId)?.path ?? (typeof c.relPath === "string" ? c.relPath : "");
    const folders = path.split("/").slice(0, -1).filter((s) => s !== "");
    out.push({
      docId: c.docId,
      title: noteLabel(path) || "A note",
      place: folders.length ? folders.join(" · ") : null,
      badge: !c.approved
        ? { label: "Not approved", tone: "live" }
        : live[c.docId] === "draft"
          ? { label: "Approved text used", tone: "approved-text" }
          : { label: "Approved", tone: "approved" },
      sections: citedSections(c),
    });
  }
  return out;
}

/**
 * The small line over an answer: "Peekaboo · from 1 approved page". A source
 * read as approved text (including "Approved text used") counts as approved;
 * a mix says how many of them were. No sources, no line.
 */
export function answerByline(helperName: string, cards: readonly SourceCard[]): string | null {
  if (cards.length === 0) return null;
  const n = cards.length;
  const approved = cards.filter((c) => c.badge.tone !== "live").length;
  const pages = (k: number) => `${k} ${k === 1 ? "page" : "pages"}`;
  const from =
    approved === n ? `from ${n} approved ${n === 1 ? "page" : "pages"}` : approved === 0 ? `from ${pages(n)}` : `from ${pages(n)}, ${approved} approved`;
  return `${helperName} · ${from}`;
}

/** One run of an answer as drawn. */
export type AnswerPart =
  | { kind: "text"; text: string; bold: boolean }
  /** A `[[wikilink]]`: opens `docId` when it resolves, else drawn as plain text. */
  | { kind: "link"; label: string; docId: string | null };

/**
 * The answer as text: `[[wikilinks]]` open the note they name, `**bold**` is
 * bold, nothing else is markup. No source numbers: sources are listed by name
 * under the answer (the owner's pick).
 */
export function answerParts(text: string, notes: readonly HomeAskNote[]): AnswerPart[] {
  const out: AnswerPart[] = [];
  for (const p of splitWikilinks(text)) {
    if (p.type === "text") {
      for (const b of boldParts(p.text)) out.push({ kind: "text", text: b.text, bold: b.bold });
      continue;
    }
    const hit = resolveWikilink(notes, p.target);
    out.push({ kind: "link", label: p.label, docId: hit?.docId ?? null });
  }
  return out;
}

/** The sources to show beside the conversation: the newest answered turn's. */
export function latestCitations(turns: readonly AskTurn[]): AskCitation[] {
  for (let i = turns.length - 1; i >= 0; i--) {
    const t = turns[i];
    if (t.state === "answered" && t.reply) return t.reply.citations ?? [];
  }
  return [];
}
