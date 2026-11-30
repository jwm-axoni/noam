import { describe, expect, it } from "vitest";
import type { NoteVerification } from "../../lib/verificationTypes";
import {
  badgeFor,
  bylineAuthor,
  editConfirmText,
  editVerifiedFor,
  longDate,
  recheckAfterDone,
  verificationErrorText,
  verifiedLockUi,
  verifiedTooltip,
} from "../verificationModel";
import { iconSaveError } from "../iconModel";
import { moveErrorText } from "../viewsModel";
import { fileErrorText } from "../inboxModel";

// The verified lock (picked option A, docs/design/verified-lock/): the byline, the tooltip,
// the Edit / Done button and what the confirm says. The server decides `locked`.

const NOW = Date.parse("2026-11-29T12:00:00Z");

function view(over: Partial<NoteVerification> = {}): NoteVerification {
  return {
    governed: true,
    locked: true,
    reviewer: "Priya Nair",
    owner: { userId: "u-priya", name: "Priya Nair" },
    verifiedBy: "Priya Nair",
    canEdit: true,
    effective: {
      source: "vault",
      mode: "recurring",
      reviewIntervalDays: 180,
      verifiers: [],
      reviewer: { kind: "owner" },
      state: "fresh",
      reasons: [],
      lastReviewedAt: "2026-11-06T10:00:00Z",
      reviewDueAt: "2027-05-06T10:00:00Z",
    },
    pageRule: null,
    typeRule: null,
    lifecycle: null,
    canEditRule: false,
    canTurnOff: false,
    canVerify: true,
    canApprove: false,
    canRetire: false,
    ...over,
  };
}

describe("verified lock: the byline", () => {
  it("names the owner with initials, or nobody", () => {
    expect(bylineAuthor(view())).toEqual({ id: "u-priya", name: "Priya Nair", initials: "PN" });
    expect(bylineAuthor(view({ owner: null }))).toBeNull();
    expect(bylineAuthor(view({ owner: { userId: "x", name: "  " } }))).toBeNull();
    expect(bylineAuthor(null)).toBeNull();
  });

  it("dates the tooltip with the year, says who verified it and the next check", () => {
    expect(longDate("2026-11-06T10:00:00Z")).toBe("Nov 6, 2026");
    expect(longDate("nope")).toBeNull();
    expect(verifiedTooltip(view(), null, NOW)).toEqual({
      title: "Verified Nov 6, 2026",
      detail: "by Priya Nair · next check May 6, 2027",
      hint: "Click for details",
    });
    const noDue = view({ verifiedBy: null, effective: { ...view().effective!, reviewDueAt: null } });
    expect(verifiedTooltip(noDue, null, NOW)?.detail).toBeNull();
    // A newer approval of the live text dates it.
    const approval = { status: "approved", approvedAt: "2026-11-20T09:00:00Z" } as never;
    expect(verifiedTooltip(view(), approval, NOW)?.title).toBe("Verified Nov 20, 2026");
    expect(verifiedTooltip(view({ effective: { ...view().effective!, lastReviewedAt: null } }), null, NOW)).toBeNull();
  });

  it("says Changed since verified · waiting on the reviewer for an edit sent back, In review otherwise", () => {
    const sentBack = view({
      locked: false,
      effective: { ...view().effective!, state: "in_review" },
      lifecycle: { state: "in_review", revision: null, message: "Edited after it was verified", setBy: "u-dana", setAt: "2026-11-29T11:00:00Z", origin: "edited_after_verified" },
    });
    expect(badgeFor(sentBack, null, NOW)).toEqual({ tone: "changed", label: "Changed since verified · waiting on Priya Nair" });
    expect(badgeFor({ ...sentBack, reviewer: null }, null, NOW)?.label).toBe("Changed since verified · waiting on a reviewer");
    const asked = { ...sentBack, lifecycle: { ...sentBack.lifecycle!, origin: null } };
    expect(badgeFor(asked, null, NOW)).toEqual({ tone: "in_review", label: "In review" });
    expect(badgeFor(view(), null, NOW)?.tone).toBe("verified");
  });
});

describe("verified lock: Edit and Done", () => {
  it("locks a locked page until Edit, and offers Edit only to an editor", () => {
    expect(verifiedLockUi(view(), false)).toEqual({ readOnly: true, button: "edit" });
    expect(verifiedLockUi(view({ canEdit: false }), false)).toEqual({ readOnly: true, button: null });
    expect(verifiedLockUi(view({ locked: false }), false)).toEqual({ readOnly: false, button: null });
    expect(verifiedLockUi(view({ locked: undefined }), false)).toEqual({ readOnly: false, button: null });
    expect(verifiedLockUi(null, false)).toEqual({ readOnly: false, button: null });
  });

  it("after Edit the page is editable with Done, whether or not it is still locked", () => {
    expect(verifiedLockUi(view(), true)).toEqual({ readOnly: false, button: "done" });
    expect(verifiedLockUi(view({ locked: false }), true)).toEqual({ readOnly: false, button: "done" });
  });

  it("the confirm names who the change goes to", () => {
    expect(editConfirmText(view())).toEqual({
      title: "Edit a verified page?",
      body: 'Your changes go to Priya Nair for review. Until they\'re verified, the page shows "Changed since verified".',
    });
    expect(editConfirmText(view({ reviewer: null })).body).toContain("go to a reviewer for review");
  });

  it("a server refusal of a locked page reads as a person would act on it", () => {
    const e = { status: 409, body: { code: "verified_locked", error: "This page is verified. Pass editVerified: true …" } };
    const said = "This page is verified. Open it and choose Edit to change it.";
    const onPage = "This page is verified. Choose Edit at the top of the page to change it.";
    // The open page points at its own Edit button; anything else has to be opened first.
    expect(verificationErrorText(e)).toBe(onPage);
    expect(iconSaveError(e, "open")).toBe(onPage);
    expect(iconSaveError(e)).toBe(said);
    expect(moveErrorText("verified_locked")).toBe(said);
    expect(fileErrorText(e)).toBe(said);
  });

  it("only the page unlocked with Edit sends editVerified", () => {
    expect(editVerifiedFor("a", "a")).toBe(true);
    expect(editVerifiedFor("a", "b")).toBe(false);
    expect(editVerifiedFor("a", null)).toBe(false);
    expect(editVerifiedFor("a", undefined)).toBe(false);
  });

  it("Done right after a change reads the verification again after the server's window", () => {
    expect(recheckAfterDone("x", "x")).toEqual([0]);
    expect(recheckAfterDone("x", "xy")).toEqual([0, 2500]);
    expect(recheckAfterDone(null, "xy")).toEqual([0]);
    expect(recheckAfterDone("x", null)).toEqual([0]);
  });
});
