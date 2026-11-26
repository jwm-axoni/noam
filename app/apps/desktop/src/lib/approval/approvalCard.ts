// The Approval card's decisions, as arithmetic: which chip, which sentence and
// which buttons follow from the server's status payload. Pure so it runs under
// vitest in Node; `ApprovalCard.tsx` only paints what this returns.

/** `GET /api/notes/:id/approval`, as the server sends it. */
export interface NoteApprovalStatus {
  status: "approved" | "draft" | "none";
  /** sha256 of the approved markdown; null when nothing was ever approved. */
  approvedRevision: string | null;
  approvedAt: string | null;
  /** Null once the approving account is gone. */
  approvedBy: { id: string; name: string | null } | null;
  /** sha256 of the server's live text; null while it has none yet. */
  liveRevision: string | null;
  /** Owner/admin who can read the note: the same gate the approve POST applies. */
  canApprove: boolean;
  /** The approved markdown. Present only when asked for with `?content=1`. */
  content?: string;
}

export type ApprovalTone = "approved" | "draft" | "none";

export interface ApprovalMetaPart {
  text: string;
  /** Render in the monospace face (the short revision). */
  mono?: boolean;
}

export interface ApprovalCardModel {
  tone: ApprovalTone;
  chip: string;
  meta: ApprovalMetaPart[];
  showApprove: boolean;
  showViewApproved: boolean;
}

export const APPROVE_LABEL = "Approve this revision";
export const APPROVE_BLOCKED_HINT = "Close the read-only preview to approve the live text.";
export const VIEW_APPROVED_LABEL = "View approved";
export const HIDE_APPROVED_LABEL = "Hide approved";

export const REVISION_CONFLICT_MESSAGE =
  "This page changed while you were reviewing it. Review the latest text and approve again.";
export const CONTENT_NOT_ON_SERVER_MESSAGE =
  "This page has not finished syncing to the server yet. Approve it once it has.";

/** The first 7 hex characters, the way the card names a revision. */
export function shortRevision(revision: string): string {
  return revision.slice(0, 7);
}

export interface ApprovalFormatOptions {
  now?: Date;
  locale?: string;
  timeZone?: string;
}

/** "Nov 18"; the year is added only when it is not the current one. */
export function formatApprovedDate(
  iso: string | null,
  opts: ApprovalFormatOptions = {},
): string | null {
  if (!iso) return null;
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return null;
  const now = opts.now ?? new Date();
  const yearOf = (d: Date) =>
    new Intl.DateTimeFormat("en-US", { year: "numeric", timeZone: opts.timeZone }).format(d);
  return new Intl.DateTimeFormat(opts.locale, {
    month: "short",
    day: "numeric",
    ...(yearOf(at) === yearOf(now) ? {} : { year: "numeric" }),
    timeZone: opts.timeZone,
  }).format(at);
}

/**
 * The card for one status payload.
 *
 * `editorRevision` is the sha256 of the text in THIS editor, when known. It
 * decides approved-versus-draft ahead of the server's own comparison, because
 * that is the text "Approve this revision" would send; without it the server's
 * `status` stands.
 */
export function approvalCardModel(
  status: NoteApprovalStatus,
  editorRevision: string | null = null,
  opts: ApprovalFormatOptions = {},
): ApprovalCardModel {
  if (status.approvedRevision == null || status.status === "none") {
    return {
      tone: "none",
      chip: "Not approved",
      meta: [{ text: "No revision of this page has been approved." }],
      showApprove: status.canApprove,
      showViewApproved: false,
    };
  }

  const matches =
    editorRevision != null
      ? editorRevision === status.approvedRevision
      : status.status === "approved";
  const name = status.approvedBy?.name?.trim() || null;
  const date = formatApprovedDate(status.approvedAt, opts);
  const tail = `${name ? ` by ${name}` : ""}${date ? `, ${date}` : ""}.`;
  const meta: ApprovalMetaPart[] = [
    { text: "Approved revision " },
    { text: shortRevision(status.approvedRevision), mono: true },
    { text: matches ? tail : `${tail} This page has changed since then.` },
  ];

  return matches
    ? { tone: "approved", chip: "Approved", meta, showApprove: false, showViewApproved: true }
    : {
        tone: "draft",
        chip: "Draft ahead of approved",
        meta,
        showApprove: status.canApprove,
        showViewApproved: true,
      };
}

/** Whether the card exists at all: only for a note this session syncs to a server. */
export function approvalCardAvailable(input: {
  syncEnabled: boolean;
  signedIn: boolean;
  docId: string | null;
}): boolean {
  return input.syncEnabled && input.signedIn && input.docId != null;
}

/** The inline message for a failed approve, from the server's status + code. */
export function approveFailureMessage(error: {
  status?: number;
  code?: string | null;
  message?: string;
}): string {
  if (error.status === 409 && error.code === "content_not_on_server") {
    return CONTENT_NOT_ON_SERVER_MESSAGE;
  }
  if (error.status === 409) return REVISION_CONFLICT_MESSAGE;
  if (error.status === 403) return "Only a workspace owner or admin can approve this page.";
  return error.message?.trim() || "Could not approve this page.";
}

/** The pill over the read-only overlay while the approved text is showing. */
export function approvedPreviewLabel(revision: string): string {
  return `Viewing approved revision ${shortRevision(revision)} — read-only`;
}

/** `versionPreview.versionId` while the overlay shows the approved text (real ids are positive). */
export const APPROVED_PREVIEW_ID = -1;
