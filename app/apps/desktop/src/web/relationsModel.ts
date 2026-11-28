// A page's relationships (picked option A, "Properties side panel"): the
// properties whose values are links to other pages.
//
//   area: ["[[People & HR]]"]
//   belongs_to: ["[[Finance policies]]"]
//   related_to: ["[[Travel]]", "[[Company card rules]]"]
//
// A relationship is an ORDINARY property, written the way Obsidian and every
// Markdown tool reads it, so the page's `.md`, an agent and the panel agree.
// The server reads the same shape in `knowledge/relationships.ts`. Pure: every
// decision the panel makes (which properties are relationships, the groups it
// draws, the one edit an add or a remove makes, the link text for a page, what
// the page search offers) is here and tested without a DOM.

import type { Text } from "@codemirror/state";
import type { FrontmatterRange } from "../lib/editor/frontmatter";
import { planAddProperty, planDeleteProperty, planSetValue, type SpanChange } from "../lib/frontmatter/edit";
import type { PropEntry } from "../lib/frontmatter/parse";
import { resolveWikilink } from "./links";
import type { WebTreeNote } from "./tree";

/** The three every page offers, in the order they are drawn. */
export const STANDARD_RELATIONS = ["area", "belongs_to", "related_to"] as const;

export const RELATION_NAME_MAX = 40;
/** How many pages one relationship holds (the server's `RELATION_PAGES_MAX`). */
export const RELATION_PAGES_MAX = 50;

/** Keys that are never a relationship, whatever they hold. */
const NEVER = /^(?:type|tags|aliases|title)$/i;

const LINK = /^\[\[([^[\]|#]+)(?:#[^[\]|]*)?(?:\|[^[\]]*)?\]\]$/;

/** The page a `[[Name]]`, `[[Folder/Name#Heading]]` or `[[Name|shown]]` value names, or null when it is no link. */
export function linkTarget(raw: string): string | null {
  const m = LINK.exec(raw.trim());
  const target = m?.[1]?.trim().replace(/\.md$/i, "") ?? "";
  return target === "" ? null : target;
}

/** Two spellings of one relationship: "Belongs to", `belongs_to`, `belongs-to`. */
export function relationSlug(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[\s_-]+/g, "_");
}

/** "Belongs to" for `belongs_to`. */
export function relationLabel(key: string): string {
  const spaced = key.replace(/[_-]+/g, " ").trim();
  return spaced ? spaced[0]!.toUpperCase() + spaced.slice(1) : key;
}

/** What a property holds, as a list of texts: null for a number, a checkbox or a date. */
function entryItems(entry: PropEntry): string[] | null {
  if (entry.value.kind === "list") return entry.value.value;
  if (entry.value.kind === "text") return entry.value.value === "" ? [] : [entry.value.value];
  return null;
}

const reserved = (key: string) => /^noam_/i.test(key) || NEVER.test(key);

/**
 * Is this property a relationship? One that holds only links to pages is. An
 * EMPTY one is when its name is one of the standard three or one the page's
 * type says holds pages (`offered`), so a new page of a type shows an empty
 * group to fill instead of an empty text box.
 */
export function isRelationEntry(entry: PropEntry, offered: readonly string[] = []): boolean {
  if (reserved(entry.key)) return false;
  const items = entryItems(entry);
  if (!items) return false;
  if (items.length > 0) return items.every((i) => linkTarget(i) !== null);
  const slug = relationSlug(entry.key);
  return (STANDARD_RELATIONS as readonly string[]).includes(slug) || offered.some((k) => relationSlug(k) === slug);
}

export interface RelationGroup {
  /** The frontmatter key: the page's own spelling when it has the property, else the one a first add writes. */
  key: string;
  label: string;
  /** The page each link names, in order, as written (no `[[ ]]`, heading or alias). */
  targets: string[];
  /** The property on the page, or null while it has none yet. */
  entry: PropEntry | null;
}

/**
 * The groups the panel draws, in order: the standard three (always, unless the
 * page uses that name for something that is not a link), then what the page's
 * type says holds pages, then every other property that holds only links, in
 * the page's own order, then the ones just named here that hold nothing yet.
 */
export function relationGroups(
  entries: readonly PropEntry[],
  offered: readonly string[] = [],
  pending: readonly string[] = [],
): RelationGroup[] {
  const out: RelationGroup[] = [];
  const used = new Set<PropEntry>();
  const slugs = new Set<string>();
  const group = (entry: PropEntry): RelationGroup => ({
    key: entry.key,
    label: relationLabel(entry.key),
    targets: (entryItems(entry) ?? []).map((i) => linkTarget(i)!),
    entry,
  });
  const named = (name: string) => {
    const slug = relationSlug(name);
    if (slug === "" || slugs.has(slug) || reserved(slug)) return;
    const mine = entries.filter((e) => relationSlug(e.key) === slug);
    const entry = mine.find((e) => isRelationEntry(e, [name]));
    // The name is taken by a property that is not a link: no group, and nothing to overwrite.
    if (!entry && mine.length > 0) return;
    slugs.add(slug);
    if (entry) {
      used.add(entry);
      out.push(group(entry));
    } else {
      out.push({ key: slug, label: relationLabel(slug), targets: [], entry: null });
    }
  };
  for (const key of STANDARD_RELATIONS) named(key);
  for (const key of offered) named(key);
  for (const entry of entries) {
    if (used.has(entry) || !isRelationEntry(entry, offered)) continue;
    used.add(entry);
    slugs.add(relationSlug(entry.key));
    out.push(group(entry));
  }
  for (const key of pending) named(key);
  return out;
}

/** The type a page says it is: the first value of its `type` property, or null. */
export function pageTypeOf(entries: readonly PropEntry[]): string | null {
  const value = entries.find((e) => e.key === "type")?.value;
  const named = value?.kind === "text" ? value.value : value?.kind === "list" ? (value.value[0] ?? "") : "";
  return named.trim() === "" ? null : named.trim();
}

/** The pages-kind properties of the type a page says it is (case-insensitive), for `offered`. */
export function typeRelationKeys(
  types: readonly { name: string; properties: readonly { key: string; kind: string }[] }[] | null,
  pageType: string | null,
): string[] {
  if (!types || !pageType) return [];
  const wanted = pageType.trim().toLowerCase();
  const type = types.find((t) => t.name.trim().toLowerCase() === wanted);
  return type ? type.properties.filter((p) => p.kind === "pages").map((p) => p.key) : [];
}

/**
 * Why a new relationship can't have this name, in plain words, or null. The
 * name becomes a property (`Depends on` is written `depends_on`).
 */
export function relationNameProblem(name: string, entries: readonly PropEntry[], groups: readonly RelationGroup[]): string | null {
  const trimmed = name.trim();
  if (trimmed === "") return "Give it a name.";
  if (trimmed.length > RELATION_NAME_MAX) return `Keep the name to ${RELATION_NAME_MAX} characters.`;
  if (!/^[\p{L}\p{N}][\p{L}\p{N} _-]*$/u.test(trimmed)) return "Use letters, numbers and spaces.";
  const slug = relationSlug(trimmed);
  if (reserved(slug)) return "That name is used for something else.";
  if (groups.some((g) => relationSlug(g.key) === slug)) return "This page already has that one.";
  if (entries.some((e) => relationSlug(e.key) === slug)) return "A property on this page already has that name.";
  return null;
}

const stem = (path: string) => path.replace(/\.md$/i, "");
const base = (path: string) => path.slice(path.lastIndexOf("/") + 1);

/**
 * The link text for a page: its file name, or its whole path when another page
 * shares the name (so the link cannot land on the namesake). Null for a name a
 * link cannot hold (`[ ] | #`).
 */
export function linkFor(note: Pick<WebTreeNote, "docId" | "path">, notes: readonly Pick<WebTreeNote, "docId" | "path">[]): string | null {
  const name = base(note.path).toLowerCase();
  const shared = notes.some((n) => n.docId !== note.docId && base(n.path).toLowerCase() === name);
  const target = shared ? stem(note.path) : stem(base(note.path));
  if (target.trim() === "" || /[[\]|#]/.test(target)) return null;
  return `[[${target}]]`;
}

export type RelationPlan = { ok: true; changes: SpanChange[] } | { ok: false; reason: string };

/** Add one page to a relationship: one change to that property, or the new property's line. */
export function planAddTarget(
  doc: Text,
  fm: FrontmatterRange | null,
  entries: readonly PropEntry[],
  group: Pick<RelationGroup, "key" | "entry">,
  note: Pick<WebTreeNote, "docId" | "path">,
  notes: readonly Pick<WebTreeNote, "docId" | "path">[],
): RelationPlan {
  const link = linkFor(note, notes);
  if (!link) return { ok: false, reason: "That page's name has a character a link can't hold ([ ] | #)." };
  if (!group.entry) {
    return { ok: true, changes: planAddProperty(doc, fm, entries, group.key, { kind: "list", value: [link] }) };
  }
  const items = entryItems(group.entry) ?? [];
  if (items.some((i) => resolveWikilink(notes, linkTarget(i) ?? "")?.docId === note.docId)) return { ok: true, changes: [] };
  if (items.length >= RELATION_PAGES_MAX) return { ok: false, reason: `One relationship holds ${RELATION_PAGES_MAX} pages at most.` };
  return { ok: true, changes: planSetValue(group.entry, { kind: "list", value: [...items, link] }) };
}

/** Take the page at `index` out of a relationship; the last one takes the property's line with it. */
export function planRemoveTarget(doc: Text, entry: PropEntry, index: number): SpanChange[] {
  const items = entryItems(entry) ?? [];
  if (index < 0 || index >= items.length) return [];
  const left = items.filter((_, i) => i !== index);
  return left.length === 0 ? planDeleteProperty(doc, entry) : planSetValue(entry, { kind: "list", value: left });
}

export interface RelationCard {
  /** What the link says, as written. */
  target: string;
  /** The page it opens, or null when no page this person can open has that name. */
  note: WebTreeNote | null;
}

/** Each link of a group with the page it names in this person's tree. */
export function relationCards(group: Pick<RelationGroup, "targets">, notes: readonly WebTreeNote[]): RelationCard[] {
  return group.targets.map((target) => ({ target, note: resolveWikilink(notes, target) }));
}

/** A card's name: the page's own name, else the link's last part. */
export function cardLabel(card: RelationCard): string {
  return card.note ? card.note.label : base(card.target);
}

export const PICKER_ROWS = 8;

/**
 * The pages the "Add" search offers: every page this person can open except
 * this one, the ones already in the group and the hidden kinds; all typed words
 * must be in the name or its folders; names that start with what was typed
 * first, then by name.
 */
export function pickerRows(
  notes: readonly WebTreeNote[],
  query: string,
  exclude: ReadonlySet<string>,
  limit = PICKER_ROWS,
): WebTreeNote[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const first = words[0] ?? "";
  return notes
    .filter((n) => !n.hidden && !exclude.has(n.docId))
    .filter((n) => {
      const hay = stem(n.path).toLowerCase();
      return words.every((w) => hay.includes(w));
    })
    .map((n) => ({ n, lead: first !== "" && n.label.toLowerCase().startsWith(first) ? 0 : 1 }))
    .sort((a, b) => a.lead - b.lead || a.n.label.localeCompare(b.n.label, undefined, { sensitivity: "base" }) || a.n.path.localeCompare(b.n.path))
    .slice(0, limit)
    .map((r) => r.n);
}

/** The folders a page sits in, for the search row's second line ("" at the root). */
export function cardFolder(path: string): string {
  const cut = path.lastIndexOf("/");
  return cut < 0 ? "" : path.slice(0, cut).replace(/\//g, " / ");
}
