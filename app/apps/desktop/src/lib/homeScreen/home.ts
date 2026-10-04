// Pure helpers behind the home screen (`components/HomeScreen.tsx`): what goes
// in the "Recent" list, how each row is captioned, and who is live where. Kept
// free of React and IPC so the rules are tested directly.

import type { RecentNote } from "../ipc";
import { noteLabel } from "../notePath";
import type { VaultPeer } from "../presence/roster";

/** How many recent notes the home screen lists. */
export const RECENT_LIMIT = 6;

/** Folder companions carry presentation for a folder; they are not notes. The
 *  Rust query already skips them; this is the belt to that brace. */
const NON_NOTE_KINDS = new Set(["folder-presentation"]);

export interface RecentRow {
  path: string;
  label: string;
  /** Parent folder path, or "" at the vault root. */
  folder: string;
  when: string;
}

/** `Product/Launch plan.md` → `Product`; a root note → `""`. */
export function folderOf(path: string): string {
  const i = path.lastIndexOf("/");
  return i < 0 ? "" : path.slice(0, i);
}

const MINUTE = 60;
const HOUR = 60 * MINUTE;

/**
 * A short, human "when" for a Unix-seconds mtime. Today reads relative
 * ("just now", "5 min ago", "2h ago"), yesterday says so, the last week names
 * the weekday, and anything older is a date. 0 (the index's "unknown") is "".
 */
export function relativeTime(mtimeSec: number, nowMs: number, locale?: string): string {
  if (!mtimeSec) return "";
  const then = new Date(mtimeSec * 1000);
  const now = new Date(nowMs);
  const ago = Math.max(0, Math.floor(nowMs / 1000) - mtimeSec);
  if (ago < MINUTE) return "just now";
  if (ago < HOUR) return `${Math.floor(ago / MINUTE)} min ago`;

  // Local midnights by calendar arithmetic, not "minus 24h": across a DST
  // change a day is 23 or 25 hours long.
  const midnight = (daysBack: number) =>
    new Date(now.getFullYear(), now.getMonth(), now.getDate() - daysBack).getTime();
  if (then.getTime() >= midnight(0)) return `${Math.floor(ago / HOUR)}h ago`;
  if (then.getTime() >= midnight(1)) return "yesterday";
  if (then.getTime() >= midnight(6)) {
    return then.toLocaleDateString(locale, { weekday: "long" });
  }
  const sameYear = then.getFullYear() === now.getFullYear();
  return then.toLocaleDateString(locale, {
    month: "short",
    day: "numeric",
    ...(sameYear ? {} : { year: "numeric" }),
  });
}

/** Index rows → the list the home screen shows: notes only, newest first. */
export function recentRows(notes: RecentNote[], nowMs: number, limit = RECENT_LIMIT): RecentRow[] {
  return notes
    .filter((n) => !(n.kind && NON_NOTE_KINDS.has(n.kind)))
    .slice(0, limit)
    .map((n) => ({
      path: n.path,
      label: noteLabel(n.path),
      folder: folderOf(n.path),
      when: relativeTime(n.mtime, nowMs),
    }));
}

export interface LiveNote {
  path: string;
  label: string;
  /** Live, non-stale peers in that note, by name. */
  names: string[];
}

/**
 * Notes teammates have open right now. Presence frames name the SERVER doc id,
 * so it is resolved to a path through `docIdByPath` (the registry's map), never
 * through the local index id. Stale peers and peers with no note are left out;
 * notes are ordered by how many people are in them.
 */
export function liveNotes(
  peers: VaultPeer[],
  docIdByPath: Record<string, string>,
): LiveNote[] {
  const pathByDoc = new Map<string, string>();
  for (const [path, docId] of Object.entries(docIdByPath)) pathByDoc.set(docId, path);

  // Keyed by userId, not name: two teammates can share a display name, and one
  // person on two devices is still one person.
  const byPath = new Map<string, Map<string, string>>();
  for (const p of peers) {
    if (p.stale || !p.docId) continue;
    const path = pathByDoc.get(p.docId);
    if (!path) continue;
    let people = byPath.get(path);
    if (!people) byPath.set(path, (people = new Map()));
    people.set(p.userId, p.name);
  }
  return [...byPath.entries()]
    .map(([path, people]) => ({ path, label: noteLabel(path), names: [...people.values()].sort() }))
    .sort((a, b) => b.names.length - a.names.length || a.label.localeCompare(b.label));
}

/** "Maya", "Maya and Sam", "Maya, Sam and 2 others". */
export function namesPhrase(names: string[]): string {
  if (names.length <= 1) return names[0] ?? "";
  if (names.length === 2) return `${names[0]} and ${names[1]}`;
  const rest = names.length - 2;
  return `${names[0]}, ${names[1]} and ${rest} ${rest === 1 ? "other" : "others"}`;
}

/** The primary modifier as the platform spells it: `⌘N` vs `Ctrl+N`. */
export function shortcutHint(key: string, isMac: boolean, shift = false): string {
  if (isMac) return `${shift ? "⇧" : ""}⌘${key}`;
  return `Ctrl+${shift ? "Shift+" : ""}${key}`;
}
