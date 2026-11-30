// Renaming a verified page (server `governance/rename-review.ts`, picked option A,
// mockups + parity list in `docs/design/rename-review/`): by default a rename
// sends the page back to review, and Space settings › Verified pages lets a
// space's admins turn that off. Every decision the web draws is here.

import { noteLabel } from "../lib/notePath";
import type { NeedsReviewItem } from "../lib/reviewTypes";
import type { NoteLifecycle, NoteVerification, RenameReviewView } from "../lib/verificationTypes";

export type RenameChoice = "review" | "keep";

export const RENAME_CHOICES: readonly { value: RenameChoice; label: string }[] = [
  { value: "review", label: "Send it back to review" },
  { value: "keep", label: "Keep it verified" },
];

export function choiceOf(view: Pick<RenameReviewView, "renamesNeedReview">): RenameChoice {
  return view.renamesNeedReview ? "review" : "keep";
}

function shortDay(iso: string | null): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  return d.toLocaleDateString("en-US", { month: "short", day: "numeric" });
}

/** The line under the setting: "Changed by Dana Ruiz on Nov 30." once someone changed it, else nothing. */
export function changedText(view: Pick<RenameReviewView, "updatedAt" | "updatedBy">): string | null {
  const day = shortDay(view.updatedAt);
  if (!day) return null;
  return view.updatedBy ? `Changed by ${view.updatedBy} on ${day}.` : `Changed on ${day}.`;
}

/** The line under a team's setting that has no choice of its own. */
export function inheritedText(view: Pick<RenameReviewView, "inherited" | "space">): string | null {
  return view.inherited && view.space.kind === "team" ? "Follows the company space's choice until you change it." : null;
}

/** What the status line says after a save: "Saved." and who changed it. */
export function savedText(view: Pick<RenameReviewView, "updatedAt" | "updatedBy">): string {
  const changed = changedText(view);
  return changed ? `Saved. ${changed}` : "Saved.";
}

export function renameReviewLoadError(e: unknown): string {
  const status = (e as { status?: unknown } | null)?.status;
  if (status === 404) return "This space isn't there any more.";
  if (status === 403) return "You're not in this workspace.";
  return "Couldn't load this setting. Reload to try again.";
}

export function renameReviewSaveError(e: unknown): string {
  const err = e as {
    status?: unknown;
    body?: { code?: unknown; error?: unknown };
  } | null;
  if (err?.status === 403) {
    return typeof err.body?.error === "string" ? `${err.body.error}.` : "You can't change this setting.";
  }
  return "Couldn't save. Try again.";
}

/**
 * The rename window's note, or null when a rename goes straight through (the
 * page isn't verified, it's in My notes or a knowledge base, or its space
 * turned rename review off).
 */
export function renameNote(view: Pick<NoteVerification, "renameNeedsReview" | "reviewer"> | null): {
  reviewer: string;
} | null {
  if (!view?.renameNeedsReview) return null;
  return { reviewer: view.reviewer?.trim() || "a reviewer" };
}

/** "Renamed from <old name>" for a page in review because of a rename, else null. */
export function renamedFrom(lifecycle: Pick<NoteLifecycle, "state" | "renamedFrom"> | null | undefined): string | null {
  if (!lifecycle || lifecycle.state !== "in_review" || !lifecycle.renamedFrom) return null;
  return noteLabel(lifecycle.renamedFrom);
}

/** The bar under the byline of a page in review for a rename: the old name and the day it was renamed. */
export function renamedBar(lifecycle: NoteLifecycle | null | undefined): { from: string; day: string | null } | null {
  const from = renamedFrom(lifecycle);
  return from ? { from, day: shortDay(lifecycle!.renamedAt ?? lifecycle!.setAt) } : null;
}

/** The Inbox row's line for a page sent back by a rename: who renamed it and from what. */
export function inboxRenamed(item: Pick<NeedsReviewItem, "request">): { who: string; from: string } | null {
  const old = item.request?.renamedFrom;
  if (!old) return null;
  const request = item.request!;
  const who = request.renamedBy !== undefined ? request.renamedBy : request.by;
  return { who: who?.trim() || "Someone", from: noteLabel(old) };
}

/**
 * Where the space menu's "Space settings" goes: the knowledge base's settings
 * when the person manages the space's knowledge base, else Verified pages when
 * they manage the space, else nowhere (no item).
 */
export function spaceSettingsEntry(
  kbFolder: string | null,
  renameView: Pick<RenameReviewView, "canManage"> | null,
): { tab: "kb"; folderId: string } | { tab: "verified" } | null {
  if (kbFolder) return { tab: "kb", folderId: kbFolder };
  if (renameView?.canManage) return { tab: "verified" };
  return null;
}
