// "Your settings" (picked option B, a full page): pure decisions, no DOM, no fetch.
// Profile, Appearance, My notes and Password are the caller's own; nothing
// here changes what anyone can open.

import type { ThemeMode } from "../lib/theme";
import type { WebTreeFolder, WebTreeNode } from "./tree";

export const THEME_CHOICES: readonly { mode: ThemeMode; label: string }[] = [
  { mode: "light", label: "Light" },
  { mode: "dark", label: "Dark" },
  { mode: "system", label: "Match my system" },
];

export const NAME_MAX = 80;

/** A name to save, or why not. Unchanged is not an error, just nothing to send. */
export function nameEdit(draft: string, current: string): { ok: true; name: string } | { ok: false; reason: string | null } {
  const name = draft.trim().replace(/\s+/g, " ");
  if (name === "") return { ok: false, reason: "Your name can't be empty." };
  if (name.length > NAME_MAX) return { ok: false, reason: `Keep it under ${NAME_MAX} characters.` };
  if (name === current.trim()) return { ok: false, reason: null };
  return { ok: true, name };
}

export const PASSWORD_MIN = 8;

export function passwordEdit(current: string, next: string, again: string): { ok: true } | { ok: false; reason: string } {
  if (current === "") return { ok: false, reason: "Enter your current password." };
  if (next.length < PASSWORD_MIN) return { ok: false, reason: `The new password needs at least ${PASSWORD_MIN} characters.` };
  if (next !== again) return { ok: false, reason: "The two new passwords don't match." };
  if (next === current) return { ok: false, reason: "The new password is the same as the current one." };
  return { ok: true };
}

/** The server's refusal of a password change, in plain words. */
export function passwordError(error: unknown): string {
  const e = error as { status?: number; body?: { code?: string; message?: string } } | null;
  const code = e?.body?.code ?? "";
  if (code === "INVALID_PASSWORD" || e?.status === 401) return "That current password isn't right.";
  if (code === "PASSWORD_TOO_SHORT") return `The new password needs at least ${PASSWORD_MIN} characters.`;
  if (code === "CREDENTIAL_ACCOUNT_NOT_FOUND") return "Your account signs in with your company login, so it has no password here.";
  return "Couldn't change your password. Try again.";
}

// ---- My notes --------------------------------------------------------------

/** Is this note inside the person's own space (the folder at `spacePath`)? */
export function inSpace(notePath: string, spacePath: string | null): boolean {
  if (!spacePath) return false;
  return notePath.toLowerCase().startsWith(`${spacePath.toLowerCase()}/`);
}

/**
 * Where "Move to a team…" can send a private note: the top-level folders the
 * person can see, minus their own space and anything that reads as another
 * person's (`My notes - …`). Sorted as the tree sorts them.
 */
export function moveTargets(tree: readonly WebTreeNode[], spacePath: string | null): { id: string; path: string; label: string }[] {
  return tree
    .filter((n): n is WebTreeFolder => n.kind === "folder" && n.id !== null)
    .filter((f) => !(spacePath && f.path.toLowerCase() === spacePath.toLowerCase()))
    .filter((f) => !/^my notes - /i.test(f.path))
    .map((f) => ({ id: f.id!, path: f.path, label: f.label }));
}

/** The note's new path inside `folderPath`, keeping its filename. */
export function movedPath(notePath: string, folderPath: string): string {
  const base = notePath.split("/").pop() ?? notePath;
  return `${folderPath}/${base}`;
}

/** A taken name in the target folder reads as a refusal, not a silent rename. */
export function moveError(error: unknown): string {
  const e = error as { status?: number; body?: { code?: string; error?: string } } | null;
  // The note PATCH answers a taken path with 400 `path_folder_mismatch` and the
  // message "A note already exists at that path", not 409.
  const taken = e?.status === 409 || (e?.status === 400 && /already exists/i.test(e.body?.error ?? ""));
  if (taken) return "A note with that name is already there. Rename it first.";
  if (e?.status === 403 || e?.body?.code === "no_write_access") return "You can't add notes to that folder.";
  if (e?.body?.code === "egress_blocked") return "That folder is a managed space this note can't move into.";
  return "Couldn't move the note. Try again.";
}
