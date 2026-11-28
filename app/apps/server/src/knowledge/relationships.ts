/**
 * A page's relationships: the frontmatter properties whose values are links to
 * other pages.
 *
 *   area: ["[[People & HR]]"]
 *   belongs_to: ["[[Finance policies]]"]
 *   related_to: ["[[Travel]]", "[[Company card rules]]"]
 *
 * A relationship is an ORDINARY property, written the way Obsidian and every
 * Markdown tool reads it: a `[[wikilink]]` per page, resolved like any other
 * wikilink (path, then file name, then title). Nothing else is stored, so the
 * page's `.md`, an agent and every app agree, and a type can ask for one as a
 * required property. It is a way of pointing at pages and grants nothing: a
 * link to a page someone cannot open is, for them, a link to nothing.
 *
 * Pure. The web reads the same shape in `relationsModel.ts`.
 */

import { frontmatterEntries } from "./markdown.js";
import { LIST_KEY } from "./frontmatter-set.js";

/** The three every page offers, in the order they are drawn. */
export const STANDARD_RELATIONS = ["area", "belongs_to", "related_to"] as const;

export const RELATION_NAME_MAX = 40;
/** How many pages one relationship may hold (`frontmatter-set.ts LIST_ITEMS_MAX`). */
export const RELATION_PAGES_MAX = 50;

/** Keys that are never a relationship, whatever they hold. */
const NEVER = /^(?:type|tags|aliases|title)$/i;

export class RelationInputError extends Error {
  constructor(
    readonly code: "invalid_relation" | "invalid_target",
    message: string,
  ) {
    super(message);
  }
}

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

export interface PageRelation {
  /** The frontmatter key, exactly as the page writes it. */
  key: string;
  /** The page each link names, in order, as written (no `[[ ]]`, heading or alias). */
  targets: string[];
}

/** Every relationship a page's text holds: the keys whose values are all page links. */
export function readRelationships(markdown: string): PageRelation[] {
  const out: PageRelation[] = [];
  for (const entry of frontmatterEntries(markdown)) {
    if (/^noam_/.test(entry.key) || NEVER.test(entry.key) || entry.values.length === 0) continue;
    const targets = entry.values.map(linkTarget);
    if (targets.some((t) => t === null)) continue;
    out.push({ key: entry.key, targets: targets as string[] });
  }
  return out;
}

/**
 * The frontmatter key a relationship name means on THIS page: the key the page
 * already uses for it (whatever its case or spacing), else the name in the
 * plain form new ones are written in (`Depends on` → `depends_on`). Throws for
 * a name that cannot be a property, and for a key that holds something other
 * than page links (adding a link there would replace what it holds).
 */
export function relationKeyOn(markdown: string, name: string): string {
  const trimmed = name.trim();
  const slug = relationSlug(trimmed);
  if (
    trimmed === "" ||
    trimmed.length > RELATION_NAME_MAX ||
    !LIST_KEY.test(slug) ||
    /^noam_/.test(slug) ||
    NEVER.test(slug)
  ) {
    throw new RelationInputError(
      "invalid_relation",
      `a relationship's name is 1 to ${RELATION_NAME_MAX} letters, digits and spaces (not type, tags, title, aliases or noam_*)`,
    );
  }
  const entries = frontmatterEntries(markdown);
  const existing = entries.find((e) => relationSlug(e.key) === slug);
  if (!existing) return slug;
  if (existing.values.some((v) => linkTarget(v) === null)) {
    throw new RelationInputError(
      "invalid_relation",
      `"${existing.key}" on this page holds something that is not a link to a page, so it can't be used as a relationship`,
    );
  }
  return existing.key;
}

/**
 * The link text for a page: its file name, or its whole path when another page
 * shares the name (so the link cannot land on the namesake). No `.md`.
 */
export function wikilinkFor(relPath: string, sharesName: boolean): string {
  const noExt = relPath.replace(/\.md$/i, "");
  const target = sharesName ? noExt : noExt.slice(noExt.lastIndexOf("/") + 1);
  // `|`, `#`, `[` and `]` end or split a wikilink; a name holding one can only be linked by hand.
  if (/[[\]|#]/.test(target) || target.trim() === "") {
    throw new RelationInputError("invalid_target", "this page's name has a character a link can't hold ([ ] | #)");
  }
  return `[[${target}]]`;
}
