// The Home page (Serenity refresh, PR 2: option A "Morning Briefing" on the
// desktop, option B "Reading Room" below 700 px): pure decisions, no DOM, no
// fetch. The banner, the Featured cards, the News posts, the "Find your way"
// tiles and the Recent changes feed all come from the server; everything here
// is how they read on screen.

import { coverPreset } from "@noam/contracts/covers";
import type {
  HomeBanner,
  HomeCover,
  HomeFeatured,
  HomeLinkTarget,
  HomeNewsPost,
  WhatsNewFilter,
  WhatsNewItem,
} from "../lib/homeTypes";
import { noteLabel } from "../lib/notePath";
import { coverImageSrc } from "./coverModel";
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

export type FeedTone = "approved" | "draft" | "none";
export type FeedIcon = "approved" | "doc";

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
  /** The note it opens. */
  open: { docId: string; vaultId: string };
}

function joinMeta(parts: (string | null | undefined)[]): string {
  return parts.filter((p): p is string => !!p && p.trim() !== "").join(" · ");
}

/**
 * One Recent changes row, in the picked mockup's words: "was verified", "was
 * updated", "was created", badged Verified, Draft (edited since its approval)
 * or Not verified. An automation's draft that a reviewer published reads as
 * created, by the automation when the server names it.
 */
export function feedRow(item: WhatsNewItem, now: number): FeedRow {
  // On screen a page is its filename stem, as everywhere in the UI.
  const title = item.relPath ? noteLabel(item.relPath) : item.title;
  const ago = relativeTime(item.at, now);
  const open = { docId: item.docId, vaultId: item.vaultId };
  const excerpt = item.excerpt && item.excerpt.trim() !== "" ? item.excerpt : null;
  const key = `${item.kind}:${item.docId}:${item.at}`;
  if (item.kind === "factory_output") {
    return {
      key,
      icon: "doc",
      title,
      verb: "was created",
      excerpt,
      badge: null,
      meta: joinMeta([item.team, item.agent?.name ?? item.actor?.name, ago]),
      open,
    };
  }
  const verb = item.kind === "approved" ? "was verified" : item.kind === "created" ? "was created" : "was updated";
  const badge =
    item.approval === "approved"
      ? { label: "Verified", tone: "approved" as const }
      : item.approval === "draft"
        ? { label: "Draft", tone: "draft" as const }
        : { label: "Not verified", tone: "none" as const };
  return {
    key,
    icon: item.kind === "approved" ? "approved" : "doc",
    title,
    verb,
    excerpt,
    badge,
    meta: joinMeta([item.team, item.actor?.name, ago]),
    open,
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

/** The Recent changes feed as drawn (generated index pages left out). */
export function feedRows(items: readonly WhatsNewItem[], now: number): FeedRow[] {
  return items.filter((i) => !isSystemNote(i.relPath)).map((i) => feedRow(i, now));
}

export const FEED_TABS: readonly { filter: WhatsNewFilter; label: string }[] = [
  { filter: "everything", label: "Everything" },
  { filter: "approved", label: "Verified" },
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

// ---- The welcome card (Serenity option A; a plain greeting below 700 px) ----

/**
 * "Good morning, Elena." by the reader's local clock (5 to 11 morning, 12 to
 * 17 afternoon, else evening), with the first word of their name. No usable
 * name (none, blank, or an email address standing in for one) gives
 * "Good morning."
 */
export function homeGreeting(name: string | null | undefined, now: Date): string {
  const h = now.getHours();
  const part = h >= 5 && h < 12 ? "morning" : h >= 12 && h < 18 ? "afternoon" : "evening";
  const first = (name ?? "").trim().split(/\s+/)[0] ?? "";
  return first && !first.includes("@") ? `Good ${part}, ${first}.` : `Good ${part}.`;
}

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const MONTHS_LONG = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];

/** The phone's small line under the greeting: "Northstar Studio · Monday, December 1". */
export function homeDateLine(workspaceName: string, now: Date): string {
  const day = `${WEEKDAYS[now.getDay()]}, ${MONTHS_LONG[now.getMonth()]} ${now.getDate()}`;
  return joinMeta([workspaceName.trim(), day]);
}

/**
 * The one line under the greeting: the admin's banner message when there is
 * one, else the default welcome. The banner's title is no longer drawn on Home
 * (it stays in the Edit home panel and the API). Only an owner/admin on a Home
 * nobody has saved is told what to put there.
 */
export function welcomeLine(
  banner: HomeBanner | null,
  unsaved: boolean,
  canEdit: boolean,
): { text: string; kind: "admin" | "default" } {
  if (banner && banner.body.trim() !== "") return { text: banner.body, kind: "admin" };
  if (unsaved && canEdit) {
    return {
      text: "Greet everyone who opens this workspace: a short message, the links people need, featured pages and news.",
      kind: "default",
    };
  }
  return {
    text: "Everything you need to do your job, in one place. Ask a question, or search any page with the box at the top of the sidebar.",
    kind: "default",
  };
}

/** What the top bar says after "Home": "Company space", else the space's own name. */
export function homeTrailSub(space: { kind: "company" | "team" | "personal"; name: string } | null): string {
  if (!space || space.kind === "company") return "Company space";
  return space.name;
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

// ---- Featured and News (picked homepage option A) -----------------------

/** How many of each Home shows; "See all" and "All news" open the rest. */
export const HOME_FEATURED_SHOWN = 3;
export const HOME_NEWS_SHOWN = 3;

/** "Nov 25": the date a post went up, as the mockup prints it. */
export function shortDate(iso: string | null | undefined): string {
  if (!iso) return "";
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return "";
  const d = new Date(t);
  return `${MONTHS[d.getMonth()]} ${d.getDate()}`;
}

/** "Riley Chen" -> "RC", "Sam" -> "S"; nothing readable -> "?". */
export function initials(name: string | null | undefined): string {
  const words = (name ?? "").trim().split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w));
  if (words.length === 0) return "?";
  const first = (w: string) => (w.match(/[\p{L}\p{N}]/u)?.[0] ?? "").toUpperCase();
  return words.length === 1 ? first(words[0]) : first(words[0]) + first(words[words.length - 1]);
}

/** How a card's cover draws: a built-in preset's CSS, a vault image, or the plain fallback. */
export type CardCover =
  | { kind: "preset"; background: string }
  | { kind: "image"; vaultId: string; src: string; y: number }
  | { kind: "plain" };

export function cardCover(cover: HomeCover | null, vaultId: string): CardCover {
  if (cover?.kind === "preset") {
    const p = coverPreset(cover.id);
    return p ? { kind: "preset", background: p.background } : { kind: "plain" };
  }
  if (cover?.kind === "image") return { kind: "image", vaultId, src: coverImageSrc(cover.path), y: cover.y };
  return { kind: "plain" };
}

export interface FeaturedCard {
  key: string;
  docId: string;
  vaultId: string;
  title: string;
  excerpt: string | null;
  team: string | null;
  owner: { initials: string; name: string; color: string | null } | null;
  verified: boolean;
  cover: CardCover;
}

/** A Featured row's meta line on the phone: "team · owner". */
export function featuredMeta(card: Pick<FeaturedCard, "team" | "owner">): string {
  return joinMeta([card.team, card.owner?.name]);
}

/** The Featured cards a reader sees, in the admins' order; a page they can't open is not drawn. */
export function featuredCards(items: readonly HomeFeatured[]): FeaturedCard[] {
  const out: FeaturedCard[] = [];
  for (const f of items) {
    if (f.restricted !== false) continue;
    out.push({
      key: f.docId,
      docId: f.docId,
      vaultId: f.vaultId,
      title: f.relPath ? noteLabel(f.relPath) : f.title,
      excerpt: f.excerpt && f.excerpt.trim() !== "" ? f.excerpt : null,
      team: f.team,
      owner: f.owner?.name ? { initials: initials(f.owner.name), name: f.owner.name, color: f.owner.color } : null,
      verified: f.verified,
      cover: cardCover(f.cover, f.vaultId),
    });
  }
  return out;
}

export interface NewsRow {
  key: string;
  title: string;
  body: string | null;
  /** "People · Nov 29" (desktop), from the two parts below. */
  meta: string;
  /** "Nov 29": the phone's date column. */
  date: string;
  /** The post's team, or null. */
  team: string | null;
  /** Where the post opens: a page, an https link, or nowhere (also when the page is one this reader can't open). */
  open: { kind: "app"; href: string } | { kind: "external"; href: string } | null;
  /** Its megaphone's tint (`TILE_TINTS` index), steady per post. */
  tint: number;
}

/** The megaphone tints the mockup cycles through: orange, blue, green, purple, teal, pink. */
const NEWS_TINTS = [6, 1, 0, 4, 5, 2] as const;

function hashString(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h;
}

export function newsRow(post: HomeNewsPost, vaults: readonly WebVault[], current: WebVault): NewsRow {
  const t = post.target ? tileTarget(post.target, vaults, current) : null;
  return {
    key: post.id,
    title: post.title,
    body: post.body.trim() === "" ? null : post.body,
    meta: joinMeta([post.group?.name, shortDate(post.postedAt)]),
    date: shortDate(post.postedAt),
    team: post.group?.name?.trim() ? post.group.name : null,
    open: t && (t.kind === "app" || t.kind === "external") ? t : null,
    tint: NEWS_TINTS[hashString(post.id) % NEWS_TINTS.length],
  };
}
