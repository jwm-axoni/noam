import type pg from "pg";
import { pool as defaultPool } from "../db/pool.js";
import { BRAND_NAME } from "../brand.js";
import { currentApprovalSummary } from "../approvals/store.js";
import { revisionOf } from "../mcp/doc-writer.js";

type Queryable = Pick<pg.Pool, "query">;

/**
 * The verification stamp every export carries: where the page stands in
 * review at the moment it leaves Noam, and who took it out when. A file that
 * travels by email has no other way to say "this was approved" or "this was
 * overdue for review", so the line goes at the top of the page and, in Word
 * and PDF, in the footer of every page too.
 *
 * Status precedence: approved (the live text IS the approved text) beats
 * reviewed; anything the freshness sweep holds as overdue/stale/unapproved is
 * "Needs review"; an approval the text has moved away from is a draft.
 */
export type StampStatus = "approved" | "reviewed" | "needs_review" | "draft" | "unverified";

export interface ExportStamp {
  status: StampStatus;
  /** "Approved", "Reviewed", "Needs review", "Draft", "Not verified". */
  label: string;
  /** e.g. "Approved by Dana Ruiz on Mar 8, 2026". */
  detail: string;
  /** e.g. "Exported from Noam on Nov 25, 2026 by Sam Owner". */
  exported: string;
}

const LABEL: Record<StampStatus, string> = {
  approved: "Approved",
  reviewed: "Reviewed",
  needs_review: "Needs review",
  draft: "Draft",
  unverified: "Not verified",
};

/** A valid IANA zone name, else UTC. Never throws. */
export function safeTimeZone(tz: string | undefined | null): string {
  if (!tz || tz.length > 64) return "UTC";
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return tz;
  } catch {
    return "UTC";
  }
}

export function formatDay(at: Date | string, timeZone: string): string {
  const d = typeof at === "string" ? new Date(at) : at;
  return new Intl.DateTimeFormat("en-US", { timeZone, month: "short", day: "numeric", year: "numeric" }).format(d);
}

const NEEDS_REVIEW = new Set(["overdue", "stale", "unapproved"]);

export async function stampFor(
  docId: string,
  liveText: string,
  exporter: { name: string | null },
  opts: { timeZone: string; now?: Date; db?: Queryable },
): Promise<ExportStamp> {
  const db = opts.db ?? defaultPool;
  const tz = opts.timeZone;
  const approval = await currentApprovalSummary(docId, db);
  const fresh = await db.query<{ state: string }>(
    "SELECT state FROM note_freshness WHERE doc_id = $1",
    [docId],
  );
  const review = await db.query<{ created_at: Date; name: string | null; revision: string | null }>(
    `SELECT r.created_at, u.name, r.revision
       FROM note_reviews r LEFT JOIN "user" u ON u.id = r.user_id
      WHERE r.doc_id = $1 AND r.action = 'still_accurate'
      ORDER BY r.id DESC LIMIT 1`,
    [docId],
  );
  const state = fresh.rows[0]?.state ?? null;
  const lastReview = review.rows[0] ?? null;
  const liveRevision = revisionOf(liveText);
  const approvedLive = approval !== null && approval.revision === liveRevision;

  // A name is one line of plain text here: a newline in it must not end the
  // Markdown stamp quote and start a forged one.
  const by = (name: string | null | undefined) => {
    const clean = (name ?? "").replace(/[\u0000-\u001f\u007f\u2028\u2029\s]+/g, " ").trim();
    return clean ? ` by ${clean}` : "";
  };
  // "Still accurate" after the last approval outranks that approval's drift,
  // but only for the text the reviewer actually confirmed: the review stores
  // that text's revision, and an edit since then is not reviewed.
  const reviewedSince =
    lastReview !== null &&
    lastReview.revision === liveRevision &&
    (approval === null || new Date(lastReview.created_at) > new Date(approval.approvedAt));
  let status: StampStatus;
  let detail: string;
  if (approvedLive && approval) {
    status = state && NEEDS_REVIEW.has(state) ? "needs_review" : "approved";
    detail = `Approved${by(approval.approvedBy?.name)} on ${formatDay(approval.approvedAt, tz)}`;
    if (status === "needs_review") detail += ", now due for review";
  } else if (state && NEEDS_REVIEW.has(state)) {
    status = "needs_review";
    detail = lastReview
      ? `Last reviewed${by(lastReview.name)} on ${formatDay(lastReview.created_at, tz)}`
      : approval
        ? `Edited since it was approved on ${formatDay(approval.approvedAt, tz)}`
        : "Never reviewed";
  } else if (reviewedSince && lastReview) {
    status = "reviewed";
    detail = `Reviewed${by(lastReview.name)} on ${formatDay(lastReview.created_at, tz)}`;
  } else if (approval) {
    status = "draft";
    detail = `Edited since it was approved on ${formatDay(approval.approvedAt, tz)}`;
  } else if (lastReview) {
    status = "unverified";
    detail = `Edited since it was last reviewed on ${formatDay(lastReview.created_at, tz)}`;
  } else {
    status = "unverified";
    detail = "This page has not been reviewed or approved";
  }
  return {
    status,
    label: LABEL[status],
    detail,
    exported: `Exported from ${BRAND_NAME} on ${formatDay(opts.now ?? new Date(), tz)}${by(exporter.name)}`,
  };
}

/**
 * The stamp as a bold lead plus the rest, without saying the status twice:
 * "Approved" + " by Dana Ruiz on Mar 8, 2026", but "Needs review" + " · Never reviewed".
 */
export function stampParts(s: ExportStamp): { lead: string; rest: string } {
  if (s.detail.startsWith(s.label)) return { lead: s.label, rest: s.detail.slice(s.label.length) };
  return { lead: s.label, rest: ` · ${s.detail}` };
}

/** The one-line form, used in footers and document properties. */
export function stampLine(s: ExportStamp): string {
  const { lead, rest } = stampParts(s);
  return `${lead}${rest}. ${s.exported}.`;
}
