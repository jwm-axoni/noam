// The Needs review inbox (picked option B, list + preview): pure decisions,
// no DOM, no fetch. The list and its counts come from
// `GET /api/orgs/:orgId/needs-review`; this is how they read on screen.

import { noteLabel } from "../lib/notePath";
import type { NeedsReviewCounts, NeedsReviewItem } from "../lib/reviewTypes";

/** What a page is called on screen: its filename stem, as everywhere in the UI. */
export function itemLabel(item: NeedsReviewItem): string {
  return item.relPath ? noteLabel(item.relPath) : item.title;
}

export type ReviewFilter = "all" | "in_review" | "overdue" | "stale" | "unapproved" | "due";

export const REVIEW_CHIPS: readonly { filter: ReviewFilter; label: string }[] = [
  { filter: "all", label: "All" },
  { filter: "in_review", label: "In review" },
  { filter: "overdue", label: "Overdue" },
  { filter: "stale", label: "Stale" },
  { filter: "unapproved", label: "Not approved" },
  { filter: "due", label: "Due soon" },
];

/** The chips to draw: "In review" only while something is in review (most vaults never use approval steps). */
export function visibleChips(counts: NeedsReviewCounts, active: ReviewFilter) {
  return REVIEW_CHIPS.filter((c) => c.filter !== "in_review" || counts.in_review > 0 || active === "in_review");
}

export function chipCount(counts: NeedsReviewCounts, filter: ReviewFilter): number {
  return filter === "all" ? counts.total : counts[filter];
}

export function filterItems(items: readonly NeedsReviewItem[], filter: ReviewFilter): NeedsReviewItem[] {
  return filter === "all" ? [...items] : items.filter((i) => i.state === filter);
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "Nov 2", or "Nov 2, 2025" outside the current year. UTC, so tests are stable. */
export function shortDate(iso: string | null | undefined, now: number): string | null {
  if (!iso) return null;
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return null;
  const d = new Date(t);
  const sameYear = d.getUTCFullYear() === new Date(now).getUTCFullYear();
  return `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}${sameYear ? "" : `, ${d.getUTCFullYear()}`}`;
}

export type PillTone = "in_review" | "overdue" | "stale" | "unapproved" | "due";

/** The coloured state pill: "Overdue", "Stale", "Not approved", "Due Dec 5". */
export function statePill(item: NeedsReviewItem, now: number): { label: string; tone: PillTone } {
  switch (item.state) {
    case "in_review":
      return { label: "In review", tone: "in_review" };
    case "overdue":
      return { label: "Overdue", tone: "overdue" };
    case "stale":
      return { label: "Stale", tone: "stale" };
    case "unapproved":
      return { label: "Not approved", tone: "unapproved" };
    default: {
      const due = shortDate(item.reviewDueAt, now);
      return { label: due ? `Due ${due}` : "Due soon", tone: "due" };
    }
  }
}

const MODE_WORDS: Record<string, string> = { recurring: "Recurring check", approval: "Approval steps" };
const SOURCE_WORDS: Record<string, string> = {
  page: "its own rule",
  type: "its type's rule",
  folder: "its folder's rule",
  vault: "the workspace default",
};

/**
 * How the page stays accurate, for the card's second line: "HR · Approval
 * steps" (its team, then the mode), or "Approval steps · its own rule" when it
 * has no team. Null when the server sent no rule.
 */
export function ruleLine(item: NeedsReviewItem): string | null {
  const mode = item.mode ? MODE_WORDS[item.mode] : undefined;
  if (!mode) return null;
  const team = itemTeam(item);
  if (team) return `${team} · ${mode}`;
  const from = item.ruleSource ? SOURCE_WORDS[item.ruleSource] : undefined;
  return from ? `${mode} · ${from}` : mode;
}

/** The page's folders, for the preview's breadcrumb ("Engineering / Runbooks"). */
export function folderCrumb(relPath: string): string[] {
  const parts = relPath.split("/").filter((p) => p !== "");
  return parts.slice(0, -1);
}

/** Its team: the server's `team` when sent, else the top-level folder, else none. */
export function itemTeam(item: NeedsReviewItem): string | null {
  if (typeof item.team === "string" && item.team.trim() !== "") return item.team;
  if (item.team === null) return null;
  return folderCrumb(item.relPath)[0] ?? null;
}

/**
 * Why a page is in the list, one plain sentence per reason, in the order the
 * server gives them. An unknown reason is skipped rather than shown raw.
 */
export function reasonLines(item: NeedsReviewItem, now: number): { icon: "alert" | "clock" | "shield"; text: string }[] {
  const due = shortDate(item.reviewDueAt, now);
  const lines: { icon: "alert" | "clock" | "shield"; text: string }[] = [];
  for (const r of item.reasons) {
    if (r === "approval_drift") lines.push({ icon: "alert", text: "The page changed after it was approved, and nobody has re-approved it." });
    else if (r === "no_edit") {
      const edited = shortDate(item.lastEditedAt, now);
      lines.push({ icon: "alert", text: edited ? `Nobody has edited it since ${edited}.` : "Nobody has edited it in a long time." });
    } else if (r === "review_overdue") lines.push({ icon: "clock", text: due ? `Its review was due ${due}.` : "Its review is overdue." });
    else if (r === "review_due") lines.push({ icon: "clock", text: due ? `Its review is due ${due}.` : "Its review is due soon." });
    else if (r === "unapproved") lines.push({ icon: "shield", text: "It's in a managed space and hasn't been approved yet." });
    else if (r === "in_review") lines.push({ icon: "shield", text: "Someone asked for this version to be approved." });
  }
  if (lines.length === 0) lines.push({ icon: "clock", text: "It's due for a check." });
  return lines;
}

/** The line under the preview's title: "since Nov 2 · approved Sep 22 by Maya Chen · last checked Aug 12". */
export function previewMeta(
  item: NeedsReviewItem,
  approval: { approvedAt: string | null; approvedBy: string | null } | null,
  now: number,
): string {
  const parts: string[] = [];
  const since = shortDate(item.since, now);
  if (since) parts.push(`since ${since}`);
  const approvedAt = shortDate(approval?.approvedAt, now);
  if (approvedAt) parts.push(approval?.approvedBy ? `approved ${approvedAt} by ${approval.approvedBy}` : `approved ${approvedAt}`);
  const checked = shortDate(item.lastReviewedAt, now);
  if (checked) parts.push(`last checked ${checked}`);
  return parts.join(" · ");
}

/**
 * Which item to select after one leaves the list (confirmed or snoozed): the
 * one that took its place, else the one before, else none.
 */
export function nextSelection(before: readonly NeedsReviewItem[], removedId: string): string | null {
  const idx = before.findIndex((i) => i.docId === removedId);
  const after = before.filter((i) => i.docId !== removedId);
  if (after.length === 0) return null;
  if (idx < 0) return after[0].docId;
  return (after[idx] ?? after[idx - 1]).docId;
}

/** Take one page out of the feed locally (after an action), counts included. */
export function withoutItem(
  feed: { items: NeedsReviewItem[]; counts: NeedsReviewCounts },
  docId: string,
): { items: NeedsReviewItem[]; counts: NeedsReviewCounts } {
  const gone = feed.items.find((i) => i.docId === docId);
  if (!gone) return feed;
  const counts = { ...feed.counts };
  const k = gone.state as keyof NeedsReviewCounts;
  if (k in counts && k !== "total") counts[k] = Math.max(0, counts[k] - 1);
  counts.total = Math.max(0, counts.total - 1);
  return { items: feed.items.filter((i) => i.docId !== docId), counts };
}

export const SNOOZE_DAYS = [7, 14, 30] as const;

/** What a refused action says. */
export function reviewErrorText(error: unknown): string {
  const e = error as { status?: unknown; body?: { code?: unknown } } | null;
  if (e?.status === 403 && e.body?.code === "no_write_access") {
    return "You can read this page but can't confirm it. Ask someone who can edit it.";
  }
  if (e?.status === 404) return "This page is gone.";
  return error instanceof Error ? error.message : String(error);
}
