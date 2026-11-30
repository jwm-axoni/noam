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
  /** Optional, newer servers: whether this person may approve the page (an owner, an admin or a named verifier). */
  canApprove?: boolean;
  /** Newer servers, on a page a rename sent back under a recurring check: whether this person may end it with "Still accurate". */
  canConfirm?: boolean;
  /** Optional, newer servers: who asked for this version to be approved, while the request stands. */
  request?: {
    by: string | null;
    at: string;
    message: string | null;
    /** The page's path before a rename sent it back to review (newer servers). */
    renamedFrom?: string | null;
    /** Who made that rename (on a stacked review, not always who it is waiting on) and when. */
    renamedBy?: string | null;
    renamedAt?: string | null;
  } | null;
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

// ---- The Inbox's "To sort" (`GET /api/vaults/:vaultId/to-sort`) ------------

/** Why a type is suggested: the page fills its properties, carries its name as a tag, or has it in its name. */
export interface TypeSuggestion {
  type: string;
  why: "properties" | "tag" | "name";
}

/** A new page with no type, made by this person or one of their agents. */
export interface ToSortItem {
  docId: string;
  vaultId: string;
  relPath: string;
  excerpt: string | null;
  createdAt: string;
  by: { kind: "you" } | { kind: "agent"; name: string; color: string };
  suggestion: TypeSuggestion | null;
}

export interface ToSortList {
  items: ToSortItem[];
  total: number;
  truncated: boolean;
  /** Every type a page can be filed under: the set-up ones, then the ones pages already say. */
  types: string[];
}
