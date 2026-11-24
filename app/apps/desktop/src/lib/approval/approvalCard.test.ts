import { describe, expect, it } from "vitest";
import {
  approvalCardAvailable,
  approvalCardModel,
  approvedPreviewLabel,
  approveFailureMessage,
  formatApprovedDate,
  REVISION_CONFLICT_MESSAGE,
  shortRevision,
  type NoteApprovalStatus,
} from "./approvalCard";

const REV_A = "3fa2c81d9e0b47a6c5d4e3f2a1b0c9d8e7f6a5b4c3d2e1f0a9b8c7d6e5f4a3b2";
const REV_B = "9b1d44e0c2a85f3716d0e4b9a7c6f5e4d3c2b1a0f9e8d7c6b5a4f3e2d1c0b9a8";
const OPTS = { now: new Date("2026-11-24T12:00:00Z"), locale: "en-US", timeZone: "UTC" };

const base: NoteApprovalStatus = {
  status: "draft",
  approvedRevision: REV_A,
  approvedAt: "2026-11-18T15:30:00.000Z",
  approvedBy: { id: "u1", name: "Maya Okafor" },
  liveRevision: REV_B,
  canApprove: true,
};

const text = (m: { meta: { text: string }[] }) => m.meta.map((p) => p.text).join("");

describe("approvalCardModel", () => {
  it("draft: amber chip, the mockup's meta line with the changed-since sentence, both buttons for an approver", () => {
    const m = approvalCardModel(base, null, OPTS);
    expect(m.tone).toBe("draft");
    expect(m.chip).toBe("Draft ahead of approved");
    expect(text(m)).toBe(
      "Approved revision 3fa2c81 by Maya Okafor, Nov 18. This page has changed since then.",
    );
    expect(m.meta.filter((p) => p.mono)).toEqual([{ text: "3fa2c81", mono: true }]);
    expect(m.showApprove).toBe(true);
    expect(m.showViewApproved).toBe(true);
  });

  it("approved: green chip, no changed-since sentence, only View approved even for an approver", () => {
    const m = approvalCardModel({ ...base, status: "approved", liveRevision: REV_A }, null, OPTS);
    expect(m.tone).toBe("approved");
    expect(m.chip).toBe("Approved");
    expect(text(m)).toBe("Approved revision 3fa2c81 by Maya Okafor, Nov 18.");
    expect(m.showApprove).toBe(false);
    expect(m.showViewApproved).toBe(true);
  });

  it("none: neutral chip, the never-approved sentence, only Approve this revision", () => {
    const m = approvalCardModel(
      { ...base, status: "none", approvedRevision: null, approvedAt: null, approvedBy: null },
      null,
      OPTS,
    );
    expect(m.tone).toBe("none");
    expect(m.chip).toBe("Not approved");
    expect(text(m)).toBe("No revision of this page has been approved.");
    expect(m.showApprove).toBe(true);
    expect(m.showViewApproved).toBe(false);
  });

  it("a viewer who cannot approve gets no Approve button in any state", () => {
    const viewer = { ...base, canApprove: false };
    expect(approvalCardModel(viewer, null, OPTS).showApprove).toBe(false);
    expect(approvalCardModel({ ...viewer, status: "approved" }, null, OPTS).showApprove).toBe(false);
    const none = approvalCardModel(
      { ...viewer, status: "none", approvedRevision: null, approvedAt: null, approvedBy: null },
      null,
      OPTS,
    );
    expect(none.showApprove).toBe(false);
    expect(none.showViewApproved).toBe(false);
    // View approved stays for a reader.
    expect(approvalCardModel(viewer, null, OPTS).showViewApproved).toBe(true);
  });

  it("the editor's own revision decides approved versus draft when it is known", () => {
    // Server still says approved, but this editor has moved on.
    const ahead = approvalCardModel({ ...base, status: "approved", liveRevision: REV_A }, REV_B, OPTS);
    expect(ahead.tone).toBe("draft");
    expect(ahead.showApprove).toBe(true);
    // Server says draft, but this editor shows exactly the approved text.
    const same = approvalCardModel(base, REV_A, OPTS);
    expect(same.tone).toBe("approved");
    expect(same.showApprove).toBe(false);
  });

  it("a deleted approver or a nameless one drops the by-clause instead of inventing a name", () => {
    expect(text(approvalCardModel({ ...base, approvedBy: null }, null, OPTS))).toBe(
      "Approved revision 3fa2c81, Nov 18. This page has changed since then.",
    );
    expect(
      text(approvalCardModel({ ...base, status: "approved", approvedBy: { id: "u1", name: " " } }, null, OPTS)),
    ).toBe("Approved revision 3fa2c81, Nov 18.");
  });
});

describe("approval card helpers", () => {
  it("shortRevision is the first 7 hex characters", () => {
    expect(shortRevision(REV_A)).toBe("3fa2c81");
  });

  it("formatApprovedDate adds the year only when it is not the current one, and is null for junk", () => {
    expect(formatApprovedDate("2026-11-18T15:30:00.000Z", OPTS)).toBe("Nov 18");
    expect(formatApprovedDate("2025-11-18T15:30:00.000Z", OPTS)).toBe("Nov 18, 2025");
    expect(formatApprovedDate("not a date", OPTS)).toBeNull();
    expect(formatApprovedDate(null, OPTS)).toBeNull();
  });

  it("approvalCardAvailable needs sync on, a session and a doc id", () => {
    expect(approvalCardAvailable({ syncEnabled: true, signedIn: true, docId: "d1" })).toBe(true);
    expect(approvalCardAvailable({ syncEnabled: false, signedIn: true, docId: "d1" })).toBe(false);
    expect(approvalCardAvailable({ syncEnabled: true, signedIn: false, docId: "d1" })).toBe(false);
    expect(approvalCardAvailable({ syncEnabled: true, signedIn: true, docId: null })).toBe(false);
  });

  it("approveFailureMessage maps a 409 to the review-again sentence and keeps other server messages", () => {
    expect(approveFailureMessage({ status: 409, code: "revision_conflict" })).toBe(REVISION_CONFLICT_MESSAGE);
    expect(approveFailureMessage({ status: 409, code: "content_not_on_server" })).toContain(
      "not finished syncing",
    );
    expect(approveFailureMessage({ status: 500, message: "boom" })).toBe("boom");
    expect(approveFailureMessage({})).toBe("Could not approve this page.");
  });

  it("approvedPreviewLabel names the short revision", () => {
    expect(approvedPreviewLabel(REV_A)).toBe("Viewing approved revision 3fa2c81 — read-only");
  });
});
