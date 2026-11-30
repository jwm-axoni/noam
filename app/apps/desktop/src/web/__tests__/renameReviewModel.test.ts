import { describe, expect, it } from "vitest";
import type { NoteLifecycle } from "../../lib/verificationTypes";
import {
  changedText,
  choiceOf,
  inboxRenamed,
  inheritedText,
  RENAME_CHOICES,
  renamedBar,
  renamedFrom,
  renameNote,
  renameReviewLoadError,
  renameReviewSaveError,
  savedText,
  spaceSettingsEntry,
} from "../renameReviewModel";

const lifecycle = (extra: Partial<NoteLifecycle> = {}): NoteLifecycle => ({
  state: "in_review",
  revision: null,
  message: "Renamed after it was verified",
  setBy: "u1",
  setAt: "2026-11-30T15:00:00Z",
  origin: "edited_after_verified",
  renamedFrom: "HR/Your first week.md",
  ...extra,
});

describe("renameReviewModel", () => {
  it("offers two plain choices and maps the stored flag to one", () => {
    expect(RENAME_CHOICES.map((c) => c.label)).toEqual(["Send it back to review", "Keep it verified"]);
    expect(choiceOf({ renamesNeedReview: true })).toBe("review");
    expect(choiceOf({ renamesNeedReview: false })).toBe("keep");
  });

  it("says who changed the setting, and nothing for one never changed", () => {
    expect(changedText({ updatedAt: null, updatedBy: null })).toBeNull();
    expect(
      changedText({
        updatedAt: "2026-11-30T15:00:00Z",
        updatedBy: "Dana Ruiz",
      }),
    ).toBe("Changed by Dana Ruiz on Nov 30.");
    expect(changedText({ updatedAt: "2026-11-30T15:00:00Z", updatedBy: null })).toBe("Changed on Nov 30.");
    expect(savedText({ updatedAt: null, updatedBy: null })).toBe("Saved.");
    expect(savedText({ updatedAt: "2026-11-30T15:00:00Z", updatedBy: "Dana Ruiz" })).toBe(
      "Saved. Changed by Dana Ruiz on Nov 30.",
    );
  });

  it("puts refusals in plain words", () => {
    expect(renameReviewLoadError({ status: 404 })).toBe("This space isn't there any more.");
    expect(renameReviewLoadError({ status: 403 })).toBe("You're not in this workspace.");
    expect(renameReviewLoadError(new Error("x"))).toBe("Couldn't load this setting. Reload to try again.");
    expect(
      renameReviewSaveError({
        status: 403,
        body: { error: "Only this space's admins can change this" },
      }),
    ).toBe("Only this space's admins can change this.");
    expect(renameReviewSaveError({ status: 403 })).toBe("You can't change this setting.");
    expect(renameReviewSaveError(null)).toBe("Couldn't save. Try again.");
  });

  it("warns in the rename window only when the new name goes to review", () => {
    expect(renameNote(null)).toBeNull();
    expect(renameNote({ renameNeedsReview: false, reviewer: "Priya Nair" })).toBeNull();
    expect(renameNote({ renameNeedsReview: undefined, reviewer: "Priya Nair" })).toBeNull();
    expect(renameNote({ renameNeedsReview: true, reviewer: "Priya Nair" })).toEqual({ reviewer: "Priya Nair" });
    expect(renameNote({ renameNeedsReview: true, reviewer: "  " })).toEqual({
      reviewer: "a reviewer",
    });
  });

  it("names the old page only while a rename's review stands", () => {
    expect(renamedFrom(lifecycle())).toBe("Your first week");
    expect(renamedFrom(lifecycle({ renamedFrom: null }))).toBeNull();
    expect(renamedFrom(lifecycle({ state: "obsolete" }))).toBeNull();
    expect(renamedFrom(null)).toBeNull();
    expect(renamedBar(lifecycle())).toEqual({
      from: "Your first week",
      day: "Nov 30",
    });
    expect(renamedBar(lifecycle({ renamedFrom: undefined }))).toBeNull();
    // The day is the rename's, not when the review first opened.
    expect(renamedBar(lifecycle({ setAt: "2026-11-20T15:00:00Z", renamedAt: "2026-11-28T15:00:00Z" }))?.day).toBe("Nov 28");
  });

  it("reads the Inbox row's rename from the request", () => {
    expect(inboxRenamed({ request: null })).toBeNull();
    expect(inboxRenamed({ request: { by: "Mark Kim", at: "x", message: null } })).toBeNull();
    expect(
      inboxRenamed({
        request: { by: null, at: "x", message: null, renamedFrom: "Old.md" },
      }),
    ).toEqual({ who: "Someone", from: "Old" });
    // On a stacked review the rename is credited to who made it, not to the first editor.
    expect(
      inboxRenamed({
        request: { by: "Mark Kim", at: "x", message: null, renamedFrom: "Old.md", renamedBy: "Priya Nair" },
      }),
    ).toEqual({ who: "Priya Nair", from: "Old" });
  });

  it("says a team's space follows the company's choice until it has its own", () => {
    const team = { kind: "team" as const, groupId: "g", name: "Sales", vaultId: "v" };
    expect(inheritedText({ inherited: true, space: team })).toBe("Follows the company space's choice until you change it.");
    expect(inheritedText({ inherited: false, space: team })).toBeNull();
    expect(inheritedText({ inherited: undefined, space: { ...team, kind: "company", groupId: null } })).toBeNull();
  });

  it("sends Space settings to the knowledge base first, else to Verified pages for a space admin", () => {
    expect(spaceSettingsEntry("kb1", { canManage: true })).toEqual({
      tab: "kb",
      folderId: "kb1",
    });
    expect(spaceSettingsEntry(null, { canManage: true })).toEqual({
      tab: "verified",
    });
    expect(spaceSettingsEntry(null, { canManage: false })).toBeNull();
    expect(spaceSettingsEntry(null, null)).toBeNull();
  });
});
