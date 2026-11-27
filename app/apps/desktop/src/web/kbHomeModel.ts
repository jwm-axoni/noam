import type { KnowledgeBaseTree } from "../lib/api";
import type { NoteListItem } from "../lib/sidebarTypes";
import { itemTitle } from "./sidebarModel";

// The knowledge base front page (picked option B "Wiki front page", mockups +
// parity list in docs/design/sidebar-v2/) and the list its "See all" opens
// (option A's list, grouped by section). Everything is cut from ONE read, the
// knowledge base's own tree, which already answers each reader with the pages
// and the text they may see (a published-only reader gets published pages).
//
// A SECTION is the first folder under the knowledge base: "Knowledge base/HR/
// Leave.md" is in HR. A page right under the knowledge base is in General.

export type KbPage = KnowledgeBaseTree["pages"][number];

export const GENERAL_SECTION = "General";
/** Pages a section's card lists before "See all". */
export const CARD_PAGES = 4;
export const RECENT_VERIFIED = 3;
/** Search results the front page lists under its box. */
export const SEARCH_RESULTS_MAX = 8;

/** The section a page sits in, by its path under the knowledge base (null = General). */
export function sectionOf(kbPath: string, relPath: string): string | null {
  const prefix = `${kbPath.toLowerCase()}/`;
  const rest = relPath.toLowerCase().startsWith(prefix) ? relPath.slice(prefix.length) : relPath;
  const parts = rest.split("/").filter(Boolean);
  return parts.length > 1 ? parts[0] : null;
}

export function sectionKey(name: string | null): string {
  return name === null ? "none" : `s:${name.toLowerCase()}`;
}

/** A tree page as a list row. `section` is what the list groups by. */
export function kbListItem(kbPath: string, p: KbPage): NoteListItem {
  return {
    docId: p.docId,
    relPath: p.relPath,
    excerpt: p.excerpt ?? null,
    // The shield means "what you are reading is the verified text"; a draft or a page in review says so.
    approval: p.status === "verified" || p.access === "published" ? "approved" : "draft",
    freshness: p.access === "live" && p.status === "in_review" ? "due" : null,
    team: null,
    updatedAt: p.updatedAt ?? p.publishedAt ?? null,
    ownerName: p.ownerName ?? null,
    tags: p.tags ?? [],
    icon: p.icon ?? null,
    type: p.type ?? null,
    section: sectionOf(kbPath, p.relPath) ?? GENERAL_SECTION,
  };
}

export function kbListItems(tree: KnowledgeBaseTree): NoteListItem[] {
  return tree.pages.map((p) => kbListItem(tree.knowledgeBase.path, p));
}

/** Newest first; a page with no date goes last, then by name so the order never jumps. */
function byNewest(a: NoteListItem, b: NoteListItem): number {
  const ta = a.updatedAt ? Date.parse(a.updatedAt) : 0;
  const tb = b.updatedAt ? Date.parse(b.updatedAt) : 0;
  return tb - ta || itemTitle(a.relPath).localeCompare(itemTitle(b.relPath));
}

/** The knowledge base list sorts in the browser (its rows are all loaded). */
export function sortKbRows(items: readonly NoteListItem[], sort: "updated" | "title" | "created"): NoteListItem[] {
  const out = [...items];
  if (sort === "title") out.sort((a, b) => itemTitle(a.relPath).localeCompare(itemTitle(b.relPath), undefined, { sensitivity: "base" }));
  else out.sort(byNewest);
  return out;
}

/** An outline icon for a section, guessed from its name (a section has no icon of its own yet). */
export function sectionIcon(name: string): string {
  const n = name.toLowerCase();
  const has = (...words: string[]) => words.some((w) => new RegExp(`(^|[^a-z])${w}([^a-z]|$)`).test(n));
  if (has("hr", "people", "hiring", "team", "onboarding")) return "users";
  if (has("finance", "expenses", "billing", "pricing", "payroll")) return "receipt-text";
  if (has("it", "security", "access", "privacy")) return "lock";
  if (has("legal", "compliance", "contracts")) return "scale";
  if (has("sales", "customers", "deals")) return "handshake";
  if (has("marketing", "brand", "news")) return "megaphone";
  if (has("engineering", "product", "data")) return "workflow";
  return "book-open";
}

export interface KbSection {
  key: string;
  name: string;
  icon: string;
  count: number;
  /** Its most recently verified (else updated) pages, at most {@link CARD_PAGES}. */
  top: NoteListItem[];
  /** The page "See all" opens beside the list: the section's newest. */
  firstDocId: string | null;
}

/** One card per section, biggest first, General last. */
export function kbSections(tree: KnowledgeBaseTree): KbSection[] {
  const by = new Map<string, { name: string; items: NoteListItem[] }>();
  // When each page was last VERIFIED. A row's own time is its last edit for someone
  // who reads drafts, so the cards never order by it.
  const verifiedAt = new Map(tree.pages.map((p) => [p.docId, p.publishedAt ? Date.parse(p.publishedAt) : 0]));
  const byVerified = (a: NoteListItem, b: NoteListItem) =>
    (verifiedAt.get(b.docId) ?? 0) - (verifiedAt.get(a.docId) ?? 0) || byNewest(a, b);
  for (const it of kbListItems(tree)) {
    const name = it.section ?? GENERAL_SECTION;
    const key = name === GENERAL_SECTION ? "none" : sectionKey(name);
    const g = by.get(key) ?? { name, items: [] };
    g.items.push(it);
    by.set(key, g);
  }
  return [...by.entries()]
    .map(([key, g]) => {
      const sorted = [...g.items].sort(byNewest);
      // Verified pages lead the card, the most recently verified first: the front page is the trusted view.
      const top = [
        ...sorted.filter((i) => i.approval === "approved").sort(byVerified),
        ...sorted.filter((i) => i.approval !== "approved"),
      ].slice(0, CARD_PAGES);
      return { key, name: g.name, icon: sectionIcon(g.name), count: g.items.length, top, firstDocId: sorted[0]?.docId ?? null };
    })
    .sort((a, b) => {
      const lastA = a.key === "none" ? 1 : 0;
      const lastB = b.key === "none" ? 1 : 0;
      return lastA - lastB || b.count - a.count || a.name.localeCompare(b.name);
    });
}

/** "RECENTLY VERIFIED": the newest verifications this reader can see. */
export function recentlyVerified(tree: KnowledgeBaseTree): { item: NoteListItem; at: string }[] {
  const kbPath = tree.knowledgeBase.path;
  return tree.pages
    .filter((p) => p.publishedAt && (p.status === "verified" || p.access === "published"))
    .sort((a, b) => Date.parse(b.publishedAt!) - Date.parse(a.publishedAt!))
    .slice(0, RECENT_VERIFIED)
    .map((p) => ({ item: kbListItem(kbPath, p), at: p.publishedAt! }));
}

/** "Demo Team knowledge base" / "People team knowledge base". */
export function kbTitle(spaceName: string): string {
  return `${spaceName} knowledge base`;
}

/** The line under the title: who it is for, then "24 pages, 3 sections." */
export function kbSubtitle(kind: "company" | "team", pages: number, sections: number): string {
  const lead =
    kind === "company"
      ? "The company wiki. Every page here is verified by its owner."
      : "This team's wiki. Every page here is verified by its owner.";
  if (pages === 0) return lead;
  const p = `${pages.toLocaleString("en-US")} ${pages === 1 ? "page" : "pages"}`;
  const s = `${sections} ${sections === 1 ? "section" : "sections"}`;
  return `${lead} ${p}, ${s}.`;
}

/** The front page's box: pages whose name, preview, section or tags hold every typed word, best (name) matches first. */
export function searchKb(tree: KnowledgeBaseTree, text: string): NoteListItem[] {
  const words = text.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return [];
  const scored: { it: NoteListItem; inName: number }[] = [];
  for (const it of kbListItems(tree)) {
    const name = itemTitle(it.relPath).toLowerCase();
    const hay = [name, it.excerpt ?? "", it.section ?? "", ...(it.tags ?? [])].join(" ").toLowerCase();
    if (!words.every((w) => hay.includes(w))) continue;
    scored.push({ it, inName: words.filter((w) => name.includes(w)).length });
  }
  return scored
    .sort((a, b) => b.inName - a.inName || byNewest(a.it, b.it))
    .slice(0, SEARCH_RESULTS_MAX)
    .map((s) => s.it);
}

/** What the front page shows when there is nothing to list. */
export function kbEmptyState(input: {
  hasKb: boolean;
  isAdmin: boolean;
  writes: boolean;
  spaceKind: "company" | "team";
}): { text: string; action: "setup" | "new-page" | null } {
  if (!input.hasKb) {
    return input.isAdmin
      ? {
          text:
            input.spaceKind === "company"
              ? "This workspace has no knowledge base yet. Set one up and the pages people verify will show here."
              : "This team has no knowledge base yet. Set one up and the pages the team verifies will show here.",
          action: "setup",
        }
      : { text: "There is no knowledge base here yet. A workspace owner or admin can set one up.", action: null };
  }
  return input.writes
    ? { text: "No pages yet. Write the first one, or publish a page you already have from its ⋯ menu.", action: "new-page" }
    : { text: "No verified pages yet. Pages show here once they are verified.", action: null };
}
