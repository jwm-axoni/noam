// Pure helpers for the browser shell's chrome (the sidebar's vault switcher,
// New note and Search, and the slim bar over the note). Kept free of React and
// the DOM so the rules are testable.

import type { WebTreeNote } from "./tree";

/** The note's place in the vault, for the bar over the note: folders, then its name. */
export interface Breadcrumb {
  folders: string[];
  name: string;
}

export function breadcrumbFor(path: string, label: string): Breadcrumb {
  const parts = path.split("/").filter(Boolean);
  return { folders: parts.slice(0, -1), name: label };
}

/** One letter for the vault switcher's badge: the name's first letter or digit. */
export function vaultMonogram(name: string): string {
  const match = name.trim().match(/[\p{L}\p{N}]/u);
  return match ? match[0].toLocaleUpperCase() : "·";
}

/**
 * A free path for a new note at the vault root: `Untitled.md`, then
 * `Untitled 2.md`, … Case-insensitive, like the server's unique index on
 * `lower(rel_path)`.
 */
export function untitledPath(existing: readonly string[], folder = ""): string {
  const taken = new Set(existing.map((p) => p.toLowerCase()));
  const prefix = folder ? `${folder}/` : "";
  if (!taken.has(`${prefix}untitled.md`.toLowerCase())) return `${prefix}Untitled.md`;
  for (let i = 2; ; i++) {
    const candidate = `${prefix}Untitled ${i}.md`;
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
}

/**
 * Create a new, empty note (at the vault root, or in `folder`) under a free `Untitled` name.
 * `POST /api/notes` deliberately ADOPTS a live note already at the path (it
 * returns that note's id), so a name another client took after this tab
 * loaded its tree would hand back someone else's note. We send our own doc id
 * and treat any other id in the response as "that name is taken": add it to
 * the taken set and try the next name. Gives up after `attempts` collisions.
 */
export async function createUntitledNote(
  create: (relPath: string, docId: string) => Promise<{ docId?: string; doc_id?: string; id?: string }>,
  existing: readonly string[],
  newId: () => string,
  attempts = 5,
  /** The folder it goes in (the picked space's); the vault root when empty. */
  folder = "",
): Promise<string> {
  const taken = [...existing];
  for (let i = 0; i < attempts; i++) {
    const relPath = untitledPath(taken, folder);
    const docId = newId();
    const created = await create(relPath, docId);
    const returned = created.docId ?? created.doc_id ?? created.id;
    if (returned === docId) return docId;
    taken.push(relPath);
  }
  throw new Error("every Untitled name was taken; try again");
}

/**
 * Jump-to-note matches over the loaded tree: every word of the query must
 * appear in the note's name or path. A name that starts with the query ranks
 * first, then a name that contains it, then a path match; ties keep the
 * tree's order. An empty query lists the first notes in tree order.
 */
export function matchNotes(notes: readonly WebTreeNote[], query: string, limit = 8): WebTreeNote[] {
  const q = query.trim().toLowerCase();
  if (!q) return notes.slice(0, limit);
  const words = q.split(/\s+/);
  const scored: { note: WebTreeNote; score: number; index: number }[] = [];
  notes.forEach((note, index) => {
    const name = note.label.toLowerCase();
    const path = note.path.toLowerCase();
    if (!words.every((w) => name.includes(w) || path.includes(w))) return;
    const score = name.startsWith(q) ? 0 : name.includes(q) ? 1 : 2;
    scored.push({ note, score, index });
  });
  scored.sort((a, b) => a.score - b.score || a.index - b.index);
  return scored.slice(0, limit).map((s) => s.note);
}

/** The shortcut hint shown beside Search: ⌘K on Apple platforms, Ctrl K elsewhere. */
export function searchShortcutLabel(platform: string): string {
  return /mac|iphone|ipad/i.test(platform) ? "⌘K" : "Ctrl K";
}

/** Is this key press the Search shortcut (Ctrl/⌘ + K, no other modifier)? */
export function isSearchShortcut(e: { key: string; metaKey: boolean; ctrlKey: boolean; altKey: boolean; shiftKey: boolean }): boolean {
  return e.key.toLowerCase() === "k" && (e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey;
}

/**
 * Should this key press open Search? Only when nothing else already handled it: inside the editor
 * Ctrl/⌘ + K inserts a link and marks the event handled, so Search stays shut there.
 */
export function opensSearch(e: { key: string; metaKey: boolean; ctrlKey: boolean; altKey: boolean; shiftKey: boolean; defaultPrevented: boolean }): boolean {
  return isSearchShortcut(e) && !e.defaultPrevented;
}

/** Search needs at least this many characters before it asks the server. */
export const SEARCH_MIN_CHARS = 2;

/**
 * A server snippet as plain-text pieces, the matched ones marked. Offsets are
 * clamped, sorted and merged, so a bad range can't throw or repeat text.
 */
export function snippetParts(text: string, matches: readonly (readonly [number, number])[]): { text: string; mark: boolean }[] {
  const ranges = matches
    .map(([a, b]) => [Math.max(0, Math.min(a, text.length)), Math.max(0, Math.min(b, text.length))] as const)
    .filter(([a, b]) => b > a)
    .sort((x, y) => x[0] - y[0]);
  const out: { text: string; mark: boolean }[] = [];
  let at = 0;
  for (const [a, b] of ranges) {
    const start = Math.max(a, at);
    if (b <= start) continue;
    if (start > at) out.push({ text: text.slice(at, start), mark: false });
    out.push({ text: text.slice(start, b), mark: true });
    at = b;
  }
  if (at < text.length || out.length === 0) out.push({ text: text.slice(at), mark: false });
  return out;
}

/** Text hits the title list doesn't already show, at most `limit`. */
export function textHits<T extends { docId: string }>(hits: readonly T[], shown: readonly { docId: string }[], limit = 8): T[] {
  const seen = new Set(shown.map((n) => n.docId));
  return hits.filter((h) => !seen.has(h.docId)).slice(0, limit);
}
