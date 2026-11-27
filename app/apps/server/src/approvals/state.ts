export type ListApproval = "approved" | "draft" | "none";

/**
 * A list item's approval: none without an approval row, approved when the live
 * revision equals the approved one, else draft (an unknown live revision is a
 * draft). Shared by `/notes-list`, `/search` and saved filters, so all three
 * say the same thing.
 */
export function approvalState(approvalRevision: string | null, liveRevision: string | null): ListApproval {
  return approvalRevision === null ? "none" : liveRevision === approvalRevision ? "approved" : "draft";
}
