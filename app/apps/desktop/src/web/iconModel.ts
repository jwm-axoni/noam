import type { NoteListIcon } from "../lib/sidebarTypes";

// Page and type icons (picked "Outline icons with a color you pick", mockups +
// parity list in docs/design/sidebar-v2/): one outline icon in one colour,
// never an emoji or a picture. A page shows its own icon when it has one, else
// its type's; the picker offers a short set first and the whole icon library
// behind "Find an icon". Pure: the drawing is PageIcon.tsx.

/** The picker's colours, in the order it draws them. Ids are the item colours the desktop already writes. */
export const ICON_COLORS = [
  { id: "blue", label: "Blue" },
  { id: "green", label: "Green" },
  { id: "violet", label: "Purple" },
  { id: "amber", label: "Amber" },
  { id: "teal", label: "Teal" },
  { id: "rose", label: "Pink" },
  { id: "slate", label: "Gray" },
] as const;
export type IconColor = (typeof ICON_COLORS)[number]["id"];

const COLOR_IDS = new Set<string>(ICON_COLORS.map((c) => c.id));

/** The 24 icons the picker opens on, in the mockup's order. */
export const PICKER_ICONS: readonly string[] = [
  "shield-check",
  "file-text",
  "receipt-text",
  "laptop",
  "bot",
  "database",
  "clock",
  "baby",
  "plane",
  "users",
  "calendar-clock",
  "folder-kanban",
  "briefcase",
  "megaphone",
  "handshake",
  "scale",
  "lock",
  "tag",
  "star",
  "house",
  "inbox",
  "workflow",
  "plug",
  "palette",
];

export interface ShownIcon {
  /** A lucide icon name. */
  id: string;
  color: IconColor;
  /** The page's own choice (false: its type's icon, or the plain page). */
  own: boolean;
}

/** "policies" → "policy", "Meetings" → "meeting": a type by its singular, lowercase name. */
function typeKey(value: string): string {
  return value.trim().toLowerCase().replace(/ies$/, "y").replace(/s$/, "");
}

const TYPE_DEFAULTS: Record<string, { id: string; row?: string; color: IconColor }> = {
  policy: { id: "shield-check", color: "blue" },
  doc: { id: "file-text", color: "slate" },
  document: { id: "file-text", color: "slate" },
  guide: { id: "file-text", color: "slate" },
  meeting: { id: "calendar-clock", color: "amber" },
  "meeting-note": { id: "calendar-clock", color: "amber" },
  project: { id: "folder-kanban", color: "violet" },
  // One person's page is a single face; the list of people is a group.
  person: { id: "circle-user", row: "users", color: "teal" },
  people: { id: "circle-user", row: "users", color: "teal" },
  contact: { id: "circle-user", row: "users", color: "teal" },
  decision: { id: "scale", color: "rose" },
  adr: { id: "scale", color: "rose" },
};

/** A type nobody gave an icon still keeps one colour everywhere (never gray: that is the plain page's). */
const SPARE_COLORS: readonly IconColor[] = ["blue", "green", "violet", "amber", "teal", "rose"];
function spareColor(key: string): IconColor {
  let h = 2166136261;
  for (const ch of key) h = Math.imul(h ^ ch.codePointAt(0)!, 16777619) >>> 0;
  return SPARE_COLORS[h % SPARE_COLORS.length];
}

/** The icon and colour a page of this type starts with. No type: the plain page, gray. */
export function typeDefaultIcon(type: string | null | undefined): { id: string; color: IconColor } {
  const key = type ? typeKey(type) : "";
  if (!key) return { id: "file", color: "slate" };
  const known = TYPE_DEFAULTS[key];
  return known ? { id: known.id, color: known.color } : { id: "file-text", color: spareColor(key) };
}

/** The same for the type's row in the sidebar (People is a group of faces). */
export function typeRowIcon(type: string): { id: string; color: IconColor } {
  const known = TYPE_DEFAULTS[typeKey(type)];
  return known?.row ? { id: known.row, color: known.color } : typeDefaultIcon(type);
}

const ICON_ID = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;

/**
 * What a row, a card or the page's own heading draws. A page's own outline
 * icon wins (in its colour, else its type's colour); an emoji or anything this
 * build cannot read falls back to the type's icon, so nothing colourful or
 * broken is ever drawn.
 */
export function shownIcon(icon: NoteListIcon | null | undefined, type: string | null | undefined): ShownIcon {
  const base = typeDefaultIcon(type);
  if (icon?.kind === "lucide" && ICON_ID.test(icon.id)) {
    const color = icon.color && COLOR_IDS.has(icon.color) ? (icon.color as IconColor) : icon.color === "orange" ? "amber" : base.color;
    return { id: icon.id, color, own: true };
  }
  return { ...base, own: false };
}

/** "shield-check" → "Shield check": an icon's name as a person reads it. */
export function iconLabel(id: string): string {
  const words = id.replace(/-/g, " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}

export const FIND_ICONS_MAX = 48;

/**
 * The picker's grid: the short set with no search, else every icon whose name
 * holds every typed word (the short set's matches first), capped.
 */
export function findIcons(query: string, all: readonly string[]): string[] {
  const words = query.toLowerCase().split(/[\s-]+/).filter(Boolean);
  if (words.length === 0) return [...PICKER_ICONS];
  const hit = (id: string) => words.every((w) => id.includes(w));
  const first = PICKER_ICONS.filter(hit);
  const seen = new Set(first);
  const rest: string[] = [];
  for (const id of all) {
    if (seen.has(id) || !hit(id)) continue;
    rest.push(id);
  }
  // A name that starts with what was typed reads as the closer match.
  rest.sort((a, b) => Number(b.startsWith(words[0])) - Number(a.startsWith(words[0])) || a.length - b.length || a.localeCompare(b));
  return [...first, ...rest].slice(0, FIND_ICONS_MAX);
}

/** What the picker sends: the icon and colour to save, or null when the page should go back to its type's. */
export function pickerChoice(
  current: ShownIcon,
  change: { id?: string; color?: IconColor },
): { icon: string; color: IconColor } {
  return { icon: change.id ?? current.id, color: change.color ?? current.color };
}

/** Why the icon was not saved, in plain words (the server's refusal `code`s). */
export function iconSaveError(error: unknown): string {
  const e = error as { status?: number; body?: { code?: string } } | null;
  const code = e?.body && typeof e.body === "object" ? e.body.code : undefined;
  if (e?.status === 403 || code === "no_write_access") return "You can't change this page, so its icon stays as it is.";
  if (e?.status === 404) return "This page is gone, or you can no longer open it.";
  if (code === "content_not_on_server") return "This page hasn't finished syncing yet. Try again in a moment.";
  if (e?.status === 409) return "This page's properties are written in a way Noam won't rewrite. Set the icon in the YAML source instead.";
  return "Couldn't save the icon. Check your connection and try again.";
}

/** Two list icons that draw the same thing. */
export function sameListIcon(a: NoteListIcon | null | undefined, b: NoteListIcon | null | undefined): boolean {
  if (!a || !b) return !a && !b;
  if (a.kind === "emoji") return b.kind === "emoji" && a.value === b.value;
  return b.kind === "lucide" && a.id === b.id && (a.color ?? null) === (b.color ?? null);
}

/**
 * Icons picked on rows bridge the moment before the rows are read again. An entry goes once a fresh
 * read of that page shows the same icon; a read that is behind, or does not hold the page, keeps it.
 * Answers the SAME object when nothing goes, so a state setter does not redraw.
 */
export function settledIconEdits(
  edits: Record<string, NoteListIcon | null>,
  pages: readonly { docId: string; icon?: NoteListIcon | null }[],
): Record<string, NoteListIcon | null> {
  const read = new Map(pages.map((p) => [p.docId, p.icon ?? null] as const));
  const keep = Object.entries(edits).filter(([id, icon]) => !read.has(id) || !sameListIcon(read.get(id), icon));
  return keep.length === Object.keys(edits).length ? edits : Object.fromEntries(keep);
}
