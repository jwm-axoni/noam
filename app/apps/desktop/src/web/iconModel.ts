import type { NoteListIcon } from "../lib/sidebarTypes";
import { verifiedLockedText } from "./verificationModel";

// Page and type icons (picked "Outline icons with a color you pick", mockups +
// parity list in docs/design/sidebar-v2/): one outline icon in one colour,
// never an emoji or a picture. A page shows its own icon when it has one, else
// its type's; the picker lists its icons by subject, with the whole icon library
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

/**
 * Each colour as it is drawn: one shade for light surfaces, a lighter one for dark surfaces, so an
 * icon reads on every theme (at least 3:1 on each preset's surface, pinned by the test).
 */
export const ICON_SHADES: Record<IconColor, { light: string; dark: string }> = {
  blue: { light: "#1f6fd5", dark: "#5997e7" },
  green: { light: "#337e43", dark: "#43a85a" },
  violet: { light: "#724fff", dark: "#9b82ff" },
  amber: { light: "#98650e", dark: "#d99114" },
  teal: { light: "#0b7d72", dark: "#0fa799" },
  rose: { light: "#d22d5d", dark: "#e07191" },
  slate: { light: "#627288", dark: "#8896a9" },
};

/** The inline custom properties an icon carries; the stylesheet picks the one for the mode in use. */
export function iconTint(color: IconColor): { "--icon-light": string; "--icon-dark": string } {
  const shade = ICON_SHADES[color] ?? ICON_SHADES.slate;
  return { "--icon-light": shade.light, "--icon-dark": shade.dark };
}

/** The 24 icons the picker opens on, in the mockup's order: its first group. */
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

/**
 * Everything the picker lists before a search: the drawing's 24, then more by subject. An icon is
 * listed once. All of them come with the page (PageIcon.tsx), so the grid draws without a fetch.
 */
export const ICON_GROUPS: readonly { label: string; icons: readonly string[] }[] = [
  { label: "Common", icons: PICKER_ICONS },
  {
    label: "Pages",
    icons: [
      "file", "files", "notebook-pen", "book-open", "book-marked", "clipboard-list", "clipboard-check", "folder",
      "folder-open", "archive", "newspaper", "scroll-text", "sticky-note", "pen-line", "presentation", "signature",
      "bookmark",
    ],
  },
  {
    label: "People",
    icons: [
      "user", "circle-user", "user-check", "user-plus", "contact", "heart-handshake", "graduation-cap", "id-card",
      "smile", "message-circle", "messages-square", "mail", "phone", "at-sign", "speech", "hand-heart",
    ],
  },
  {
    label: "Planning",
    icons: [
      "calendar", "calendar-check", "alarm-clock", "timer", "hourglass", "milestone", "flag", "target", "goal",
      "list-checks", "list-todo", "circle-check", "square-kanban", "chart-gantt", "route", "map", "compass",
      "rocket",
    ],
  },
  {
    label: "Money and rules",
    icons: [
      "receipt", "wallet", "credit-card", "banknote", "piggy-bank", "coins", "circle-dollar-sign", "landmark",
      "gavel", "stamp", "badge-check", "shield", "key-round", "fingerprint", "file-lock",
    ],
  },
  {
    label: "Tech",
    icons: [
      "monitor", "smartphone", "server", "cloud", "code", "terminal", "bug", "git-branch", "cpu", "wifi", "sparkles",
      "settings", "wrench", "hammer", "puzzle",
    ],
  },
  {
    label: "Data and ideas",
    icons: [
      "chart-column", "chart-line", "chart-pie", "trending-up", "lightbulb", "brain", "flask-conical", "microscope",
      "search", "telescope", "layers", "layout-dashboard", "table", "heart", "award", "trophy", "life-buoy",
    ],
  },
  {
    label: "Places and things",
    icons: [
      "building", "building-2", "store", "factory", "warehouse", "truck", "car", "map-pin", "globe", "sun", "moon",
      "leaf", "tree-pine", "coffee", "utensils", "gift", "camera", "image", "music", "video", "mic", "package",
      "shopping-cart", "stethoscope", "dumbbell",
    ],
  },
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

export const FIND_ICONS_MAX = 96;

/**
 * A search in the picker: every icon whose name holds every typed word, the listed ones first (in
 * the order the picker lists them), then the rest of the library, capped. No search: the first 24 (the picker draws its own groups then).
 */
export function findIcons(query: string, all: readonly string[]): string[] {
  const words = query.toLowerCase().split(/[\s-]+/).filter(Boolean);
  if (words.length === 0) return [...PICKER_ICONS];
  const hit = (id: string) => words.every((w) => id.includes(w));
  const first = ICON_GROUPS.flatMap((g) => g.icons).filter(hit);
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
export function iconSaveError(error: unknown, where: "open" | "elsewhere" = "elsewhere"): string {
  const e = error as { status?: number; body?: { code?: string } } | null;
  const code = e?.body && typeof e.body === "object" ? e.body.code : undefined;
  if (e?.status === 403 || code === "no_write_access") return "You can't change this page, so its icon stays as it is.";
  if (code === "verified_locked") return verifiedLockedText(where);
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
