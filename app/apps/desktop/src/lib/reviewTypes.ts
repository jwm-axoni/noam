// Wire shapes for the Needs review feed (`GET /api/orgs/:orgId/needs-review`)
// and the review action (`POST /api/notes/:docId/review`).

export type FreshnessState = "in_review" | "overdue" | "stale" | "unapproved" | "due";

export type FreshnessReason = "review_overdue" | "review_due" | "no_edit" | "approval_drift" | "unapproved" | string;

export interface NeedsReviewItem {
  docId: string;
  vaultId: string;
  title: string;
  relPath: string;
  state: FreshnessState | string;
  reasons: FreshnessReason[];
  since: string | null;
  lastReviewedAt: string | null;
  reviewDueAt: string | null;
  /** Optional, newer servers: the start of the live text the caller can read. */
  excerpt?: string | null;
  /** Optional, newer servers: the top-level folder name. */
  team?: string | null;
  lastEditedAt?: string | null;
  /** Optional, newer servers: which rule put it here (page, type, folder, vault) and how it stays accurate. */
  ruleSource?: "page" | "type" | "folder" | "vault" | null;
  mode?: "recurring" | "approval" | "off" | null;
}

export interface NeedsReviewCounts {
  in_review: number;
  overdue: number;
  stale: number;
  unapproved: number;
  due: number;
  total: number;
}

export interface NeedsReviewFeed {
  items: NeedsReviewItem[];
  counts: NeedsReviewCounts;
  truncated: boolean;
}

export type ReviewAction = { action: "still_accurate" } | { action: "snooze"; days: number };
