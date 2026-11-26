// The Home editor (picked option B, a side panel with Banner / Links /
// Announcement tabs): pure decisions, no DOM, no fetch. A draft is what the
// form holds; `draftToHome` turns it into the full PUT body (PUT replaces Home
// in full) or one plain-language problem to show, on the tab it belongs to.

import type { HomeLinkTarget, OrgHome } from "../lib/homeTypes";
import { noteLabel } from "../lib/notePath";

export type EditTab = "banner" | "links" | "announcement";

export const EDIT_TABS: readonly { tab: EditTab; label: string }[] = [
  { tab: "banner", label: "Banner" },
  { tab: "links", label: "Links" },
  { tab: "announcement", label: "Announcement" },
];

/** The icons the server accepts (`portal/settings.ts HOME_ICONS`), with names for the picker. */
export const EDIT_ICONS: readonly { icon: string; label: string }[] = [
  { icon: "hand", label: "Wave" },
  { icon: "book", label: "Book" },
  { icon: "org", label: "Org chart" },
  { icon: "heart", label: "Heart" },
  { icon: "card", label: "Card" },
  { icon: "map", label: "Map" },
  { icon: "laptop", label: "Laptop" },
  { icon: "wifi", label: "Wi-Fi" },
  { icon: "help", label: "Help" },
  { icon: "users", label: "People" },
  { icon: "code", label: "Code" },
];
export const COLOR_COUNT = 8;

// Mirrors of the server's limits, so the form can say so before a round trip.
export const LIMITS = { groups: 8, linksPerGroup: 12, label: 80, groupTitle: 80, title: 120, body: 1000 } as const;

/** A note the link can point at: the open vault's notes, by filename stem. */
export interface NoteChoice {
  docId: string;
  path: string;
}

export interface LinkDraft {
  key: string;
  label: string;
  icon: string;
  color: number;
  /** What the "Opens" field shows: a note's name or a web address. */
  target: string;
  /**
   * The note link as it was loaded, kept verbatim while `target` still reads
   * `kept.text`: a note in another vault, or one this admin cannot open, must
   * survive a save it was never part of.
   */
  kept: { docId: string; vaultId: string; text: string } | null;
  /** The server refused this kept link: its note was deleted. */
  dead?: boolean;
}

export interface GroupDraft {
  key: string;
  title: string;
  links: LinkDraft[];
}

export interface HomeDraft {
  banner: { title: string; body: string };
  groups: GroupDraft[];
  announcement: { title: string; body: string };
}

export interface HomePut {
  banner: { title: string; body: string } | null;
  linkGroups: {
    title: string;
    links: {
      label: string;
      icon: string;
      color: number;
      target: { kind: "note"; docId: string; vaultId: string } | { kind: "url"; href: string };
    }[];
  }[];
  announcement: { title: string; body: string } | null;
}

let seq = 0;
export const draftKey = () => `k${++seq}`;

/** The text a note link shows in the "Opens" field. */
export function keptText(target: Extract<HomeLinkTarget, { kind: "note" }>): string {
  if (target.restricted || !target.relPath) return "A note you can't open";
  return noteLabel(target.relPath);
}

export function homeToDraft(home: OrgHome | null): HomeDraft {
  return {
    banner: { title: home?.banner?.title ?? "", body: home?.banner?.body ?? "" },
    groups: (home?.linkGroups ?? []).map((g) => ({
      key: draftKey(),
      title: g.title,
      links: g.links.map((l) => {
        if (l.target.kind === "url") {
          return { key: draftKey(), label: l.label, icon: l.icon, color: l.color, target: l.target.href, kept: null };
        }
        const text = keptText(l.target);
        const vaultId = l.target.vaultId ?? "";
        return {
          key: draftKey(),
          label: l.label,
          icon: l.icon,
          color: l.color,
          target: text,
          kept: vaultId ? { docId: l.target.docId, vaultId, text } : null,
        };
      }),
    })),
    announcement: { title: home?.announcement?.title ?? "", body: home?.announcement?.body ?? "" },
  };
}

export function emptyLink(color = 0): LinkDraft {
  return { key: draftKey(), label: "", icon: "book", color: color % COLOR_COUNT, target: "", kept: null };
}

export function emptyGroup(): GroupDraft {
  return { key: draftKey(), title: "", links: [emptyLink()] };
}

export type DraftResult = { ok: true; home: HomePut } | { ok: false; tab: EditTab; message: string };

// "scheme://…", a bare dangerous scheme, or "www." reads as a web address; a
// note named "Q3: plan" does not.
const looksLikeUrl = (s: string) =>
  /^[a-z][a-z0-9+.-]*:\/\//i.test(s) || /^(javascript|data|vbscript|mailto|file|tel):/i.test(s) || /^www\./i.test(s);

/**
 * Resolve what someone typed in "Opens": a web address (https only), or the
 * name of a note in the open vault (its filename stem, any case; a path also
 * works). Unchanged text keeps the link it was loaded with.
 */
export function resolveTarget(
  link: LinkDraft,
  notes: readonly NoteChoice[],
  vaultId: string,
): { ok: true; target: HomePut["linkGroups"][number]["links"][number]["target"] } | { ok: false; message: string } {
  const text = link.target.trim();
  if (link.kept && text === link.kept.text) {
    return { ok: true, target: { kind: "note", docId: link.kept.docId, vaultId: link.kept.vaultId } };
  }
  if (!text) return { ok: false, message: `Say what "${link.label.trim() || "this link"}" opens: a note's name or a web address.` };
  if (looksLikeUrl(text)) {
    let url: URL;
    try {
      url = new URL(/^www\./i.test(text) ? `https://${text}` : text);
    } catch {
      return { ok: false, message: `"${text}" isn't a web address.` };
    }
    if (url.protocol !== "https:") return { ok: false, message: `Web links must start with https:// ("${text}").` };
    if (url.username || url.password) return { ok: false, message: "A web link can't include a username or password." };
    return { ok: true, target: { kind: "url", href: url.toString() } };
  }
  const want = text.replace(/\.md$/i, "").toLowerCase();
  const byPath = notes.filter((n) => n.path.replace(/\.md$/i, "").toLowerCase() === want);
  const matches = byPath.length > 0 ? byPath : notes.filter((n) => noteLabel(n.path).toLowerCase() === want);
  if (matches.length === 1) return { ok: true, target: { kind: "note", docId: matches[0].docId, vaultId } };
  if (matches.length > 1) {
    return { ok: false, message: `More than one note is called "${text}". Type its folder too, like "${matches[0].path.replace(/\.md$/i, "")}".` };
  }
  return { ok: false, message: `No note called "${text}" in this workspace. Pick one from the list, or paste an https:// address.` };
}

type Fail = Extract<DraftResult, { ok: false }>;

function block(b: { title: string; body: string }, tab: EditTab, what: string): Fail | { title: string; body: string } | null {
  const title = b.title.trim();
  const body = b.body.trim();
  if (!title && !body) return null;
  if (!title) return { ok: false, tab, message: `Give the ${what} a title.` };
  if (/[\r\n]/.test(title)) return { ok: false, tab, message: `The ${what}'s title must be one line.` };
  if (title.length > LIMITS.title) return { ok: false, tab, message: `The ${what}'s title is over ${LIMITS.title} characters.` };
  if (body.length > LIMITS.body) return { ok: false, tab, message: `The ${what}'s message is over ${LIMITS.body.toLocaleString("en-US")} characters.` };
  return { title, body };
}

const isFailure = (x: Fail | { title: string; body: string } | null): x is Fail => x !== null && "ok" in x;

/** The whole PUT body, or the first problem to fix. Blank rows and empty blocks are dropped, not refused. */
export function draftToHome(draft: HomeDraft, notes: readonly NoteChoice[], vaultId: string): DraftResult {
  const banner = block(draft.banner, "banner", "banner");
  if (isFailure(banner)) return banner;
  const announcement = block(draft.announcement, "announcement", "announcement");
  if (isFailure(announcement)) return announcement;

  const linkGroups: HomePut["linkGroups"] = [];
  for (const g of draft.groups) {
    const rows = g.links.filter((l) => l.label.trim() || l.target.trim());
    const title = g.title.trim();
    if (!title && rows.length === 0) continue;
    if (!title) return { ok: false, tab: "links", message: "Give every group of links a name." };
    if (title.length > LIMITS.groupTitle) return { ok: false, tab: "links", message: `"${title.slice(0, 30)}…" is over ${LIMITS.groupTitle} characters.` };
    if (rows.length > LIMITS.linksPerGroup) return { ok: false, tab: "links", message: `"${title}" has more than ${LIMITS.linksPerGroup} links.` };
    const links: HomePut["linkGroups"][number]["links"] = [];
    for (const l of rows) {
      const label = l.label.trim();
      if (!label) return { ok: false, tab: "links", message: `A link in "${title}" needs a name.` };
      if (label.length > LIMITS.label) return { ok: false, tab: "links", message: `"${label.slice(0, 30)}…" is over ${LIMITS.label} characters.` };
      const t = resolveTarget(l, notes, vaultId);
      if (!t.ok) return { ok: false, tab: "links", message: t.message };
      links.push({ label, icon: l.icon, color: l.color, target: t.target });
    }
    linkGroups.push({ title, links });
  }
  if (linkGroups.length > LIMITS.groups) return { ok: false, tab: "links", message: `Home holds at most ${LIMITS.groups} groups of links.` };
  return { ok: true, home: { banner, linkGroups, announcement } };
}

/** A refused save, in plain words, with the tab to show it on when the code says. */
export function saveErrorText(e: unknown): { tab: EditTab | null; message: string } {
  const status = typeof e === "object" && e !== null && "status" in e ? (e as { status: unknown }).status : null;
  const body = typeof e === "object" && e !== null && "body" in e ? (e as { body: unknown }).body : null;
  const code = typeof body === "object" && body !== null && "code" in body ? String((body as { code: unknown }).code) : null;
  if (status === 403) return { tab: null, message: "Only workspace owners and admins can edit Home." };
  if (status === 413 || code === "body_too_large") return { tab: null, message: "That's too much to save at once. Trim some links or text." };
  switch (code) {
    case "invalid_characters":
      return { tab: null, message: "Some text has hidden formatting characters (often from a paste). Retype it and save again." };
    case "unknown_note":
      return { tab: "links", message: "A link points at a note that no longer exists. Pick another note." };
    case "unknown_vault":
      return { tab: "links", message: "A link points at a workspace that isn't part of this one any more." };
    case "invalid_url":
      return { tab: "links", message: "A web link isn't a valid https:// address." };
    case "invalid_icon":
    case "invalid_color":
      return { tab: "links", message: "A link's icon or colour wasn't accepted. Pick it again." };
  }
  return { tab: null, message: e instanceof Error && e.message ? e.message : "Couldn't save Home. Try again." };
}

/**
 * The doc ids of links the server refused as deleted (400 `unknown_note`):
 * the body's `docId` when the server names it, else the id in its message.
 */
export function deadLinkIds(e: unknown): string[] {
  const body = typeof e === "object" && e !== null && "body" in e ? (e as { body: unknown }).body : null;
  if (typeof body !== "object" || body === null || (body as { code?: unknown }).code !== "unknown_note") return [];
  const b = body as { docId?: unknown; docIds?: unknown; error?: unknown };
  if (Array.isArray(b.docIds)) return b.docIds.filter((x): x is string => typeof x === "string");
  if (typeof b.docId === "string") return [b.docId];
  const m = typeof b.error === "string" ? /Linked note (\S+) is not/.exec(b.error) : null;
  return m ? [m[1]] : [];
}

/** Mark the kept links pointing at `ids` as dead; returns the draft and how many matched. */
export function markDeadLinks(draft: HomeDraft, ids: readonly string[]): { draft: HomeDraft; names: string[] } {
  const names: string[] = [];
  const groups = draft.groups.map((g) => ({
    ...g,
    links: g.links.map((l) => {
      if (l.kept && ids.includes(l.kept.docId) && l.target.trim() === l.kept.text) {
        names.push(l.label.trim() || "A link");
        return { ...l, dead: true };
      }
      return l;
    }),
  }));
  return { draft: { ...draft, groups }, names };
}

/** Did the draft change from what was loaded? (Cancel asks before throwing edits away.) */
export function draftChanged(a: HomeDraft, b: HomeDraft): boolean {
  const strip = (d: HomeDraft) =>
    JSON.stringify({
      banner: d.banner,
      announcement: d.announcement,
      groups: d.groups.map((g) => ({ t: g.title, l: g.links.map((l) => [l.label, l.icon, l.color, l.target]) })),
    });
  return strip(a) !== strip(b);
}
