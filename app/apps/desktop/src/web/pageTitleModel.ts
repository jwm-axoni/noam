// Decisions for the open page's editable title (PageTitle.tsx), kept pure.

import { planRename } from "./rowMenuModel";

export type TitleCommit =
  | { kind: "unchanged" }
  | { kind: "refused"; message: string }
  | { kind: "rename"; nextPath: string };

/**
 * What saving the typed title does: nothing (the same name), a refusal in
 * plain words (empty, a slash, a reserved name), or a rename to the path the
 * row menu's Rename would give it. A line break pasted into the box is a space.
 */
export function planTitleCommit(currentPath: string, typed: string): TitleCommit {
  const name = typed.replace(/\s*[\r\n]+\s*/g, " ");
  const plan = planRename(currentPath, name);
  if (plan.ok) return { kind: "rename", nextPath: plan.nextPath };
  return plan.unchanged ? { kind: "unchanged" } : { kind: "refused", message: plan.message };
}

/** A page still named "Untitled" (or "Untitled 3") gets its whole name selected on focus. */
export function selectsWholeName(title: string): boolean {
  return /^Untitled(?: \d+)?$/.test(title.trim());
}
