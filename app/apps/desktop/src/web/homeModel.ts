// The Home page (Portal, picked option B): pure decisions, no DOM, no fetch.
// The banner, the "What's new" feed and the "Find your way" tiles all come
// from the server; everything here is how they read on screen.

import type {
  HomeAnnouncement,
  HomeBanner,
  HomeLinkTarget,
  WhatsNewFilter,
  WhatsNewItem,
} from "../lib/homeTypes";
import { noteLabel } from "../lib/notePath";
import { noteHref, vaultKey, type WebVault } from "./routes";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "just now", "5m ago", "2h ago", "yesterday", "3 days ago", then "Nov 24". */
export function relativeTime(iso: string | null | undefined, now: number): string {
  if (!iso) return "";
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return "";
  const d = Math.max(0, now - t);
  if (d < MINUTE) return "just now";
  if (d < HOUR) return `${Math.floor(d / MINUTE)}m ago`;
  if (d < DAY) return `${Math.floor(d / HOUR)}h ago`;
  const days = Math.floor(d / DAY);
  if (days === 1) return "yesterday";
  if (days < 7) return `${days} days ago`;
  const date = new Date(t);
  return `${MONTHS[date.getMonth()]} ${date.getDate()}`;
}

export type FeedTone = "approved" | "draft" | "digest" | "announcement";
export type FeedIcon = "approved" | "doc" | "digest" | "announcement";

/** One row of the feed as drawn: a title, an optional verb after it, a badge and a meta line. */
export interface FeedRow {
  key: string;
  icon: FeedIcon;
  title: string;
  /** Plain text after the bold title ("was approved"), or null. */
  verb: string | null;
  excerpt: string | null;
  badge: { label: string; tone: FeedTone } | null;
  meta: string;
  /** The note it opens, or null (an announcement opens nothing). */
  open: { docId: string; vaultId: string } | null;
}

function joinMeta(parts: (string | null | undefined)[]): string {
  return parts.filter((p): p is string => !!p && p.trim() !== "").join(" · ");
}

export function feedRow(item: WhatsNewItem, now: number): FeedRow {
  // On screen a page is its filename stem, as everywhere in the UI.
  item = { ...item, title: item.relPath ? noteLabel(item.relPath) : item.title };
  const ago = relativeTime(item.at, now);
  const open = { docId: item.docId, vaultId: item.vaultId };
  const excerpt = item.excerpt && item.excerpt.trim() !== "" ? item.excerpt : null;
  if (item.kind === "factory_output") {
    return {
      key: `${item.kind}:${item.docId}:${item.at}`,
      icon: "digest",
      title: item.title,
      verb: null,
      excerpt,
      badge: { label: "Digest", tone: "digest" },
      meta: joinMeta([item.actor?.name ?? item.team, ago]),
      open,
    };
  }
  const verb = item.kind === "approved" ? "was approved" : item.kind === "created" ? "was added" : "was updated";
  const badge =
    item.approval === "approved"
      ? { label: "Approved", tone: "approved" as const }
      : item.approval === "draft"
        ? { label: "Draft", tone: "draft" as const }
        : null;
  return {
    key: `${item.kind}:${item.docId}:${item.at}`,
    icon: item.kind === "approved" ? "approved" : "doc",
    title: item.title,
    verb,
    excerpt,
    badge,
    meta: joinMeta([item.team, item.actor?.name, ago]),
    open,
  };
}

export function announcementRow(a: HomeAnnouncement, now: number): FeedRow {
  return {
    key: `announcement:${a.pinnedAt ?? ""}:${a.title}`,
    icon: "announcement",
    title: a.title,
    verb: null,
    excerpt: a.body.trim() === "" ? null : a.body,
    badge: null,
    meta: joinMeta(["Announcement", a.pinnedBy?.name, relativeTime(a.pinnedAt, now)]),
    open: null,
  };
}

/**
 * A note whose filename starts with "_" (`_Index.md`, `_Vault Index.md`) is a
 * generated index page, not news: the feed leaves it out so real updates show.
 */
export function isSystemNote(relPath: string | null | undefined): boolean {
  if (!relPath) return false;
  return (relPath.split("/").pop() ?? "").startsWith("_");
}

/**
 * The feed as shown under one tab. The org's announcement rides in
 * "Everything" only, placed by its time among the items (newest first, as
 * the server orders them); an announcement with no time goes first.
 */
export function feedRows(
  items: readonly WhatsNewItem[],
  announcement: HomeAnnouncement | null,
  filter: WhatsNewFilter,
  now: number,
): FeedRow[] {
  const rows = items.filter((i) => !isSystemNote(i.relPath)).map((i) => ({ row: feedRow(i, now), at: Date.parse(i.at) }));
  if (announcement && filter === "everything") {
    const at = announcement.pinnedAt ? Date.parse(announcement.pinnedAt) : Number.POSITIVE_INFINITY;
    const idx = rows.findIndex((r) => !(r.at >= at));
    const entry = { row: announcementRow(announcement, now), at };
    if (idx < 0) rows.push(entry);
    else rows.splice(idx, 0, entry);
  }
  return rows.map((r) => r.row);
}

export const FEED_TABS: readonly { filter: WhatsNewFilter; label: string }[] = [
  { filter: "everything", label: "Everything" },
  { filter: "approved", label: "Approved" },
  { filter: "my-teams", label: "My teams" },
];

/** Tabs to draw: a filter the server said it can't do (`filter_unsupported`) is left out. */
export function visibleFeedTabs(unsupported: ReadonlySet<WhatsNewFilter>) {
  return FEED_TABS.filter((t) => !unsupported.has(t.filter));
}

/** Is this refusal the server saying it has no such filter? */
export function isFilterUnsupported(error: unknown): boolean {
  const e = error as { status?: unknown; body?: { code?: unknown; error?: unknown } } | null;
  if (!e || e.status !== 400) return false;
  return e.body?.code === "filter_unsupported" || e.body?.error === "filter_unsupported";
}

/** "Shown to everyone · edited by Sara Adams", or just the first half. */
export function bannerFootnote(banner: HomeBanner): string {
  return banner.updatedBy?.name ? `Shown to everyone · edited by ${banner.updatedBy.name}` : "Shown to everyone";
}

/** The first letter shown in the banner's badge (as the sidebar's vault monogram). */
export function bannerMonogram(name: string): string {
  const ch = name.trim().match(/[\p{L}\p{N}]/u);
  return ch ? ch[0].toUpperCase() : "N";
}

/**
 * Where a tile goes. A note link opens in-app (in its own vault when the
 * person has it, else the open one); a URL link must be https (anything else
 * is drawn but goes nowhere); a link to a note the person cannot read is
 * not drawn at all.
 */
export type TileTarget =
  | { kind: "app"; href: string }
  | { kind: "external"; href: string }
  | { kind: "none" }
  | { kind: "hidden" };

export function tileTarget(
  target: HomeLinkTarget | null | undefined,
  vaults: readonly WebVault[],
  current: WebVault,
): TileTarget {
  if (!target || typeof target !== "object") return { kind: "hidden" };
  if (target.kind === "note") {
    if (target.restricted === true) return { kind: "hidden" };
    if (typeof target.docId !== "string" || target.docId === "") return { kind: "hidden" };
    const vault = (target.vaultId && vaults.find((v) => v.id === target.vaultId)) || current;
    return { kind: "app", href: noteHref(vaultKey(vault), target.docId) };
  }
  if (target.kind === "url") return safeExternalHref(target.href);
  return { kind: "hidden" };
}

export function safeExternalHref(raw: unknown): TileTarget {
  if (typeof raw !== "string") return { kind: "none" };
  try {
    const url = new URL(raw);
    if (url.protocol !== "https:" || url.username || url.password) return { kind: "none" };
    return { kind: "external", href: url.toString() };
  } catch {
    return { kind: "none" };
  }
}

/** The tile icon ids the server accepts; anything else draws as a page. */
export const TILE_ICONS = [
  "hand",
  "book",
  "org",
  "heart",
  "card",
  "map",
  "laptop",
  "wifi",
  "help",
  "users",
  "code",
  "doc",
] as const;
export type TileIcon = (typeof TILE_ICONS)[number];

export function tileIcon(raw: unknown): TileIcon {
  return (TILE_ICONS as readonly string[]).includes(raw as string) ? (raw as TileIcon) : "doc";
}

/** Eight soft tints (background, stroke), indexed by the link's `color`. */
export const TILE_TINTS: readonly { bg: string; fg: string }[] = [
  { bg: "#e6f4ef", fg: "#2f7d62" },
  { bg: "#e8eef8", fg: "#3a6ea5" },
  { bg: "#fbe9ee", fg: "#b2456a" },
  { bg: "#fdf1dc", fg: "#9a6a17" },
  { bg: "#ece8f8", fg: "#5b46a8" },
  { bg: "#e4f2f6", fg: "#2b7a8f" },
  { bg: "#fbeae6", fg: "#b5523c" },
  { bg: "#eef0f2", fg: "#56606b" },
];

export function tileTint(raw: unknown): { bg: string; fg: string } {
  const n = typeof raw === "number" && Number.isInteger(raw) ? raw : 7;
  return TILE_TINTS[((n % TILE_TINTS.length) + TILE_TINTS.length) % TILE_TINTS.length];
}
