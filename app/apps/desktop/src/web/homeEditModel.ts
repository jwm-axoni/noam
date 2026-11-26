// The Home editor (picked option B, a side panel; Banner / Links / Featured /
// News tabs, picked option A for Featured and News): pure decisions, no DOM,
// no fetch. A draft is what the
// form holds; `draftToHome` turns it into the full PUT body (PUT replaces Home
// in full) or one plain-language problem to show, on the tab it belongs to.

import type { HomeLinkTarget, OrgHome } from "../lib/homeTypes";
import { noteLabel } from "../lib/notePath";
import { cardCover, type CardCover } from "./homeModel";

export type EditTab = "banner" | "links" | "featured" | "news";

export const EDIT_TABS: readonly { tab: EditTab; label: string }[] = [
  { tab: "banner", label: "Banner" },
  { tab: "links", label: "Links" },
  { tab: "featured", label: "Featured" },
  { tab: "news", label: "News" },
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
export const LIMITS = {
  groups: 8,
  linksPerGroup: 12,
  label: 80,
  groupTitle: 80,
  title: 120,
  body: 1000,
  featured: 6,
  news: 50,
} as const;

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

/** A page on Home's Featured list, as the Featured tab shows it. */
export interface FeaturedDraft {
  key: string;
  docId: string;
  vaultId: string;
  /** Its name, or null for a page this admin can't open (kept, never shown to them). */
  title: string | null;
  team: string | null;
  /** null: not known yet (a page added in this panel). */
  verified: boolean | null;
  cover: CardCover;
  /** The server refused it: the page was deleted. */
  dead?: boolean;
}

/** One News post. `id` is the server's; a post added here has none until it is saved. */
export interface NewsDraft {
  key: string;
  id: string | null;
  title: string;
  body: string;
  groupId: string | null;
  /** What "Opens (optional)" holds: a page's name, an https address, or nothing. */
  target: string;
  kept: { docId: string; vaultId: string; text: string } | null;
  /** "Nov 24 · Jordan Miles" for a post already on Home. */
  posted: string | null;
  dead?: boolean;
}

export interface HomeDraft {
  banner: { title: string; body: string };
  groups: GroupDraft[];
  featured: FeaturedDraft[];
  news: NewsDraft[];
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
  featured: { docId: string; vaultId: string }[];
  news: {
    id: string | null;
    title: string;
    body: string;
    groupId: string | null;
    target: { kind: "note"; docId: string; vaultId: string } | { kind: "url"; href: string } | null;
  }[];
}

let seq = 0;
export const draftKey = () => `k${++seq}`;

/** The text a note link shows in the "Opens" field. */
export function keptText(target: Extract<HomeLinkTarget, { kind: "note" }>): string {
  if (target.restricted || !target.relPath) return "A note you can't open";
  return noteLabel(target.relPath);
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
function postedText(at: string | null, by: string | null | undefined): string | null {
  const t = at ? Date.parse(at) : NaN;
  const date = Number.isNaN(t) ? null : `${MONTHS[new Date(t).getMonth()]} ${new Date(t).getDate()}`;
  const parts = [date, by ?? null].filter((x): x is string => !!x);
  return parts.length > 0 ? parts.join(" · ") : null;
}

/** The top-level folder of a vault path, as the server's `teamOf` names a page's team. */
export function teamOfPath(path: string): string | null {
  const parts = path.split("/").filter(Boolean);
  return parts.length > 1 ? parts[0] : null;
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
    featured: (home?.featured ?? []).map((f) =>
      f.restricted !== false
        ? { key: draftKey(), docId: f.docId, vaultId: f.vaultId, title: null, team: null, verified: null, cover: { kind: "plain" as const } }
        : {
            key: draftKey(),
            docId: f.docId,
            vaultId: f.vaultId,
            title: f.relPath ? noteLabel(f.relPath) : f.title,
            team: f.team,
            verified: f.verified,
            cover: cardCover(f.cover, f.vaultId),
          },
    ),
    news: (home?.news ?? []).map((n) => {
      const base = {
        key: draftKey(),
        id: n.id,
        title: n.title,
        body: n.body,
        groupId: n.groupId ?? n.group?.id ?? null,
        posted: postedText(n.postedAt, n.postedBy?.name),
      };
      if (!n.target) return { ...base, target: "", kept: null };
      if (n.target.kind === "url") return { ...base, target: n.target.href, kept: null };
      const text = keptText(n.target);
      const vaultId = n.target.vaultId ?? "";
      return { ...base, target: text, kept: vaultId ? { docId: n.target.docId, vaultId, text } : null };
    }),
  };
}

/** Feature a page from the open vault: added last, or nothing when it's already there or the list is full. */
export function addFeatured(draft: HomeDraft, note: NoteChoice, vaultId: string): HomeDraft | null {
  if (draft.featured.length >= LIMITS.featured) return null;
  if (draft.featured.some((f) => f.docId === note.docId)) return null;
  const item: FeaturedDraft = {
    key: draftKey(),
    docId: note.docId,
    vaultId,
    title: noteLabel(note.path),
    team: teamOfPath(note.path),
    verified: null,
    cover: { kind: "plain" },
  };
  return { ...draft, featured: [...draft.featured, item] };
}

/** Move one Featured page from `from` to `to` (drag, or the up and down arrows). */
export function moveFeatured(draft: HomeDraft, from: number, to: number): HomeDraft {
  const list = [...draft.featured];
  if (from < 0 || from >= list.length || to < 0 || to >= list.length || from === to) return draft;
  const [item] = list.splice(from, 1);
  list.splice(to, 0, item);
  return { ...draft, featured: list };
}

/** The notes "Add a page…" offers for what was typed: matching names, not yet featured, at most `limit`. */
export function featuredSuggestions(
  query: string,
  notes: readonly NoteChoice[],
  draft: HomeDraft,
  limit = 8,
): NoteChoice[] {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const taken = new Set(draft.featured.map((f) => f.docId));
  const hits = notes.filter((n) => !taken.has(n.docId) && n.path.toLowerCase().includes(q));
  const starts = (n: NoteChoice) => (noteLabel(n.path).toLowerCase().startsWith(q) ? 0 : 1);
  return hits.sort((a, b) => starts(a) - starts(b) || noteLabel(a.path).localeCompare(noteLabel(b.path))).slice(0, limit);
}

/** The "New post" box, or the post being edited in it. */
export interface PostForm {
  /** The draft post it edits, or null for a new one. */
  editing: string | null;
  title: string;
  body: string;
  groupId: string | null;
  target: string;
  kept: NewsDraft["kept"];
}

export function emptyPostForm(): PostForm {
  return { editing: null, title: "", body: "", groupId: null, target: "", kept: null };
}

export function postFormFor(post: NewsDraft): PostForm {
  return { editing: post.key, title: post.title, body: post.body, groupId: post.groupId, target: post.target, kept: post.kept };
}

export function postFormEmpty(form: PostForm): boolean {
  return !form.title.trim() && !form.body.trim() && !form.target.trim();
}

/**
 * Whether the post box holds text the draft does not: a new post with anything typed, or an
 * edited post that differs from its row. Opening another post must not throw that away.
 */
export function postFormDirty(form: PostForm, news: readonly NewsDraft[]): boolean {
  if (!form.editing) return !postFormEmpty(form);
  const row = news.find((n) => n.key === form.editing);
  if (!row) return !postFormEmpty(form);
  const saved = postFormFor(row);
  return (
    form.title !== saved.title || form.body !== saved.body || form.groupId !== saved.groupId || form.target !== saved.target
  );
}

/** The refusal shown when Edit is pressed on another post while the box holds unsaved text. */
export const POST_FORM_BUSY = "Add or discard the post you're writing first.";

/**
 * Put the box's post into the draft: a new one goes on top (newest first),
 * an edited one stays where it is and keeps its id. Refused in plain words.
 */
export function applyPostForm(
  draft: HomeDraft,
  form: PostForm,
  notes: readonly NoteChoice[],
  vaultId: string,
): { ok: true; draft: HomeDraft } | { ok: false; message: string } {
  const title = form.title.trim();
  if (!title) return { ok: false, message: "Give the post a title." };
  if (/[\r\n]/.test(title)) return { ok: false, message: "The post's title must be one line." };
  if (title.length > LIMITS.title) return { ok: false, message: `The post's title is over ${LIMITS.title} characters.` };
  if (form.body.trim().length > LIMITS.body) {
    return { ok: false, message: `The post's text is over ${LIMITS.body.toLocaleString("en-US")} characters.` };
  }
  if (form.target.trim()) {
    const t = resolveTarget({ key: "", label: title, icon: "", color: 0, target: form.target, kept: form.kept }, notes, vaultId);
    if (!t.ok) return { ok: false, message: t.message };
  }
  const fields = { title, body: form.body.trim(), groupId: form.groupId, target: form.target.trim(), kept: form.kept };
  if (form.editing) {
    if (!draft.news.some((n) => n.key === form.editing)) return { ok: false, message: "That post was removed." };
    return { ok: true, draft: { ...draft, news: draft.news.map((n) => (n.key === form.editing ? { ...n, ...fields, dead: false } : n)) } };
  }
  if (draft.news.length >= LIMITS.news) return { ok: false, message: `Home holds at most ${LIMITS.news} posts. Remove an old one first.` };
  const post: NewsDraft = { key: draftKey(), id: null, posted: null, ...fields };
  return { ok: true, draft: { ...draft, news: [post, ...draft.news] } };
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
  if (draft.featured.length > LIMITS.featured) {
    return { ok: false, tab: "featured", message: `Home features at most ${LIMITS.featured} pages.` };
  }
  const featured = draft.featured.map((f) => ({ docId: f.docId, vaultId: f.vaultId }));
  const news: HomePut["news"] = [];
  for (const n of draft.news) {
    const name = n.title.trim() || "A post";
    if (!n.title.trim()) return { ok: false, tab: "news", message: "Every post needs a title." };
    let target: HomePut["news"][number]["target"] = null;
    if (n.target.trim()) {
      const t = resolveTarget({ key: n.key, label: name, icon: "", color: 0, target: n.target, kept: n.kept }, notes, vaultId);
      if (!t.ok) return { ok: false, tab: "news", message: `"${name}": ${t.message}` };
      target = t.target;
    }
    news.push({ id: n.id, title: n.title.trim(), body: n.body.trim(), groupId: n.groupId, target });
  }
  return { ok: true, home: { banner, linkGroups, featured, news } };
}

/** A refused save, in plain words, with the tab to show it on when the code says. */
export function saveErrorText(e: unknown): { tab: EditTab | null; message: string } {
  const status = typeof e === "object" && e !== null && "status" in e ? (e as { status: unknown }).status : null;
  const body = typeof e === "object" && e !== null && "body" in e ? (e as { body: unknown }).body : null;
  const code = typeof body === "object" && body !== null && "code" in body ? String((body as { code: unknown }).code) : null;
  if (status === 403) return { tab: null, message: "Only workspace owners and admins can edit Home." };
  if (status === 409 || code === "home_changed" || code === "unknown_post") {
    return {
      tab: null,
      message: "Someone changed Home while you were editing (maybe an agent posting news). Close this panel to see their change, then make yours again.",
    };
  }
  if (status === 413 || code === "body_too_large" || code === "home_too_large") return { tab: null, message: "That's too much to save at once. Trim some links or text." };
  switch (code) {
    case "invalid_characters":
      return { tab: null, message: "Some text has hidden formatting characters (often from a paste). Retype it and save again." };
    case "unknown_note":
      return { tab: null, message: "Something on Home points at a page that no longer exists. Pick another page." };
    case "unknown_group":
      return { tab: "news", message: "A post is from a team that no longer exists. Pick another team." };
    case "too_many_featured":
      return { tab: "featured", message: `Home features at most ${LIMITS.featured} pages.` };
    case "too_many_news":
      return { tab: "news", message: `Home holds at most ${LIMITS.news} posts. Remove an old one first.` };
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

/**
 * Mark everything pointing at a deleted page (`ids`) as dead: kept links,
 * featured pages and post links. Returns the draft, the names and the first tab hit.
 */
export function markDeadLinks(draft: HomeDraft, ids: readonly string[]): { draft: HomeDraft; names: string[]; tab: EditTab | null } {
  const names: string[] = [];
  let tab: EditTab | null = null;
  const hit = (t: EditTab, name: string) => {
    names.push(name);
    tab ??= t;
  };
  const groups = draft.groups.map((g) => ({
    ...g,
    links: g.links.map((l) => {
      if (l.kept && ids.includes(l.kept.docId) && l.target.trim() === l.kept.text) {
        hit("links", l.label.trim() || "A link");
        return { ...l, dead: true };
      }
      return l;
    }),
  }));
  const featured = draft.featured.map((f) => {
    if (!ids.includes(f.docId)) return f;
    hit("featured", f.title ?? "A featured page");
    return { ...f, dead: true };
  });
  const news = draft.news.map((n) => {
    if (n.kept && ids.includes(n.kept.docId) && n.target.trim() === n.kept.text) {
      hit("news", n.title.trim() || "A post");
      return { ...n, dead: true };
    }
    return n;
  });
  return { draft: { ...draft, groups, featured, news }, names, tab };
}

/** Did the draft change from what was loaded? (Cancel asks before throwing edits away.) */
export function draftChanged(a: HomeDraft, b: HomeDraft): boolean {
  const strip = (d: HomeDraft) =>
    JSON.stringify({
      banner: d.banner,
      groups: d.groups.map((g) => ({ t: g.title, l: g.links.map((l) => [l.label, l.icon, l.color, l.target]) })),
      featured: d.featured.map((f) => f.docId),
      news: d.news.map((n) => [n.id, n.title, n.body, n.groupId, n.target]),
    });
  return strip(a) !== strip(b);
}
