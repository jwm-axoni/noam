// The Inbox (picked option A, "one Inbox with To sort and To approve chips"):
// pure decisions, no DOM, no fetch. Two reads feed it: the "To sort" list
// (`GET /api/vaults/:vaultId/to-sort`, this person's new pages with no type)
// and the Needs review feed (`GET /api/orgs/:orgId/needs-review`, pages waiting
// on their approval or their check). This is how the two read as one list.

import { noteLabel } from "../lib/notePath";
import type { NeedsReviewItem, ToSortItem, ToSortList, TypeSuggestion } from "../lib/reviewTypes";
import { relativeTime } from "./homeModel";
import { itemLabel, reasonLines, ruleLine, statePill, itemTeam, type PillTone } from "./reviewModel";
import { verifiedLockedText } from "./verificationModel";
import { inboxRenamed } from "./renameReviewModel";

export type InboxTab = "all" | "sort" | "approve";

export const INBOX_TABS: readonly { tab: InboxTab; label: string }[] = [
  { tab: "all", label: "All" },
  { tab: "sort", label: "To sort" },
  { tab: "approve", label: "To approve" },
];

export type InboxRow = { kind: "sort"; key: string; item: ToSortItem } | { kind: "review"; key: string; item: NeedsReviewItem };

export interface InboxCounts {
  all: number;
  sort: number;
  approve: number;
}

/** The chip numbers. A page in both reads is counted once in All (it draws as one row). */
export function inboxCounts(sort: Pick<ToSortList, "items" | "total"> | null, review: { items: readonly NeedsReviewItem[]; total: number } | null): InboxCounts {
  const s = sort?.total ?? 0;
  const a = review?.total ?? 0;
  const inReview = new Set((review?.items ?? []).map((i) => i.docId));
  const both = (sort?.items ?? []).filter((i) => inReview.has(i.docId)).length;
  return { all: Math.max(0, s + a - both), sort: s, approve: a };
}

/**
 * The number on the sidebar's Inbox row: what is waiting to be approved or
 * checked, the To approve chip's own count. Pages to sort are not in it (the
 * owner's call, 2026-11-27): they are the person's own new pages, and someone
 * who uses no types would carry a number that never goes down. Null until the
 * review feed is in.
 */
export function inboxBadge(reviewTotal: number | null): number | null {
  return reviewTotal;
}

/**
 * Someone asked for this version to be approved. Told by the request, not the
 * state: a page that went stale keeps that state while its request stands.
 */
export function isSent(item: NeedsReviewItem): boolean {
  return item.state === "in_review" || !!item.request;
}

/** When a row happened, for "10m ago" and for the order of All. */
export function rowTime(row: InboxRow): string | null {
  if (row.kind === "sort") return row.item.createdAt;
  return row.item.request?.at ?? row.item.since ?? row.item.lastEditedAt ?? null;
}

const ms = (iso: string | null) => {
  const t = iso ? Date.parse(iso) : Number.NaN;
  return Number.isNaN(t) ? 0 : t;
};

/**
 * The rows a chip shows. "To sort" keeps the server's order (newest first).
 * "To approve" is what was sent for approval, then what is only due a check,
 * each in the server's order. "All" is what is new, newest first
 * (pages to sort and pages sent for approval), then the pages that are only
 * due a check, in the server's order (overdue first). A page that waits on an
 * approval is one row, the approval's: filing it can wait until it is published.
 */
export function inboxRows(sort: readonly ToSortItem[], review: readonly NeedsReviewItem[], tab: InboxTab): InboxRow[] {
  const reviewRows: InboxRow[] = review.map((item) => ({ kind: "review", key: `r:${item.docId}`, item }));
  const sortRows: InboxRow[] = sort.map((item) => ({ kind: "sort", key: `s:${item.docId}`, item }));
  if (tab === "sort") return sortRows;
  const sent = reviewRows.filter((r) => r.kind === "review" && isSent(r.item));
  const checks = reviewRows.filter((r) => r.kind === "review" && !isSent(r.item));
  if (tab === "approve") return [...sent, ...checks];
  const inReview = new Set(review.map((i) => i.docId));
  const fresh = [...sortRows.filter((r) => !inReview.has(r.item.docId)), ...sent]
    .map((row, i) => ({ row, i, t: ms(rowTime(row)) }))
    .sort((a, b) => b.t - a.t || a.i - b.i)
    .map((x) => x.row);
  return [...fresh, ...checks];
}

export function rowDocId(row: InboxRow): string {
  return row.item.docId;
}

export function rowTitle(row: InboxRow): string {
  return row.kind === "sort" ? noteLabel(row.item.relPath) : itemLabel(row.item);
}

export function rowWhen(row: InboxRow, now: number): string {
  return relativeTime(rowTime(row), now);
}

/** A type as it reads on screen: its own name, capitalised ("doc" is "Doc"). Filing still writes the value pages use. */
export function typeShown(type: string): string {
  const t = type.trim();
  return t === "" ? t : t[0].toUpperCase() + t.slice(1);
}

/** "a Meeting", "an Invoice": the article a type's name takes. */
export function withArticle(type: string): { article: "a" | "an"; type: string } {
  return { article: /^[aeiou]/i.test(type.trim()) ? "an" : "a", type };
}

/** What the strip under a "To sort" row says. */
export function suggestionWords(s: TypeSuggestion | null): { lead: string; type: string } | null {
  if (!s) return null;
  const { article, type } = withArticle(typeShown(s.type));
  return { lead: `Looks like ${article}`, type };
}

/** Why Noam suggests the type, for the strip's tooltip. */
export function suggestionWhy(s: TypeSuggestion): string {
  const type = typeShown(s.type);
  if (s.why === "properties") return `It has some of the properties a ${type} page has.`;
  if (s.why === "tag") return `One of its tags is the name of the ${type} type.`;
  return `Its name mentions ${type}.`;
}

/** The types the Change menu offers: the suggested one first, then the rest in the server's order. */
export function typeChoices(types: readonly string[], suggested: string | null): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const t of suggested ? [suggested, ...types] : types) {
    const k = t.trim().toLowerCase();
    if (k === "" || seen.has(k)) continue;
    seen.add(k);
    out.push(t);
  }
  return out;
}

/** What a "To approve" row's strip offers. */
export type ReviewStrip =
  /** `stillAccurate`: a rename sent it back under a recurring check, so the reviewer confirms it rather than publishing a version. */
  | { kind: "waiting"; stillAccurate?: true }
  | { kind: "in_review" }
  | { kind: "check"; pill: { label: string; tone: PillTone } };

export function reviewStrip(item: NeedsReviewItem, now: number): ReviewStrip {
  if (isSent(item)) {
    // A rename under a recurring check is ended by "Still accurate", whose gate the server sends as `canConfirm`.
    if (inboxRenamed(item) && item.mode === "recurring" && item.canConfirm !== undefined) {
      return item.canConfirm ? { kind: "waiting", stillAccurate: true } : { kind: "in_review" };
    }
    return item.canApprove ? { kind: "waiting" } : { kind: "in_review" };
  }
  return { kind: "check", pill: statePill(item, now) };
}

/** The line under a review row's title: who sent it and what they said, else why it is here. */
export function reviewSummary(item: NeedsReviewItem, now: number): string {
  if (isSent(item)) {
    const renamed = inboxRenamed(item);
    if (renamed) return `${renamed.who} renamed it from ${renamed.from}.`;
    const who = item.request?.by?.trim() || "Someone";
    const said = item.request?.message?.trim();
    return said ? `${who} sent this for approval: “${said}”` : `${who} sent this for approval.`;
  }
  return reasonLines(item, now)
    .map((r) => r.text)
    .join(" ");
}

/** The quiet line under the summary: who asked, else the page's team and rule. */
export function reviewByLine(item: NeedsReviewItem): string | null {
  // A rename's line already names who renamed it (as drawn).
  if (isSent(item)) return inboxRenamed(item) ? null : item.request?.by?.trim() || itemTeam(item);
  return ruleLine(item) ?? itemTeam(item);
}

/** Take a page out of "To sort" locally (after it is filed or left), total included. */
export function withoutSort(list: ToSortList, docId: string): ToSortList {
  if (!list.items.some((i) => i.docId === docId)) return list;
  return { ...list, items: list.items.filter((i) => i.docId !== docId), total: Math.max(0, list.total - 1) };
}

/** After filing under a type nobody had used yet, the menu offers it too. */
export function withType(list: ToSortList, type: string): ToSortList {
  const k = type.trim().toLowerCase();
  return list.types.some((t) => t.trim().toLowerCase() === k) ? list : { ...list, types: [...list.types, type] };
}

type Refusal = { status?: unknown; body?: { code?: unknown } } | null;

// ---- The quiet column (Serenity refresh PR 3b, picked option 2) ----
// A row is its name, ONE reason line and the time; its actions show as text on
// the selected, hovered or focused row (always on touch). The reason line says
// what the strip and the line under the summary said, in one sentence.

/** A piece of the reason line: `strong` is the word that matters (who, the state, the type), `struck` an old name. */
export interface ReasonPart {
  text: string;
  strong?: true;
  struck?: true;
}

const DAY_MS = 86_400_000;

/** "today", "yesterday", "200 days ago": how long ago a page was last checked. */
export function daysAgo(iso: string | null, now: number): string | null {
  const t = iso ? Date.parse(iso) : Number.NaN;
  if (Number.isNaN(t)) return null;
  const days = Math.floor(Math.max(0, now - t) / DAY_MS);
  return days === 0 ? "today" : days === 1 ? "yesterday" : `${days} days ago`;
}

/** Who made a page to sort, as the reason line ends: "You", or the agent "via MCP". */
function sortBy(item: ToSortItem): string {
  return item.by.kind === "agent" ? `${item.by.name} via MCP` : "You";
}

/**
 * The one reason line under a quiet row's name:
 * "Looks like a **Meeting** · You", "No type yet · Docs steward via MCP",
 * "**Priya Nair** sent this for approval", "**In review** · Priya Nair sent this
 * for approval" (when it waits on someone else), "**Mark Kim** renamed it from
 * ~~Old name~~", "**Overdue** · last checked 200 days ago" (a page never checked
 * says its first reason instead). What they said when
 * they sent it follows the sentence; the column cuts the line with an ellipsis.
 */
export function quietReason(row: InboxRow, now: number): ReasonPart[] {
  if (row.kind === "sort") {
    const words = suggestionWords(row.item.suggestion);
    const by = { text: ` · ${sortBy(row.item)}` };
    return words ? [{ text: `${words.lead} ` }, { text: words.type, strong: true }, by] : [{ text: "No type yet" }, by];
  }
  const item = row.item;
  if (isSent(item)) {
    const renamed = inboxRenamed(item);
    if (renamed) return [{ text: renamed.who, strong: true }, { text: " renamed it from " }, { text: renamed.from, struck: true }];
    const who = item.request?.by?.trim() || "Someone";
    const said = item.request?.message?.trim();
    const sent = `sent this for approval${said ? `: “${said}”` : ""}`;
    return reviewStrip(item, now).kind === "waiting"
      ? [{ text: who, strong: true }, { text: ` ${sent}` }]
      : [{ text: "In review", strong: true }, { text: ` · ${who} ${sent}` }];
  }
  // When it was last checked, else why it is here (its first reason, as a clause: "the page changed after it was approved…").
  const checked = daysAgo(item.lastReviewedAt, now);
  const why = reasonLines(item, now)[0].text.replace(/\.$/, "");
  const detail = checked ? `last checked ${checked}` : why[0].toLowerCase() + why.slice(1);
  return [{ text: statePill(item, now).label, strong: true }, { text: ` · ${detail}` }];
}

/**
 * The quiet row's tooltip: everything the old row said that its one line
 * leaves out (the page's first words, why it is due, its team and rule).
 */
export function quietRowTitle(row: InboxRow, now: number): string {
  const parts =
    row.kind === "sort"
      ? [row.item.excerpt?.trim() || null, sortBy(row.item)]
      : [reviewSummary(row.item, now), reviewByLine(row.item)];
  return parts.filter((p): p is string => !!p).join(" · ");
}

/** Where a phone's row menu opens: above or below its button, and from which of its edges. */
export interface MenuPlace {
  up: boolean;
  align: "start" | "end";
}

/**
 * A phone's row menu opens on the side of its button with more room in the window, so it fits (it is never taller
 * than half the window), and never over the button; it lines up with the button's edge nearer the window's middle,
 * so it stays inside the window sideways.
 */
export function phoneMenuPlace(button: { top: number; bottom: number; left: number; right: number }, view: { width: number; height: number }): MenuPlace {
  return {
    up: button.top > view.height - button.bottom,
    align: (button.left + button.right) / 2 <= view.width / 2 ? "start" : "end",
  };
}

/** The arrow keys on the quiet column's tabs (All, To sort, To approve): the tab they move to, or null for any other key. */
export function inboxTabStep(current: InboxTab, key: string): InboxTab | null {
  const tabs = INBOX_TABS.map((t) => t.tab);
  const at = tabs.indexOf(current);
  if (key === "ArrowRight") return tabs[(at + 1) % tabs.length];
  if (key === "ArrowLeft") return tabs[(at - 1 + tabs.length) % tabs.length];
  if (key === "Home") return tabs[0];
  if (key === "End") return tabs[tabs.length - 1];
  return null;
}

/**
 * On a phone (picked option 3, "Peek sheet"), the sidebar's Inbox opens as a
 * bottom sheet over the page that is open, and picking a row closes it. With no
 * page open (Home, settings, the Inbox itself) it is the full-screen list, as
 * before. Serenity only: every other theme keeps the full-screen list.
 */
export function inboxOpensAsSheet(at: { quiet: boolean; phone: boolean; onNote: boolean }): boolean {
  return at.quiet && at.phone && at.onNote;
}

/** What a refused "File it" says. */
export function fileErrorText(error: unknown): string {
  const e = error as Refusal;
  const code = e?.body?.code;
  if (e?.status === 409 && code === "content_not_on_server") return "This page's text hasn't reached the server yet. Open it once, then file it.";
  if (code === "verified_locked") return verifiedLockedText();
  if (e?.status === 409) return "This page's properties are written in a way that can't be changed from here. Open it and set its type there.";
  if (e?.status === 403) return "You can read this page but can't change it.";
  if (e?.status === 404) return "This page is gone.";
  return error instanceof Error ? error.message : String(error);
}

/** What a refused "Approve and publish" says. */
export function approveErrorText(error: unknown): string {
  const e = error as Refusal;
  const code = e?.body?.code;
  if (e?.status === 409 && code === "revision_conflict") return "This page changed just now. Open it to read the newest version, then approve it there.";
  if (e?.status === 409 && code === "content_not_on_server") return "This page's text hasn't reached the server yet. Open it once, then approve it.";
  if (e?.status === 403) return "You can't approve this page.";
  if (e?.status === 404) return "This page is gone.";
  return error instanceof Error ? error.message : String(error);
}

/** What the column says when a chip has nothing. */
export function emptyText(tab: InboxTab, counts: InboxCounts): string {
  if (counts.all === 0) return "You're all caught up.";
  if (tab === "sort") return "Nothing to sort.";
  if (tab === "approve") return "Nothing waiting on you.";
  return "You're all caught up.";
}

/**
 * What the column says when one of its two lists could not be read. A failed
 * read is never shown as an empty Inbox: the chip whose list failed says so,
 * and All says which half is missing.
 */
export function loadErrorText(tab: InboxTab, failed: { sort: boolean; approve: boolean }): string | null {
  const sort = "Couldn't load the pages to sort. Try again in a moment.";
  const approve = "Couldn't load the pages to approve. Try again in a moment.";
  if (tab === "sort") return failed.sort ? sort : null;
  if (tab === "approve") return failed.approve ? approve : null;
  if (failed.sort && failed.approve) return "Couldn't load your Inbox. Try again in a moment.";
  return failed.sort ? sort : failed.approve ? approve : null;
}
